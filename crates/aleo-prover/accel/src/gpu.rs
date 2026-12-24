//! Shares the sums of a multi-scalar multiplication with a GPU.
//!
//! WebGPU answers with promises, for which no thread here can wait. So another worker, `gpu.worker.ts`, holds the device
//! and shares this memory: a request goes into [`Control`], and the thread that made it sleeps until its state changes.
//!
//! The GPU adds points into buckets for some windows while the threads work on the others. It reduces the buckets of each
//! window in chunks, to a plain and a weighted sum per chunk, which the threads put together. How many windows it gets
//! follows from how long both took the last time, per size. A GPU that is too slow to help ends up with none,
//! unless it is `always` to be used.

use crate::{
    P64, geq,
    kernel::Kernel,
    msm::{NEG, invert, raw},
};
use core::{
    arch::wasm32::{memory_atomic_notify, memory_atomic_wait32},
    mem::{size_of, size_of_val},
    sync::atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering},
};
use rayon::prelude::*;
use snarkvm_curves::{
    AffineCurve, ProjectiveCurve,
    bls12_377::{Fq, G1Affine, G1Projective},
};
use snarkvm_fields::{Fp384, Zero};
use snarkvm_utilities::BigInteger384;
use std::sync::{Mutex, MutexGuard, TryLockError};

const IDLE: i32 = 0;
const REQUESTED: i32 = 1;
const DONE: i32 = 2;
const COLLISION: i32 = 4;

/// The most sets of base points kept on the GPU (e.g. unshifted powers + shifted slices), if they fit in
/// [`Control::cache_bytes`].
const BASE_SLOTS: usize = 4;
/// The most chunks per window. Each comes back as two points.
const MAX_CHUNKS: usize = 512;

/// What `gpu.worker.ts` reads: the state, then which points to use, addresses and sizes, and the time a request took.
#[repr(C)]
pub struct Control {
    state: AtomicI32,
    bases_slot: AtomicI32,
    /// Changes with the points in the slot. `bases_bytes` is zero if the GPU has them already.
    bases_id: AtomicI32,
    bases: AtomicI32,
    bases_bytes: AtomicI32,
    /// Where in the slot the sum's points start.
    base_offset: AtomicI32,
    index: AtomicI32,
    index_bytes: AtomicI32,
    tasks: AtomicI32,
    task_count: AtomicI32,
    bucket_slots: AtomicI32,
    chunks: AtomicI32,
    merge_count: AtomicI32,
    chunk_count: AtomicI32,
    partials: AtomicI32,
    microseconds: AtomicI32,
    /// One bit per slot whose points are still wanted. The others' buffers can go.
    live_slots: AtomicI32,
    /// How many bytes of base points the GPU may keep, which the worker sets. One set is always kept.
    cache_bytes: AtomicI32,
}
static CONTROL: Control = Control {
    state: AtomicI32::new(IDLE),
    bases_slot: AtomicI32::new(0),
    bases_id: AtomicI32::new(0),
    bases: AtomicI32::new(0),
    bases_bytes: AtomicI32::new(0),
    base_offset: AtomicI32::new(0),
    index: AtomicI32::new(0),
    index_bytes: AtomicI32::new(0),
    tasks: AtomicI32::new(0),
    task_count: AtomicI32::new(0),
    bucket_slots: AtomicI32::new(0),
    chunks: AtomicI32::new(0),
    merge_count: AtomicI32::new(0),
    chunk_count: AtomicI32::new(0),
    partials: AtomicI32::new(0),
    microseconds: AtomicI32::new(0),
    live_slots: AtomicI32::new(0),
    cache_bytes: AtomicI32::new(0),
};
static ENABLED: AtomicBool = AtomicBool::new(false);
/// Whether the GPU gets a window even if it is slow, for tests.
static ALWAYS: AtomicBool = AtomicBool::new(false);
/// The share of windows the GPU gets, by the logarithm of the number of points. Also keeps requests apart.
static SHARES: Mutex<[f64; 32]> = Mutex::new([0.0; 32]);

static WINDOWS: AtomicUsize = AtomicUsize::new(0);

/// Smaller sums are over before a GPU gets going.
const MIN_LOG: u32 = 15;
/// Points one invocation adds up. Longer buckets are split, so that a few of them do not hold up the rest.
const LONGEST: usize = 64;
/// How long to wait for the GPU.
const PATIENCE_NS: i64 = 30_000_000_000;

/// Where `gpu.worker.ts` finds its requests.
pub fn control() -> *const Control {
    &CONTROL
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// Uses the GPU from here on, starting with this share of the windows. With `always` it gets at least one.
///
/// Does nothing once the GPU has not answered in time: that request keeps its turn, because it may still be written to.
pub fn enable(share: f64, always: bool) {
    let mut shares = match SHARES.try_lock() {
        Ok(shares) => shares,
        Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(TryLockError::WouldBlock) => return,
    };
    *shares = [share; 32];
    ALWAYS.store(always, Ordering::Relaxed);
    ENABLED.store(true, Ordering::Relaxed);
}

pub fn disable() {
    ENABLED.store(false, Ordering::Relaxed);
    forget_points();
}

/// Has all points sent again. For when those of earlier sums are freed or moved.
pub fn forget_points() {
    CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).slots = [const { None }; BASE_SLOTS];
}

/// How many windows the GPU has done so far.
pub fn windows() -> usize {
    WINDOWS.load(Ordering::Relaxed)
}

/// Takes back what the GPU did since there were `windows`, because it was of no use.
pub fn discard(windows: usize) {
    WINDOWS.store(windows, Ordering::Relaxed);
}

/// How long the GPU took for its last request.
pub fn last_ms() -> f64 {
    CONTROL.microseconds.load(Ordering::Relaxed) as f64 / 1000.0
}

/// The right to use the GPU for one multiplication.
pub struct Turn {
    shares: MutexGuard<'static, [f64; 32]>,
    log: usize,
    /// How many windows the GPU gets.
    pub windows: usize,
    of: usize,
}

/// A turn, unless the GPU is off, busy, or no help with this many points.
pub fn turn(points: usize, windows: usize) -> Option<Turn> {
    let log = points.max(1).ilog2();
    if !enabled() || log < MIN_LOG {
        return None;
    }
    let shares = SHARES.try_lock().ok()?;
    let given = (shares[log as usize] * windows as f64).round() as usize;
    let given = given.max(ALWAYS.load(Ordering::Relaxed) as usize);
    (given > 0).then_some(Turn { shares, log: log as usize, windows: given.min(windows), of: windows })
}

/// An affine point: both coordinates reduced, in Montgomery form with a radix of 2^390.
#[repr(C, align(16))]
#[derive(Clone, Copy)]
struct Packed {
    x: [u64; 6],
    y: [u64; 6],
}

/// Points that the GPU has. Sums mostly run over the same few parts of the setup.
///
/// Others count as the same if they are in the same place and a sample of them is equal. Nothing here edits points in
/// place, so others only take that place all at once. Should a sum ever be wrong for it, the prover's own check of the
/// proof fails.
struct Slot {
    from: usize,
    len: usize,
    /// Some of them, to tell whether other points have taken their place in memory.
    samples: Vec<(usize, G1Affine)>,
    id: i32,
    last_used: u64,
}
struct Cache {
    slots: [Option<Slot>; BASE_SLOTS],
    tick: u64,
}
impl Cache {
    fn live(&self) -> usize {
        self.slots.iter().flatten().count()
    }

    fn bytes(&self) -> usize {
        self.slots.iter().flatten().map(|slot| slot.len * size_of::<Packed>()).sum()
    }

    fn evict_oldest(&mut self) {
        if let Some(oldest) = self
            .slots
            .iter_mut()
            .filter(|slot| slot.is_some())
            .min_by_key(|slot| slot.as_ref().map(|slot| slot.last_used))
        {
            *oldest = None;
        }
    }

    /// Tells the worker which buffers to keep.
    fn publish(&self) {
        let live = self.slots.iter().enumerate().fold(0, |live, (i, slot)| live | (slot.is_some() as i32) << i);
        CONTROL.live_slots.store(live, Ordering::Relaxed);
    }
}
static CACHE: Mutex<Cache> = Mutex::new(Cache { slots: [const { None }; BASE_SLOTS], tick: 0 });
static NEXT_ID: AtomicI32 = AtomicI32::new(1);

/// Finds the slot that has these points, or packs them for one. Returns what to send, if anything, the slot, its ID, and
/// where in it they start.
fn resolve_bases(bases: &[G1Affine]) -> (Option<Vec<Packed>>, usize, i32, u32) {
    const SAMPLES: usize = 64;
    let mut cache = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.tick += 1;
    let tick = cache.tick;
    let from = bases.as_ptr() as usize;
    let len = bases.len();
    let stride = size_of::<G1Affine>();
    let budget = CONTROL.cache_bytes.load(Ordering::Relaxed) as usize;
    // The worker lowers it when memory runs out, and then has only the latest set left.
    while cache.live() > 1 && cache.bytes() > budget {
        cache.evict_oldest();
    }
    cache.publish();

    for (slot_idx, entry) in cache.slots.iter_mut().enumerate() {
        if let Some(slot) = entry
            && from >= slot.from
            && (from - slot.from) % stride == 0
        {
            let offset = (from - slot.from) / stride;
            if offset + len <= slot.len {
                let mut checked = 0usize;
                let mut ok = true;
                for &(idx, ref pt) in &slot.samples {
                    if idx >= offset && idx < offset + len {
                        if bases[idx - offset] != *pt {
                            ok = false;
                            break;
                        }
                        checked += 1;
                    }
                }
                if ok && checked >= 2 {
                    slot.last_used = tick;
                    return (None, slot_idx, slot.id, offset as u32);
                }
            }
        }
    }

    // Sets that these points took the place of are gone, and the oldest ones make room.
    let end = from + len * stride;
    for entry in cache.slots.iter_mut() {
        if entry.as_ref().is_some_and(|slot| from < slot.from + slot.len * stride && slot.from < end) {
            *entry = None;
        }
    }
    while cache.live() > 0 && (cache.live() == BASE_SLOTS || cache.bytes() + len * size_of::<Packed>() > budget) {
        cache.evict_oldest();
    }
    let slot_idx = cache.slots.iter().position(Option::is_none).unwrap();

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let packed: Vec<Packed> = bases
        .par_iter()
        .with_min_len(1024)
        .map(|p| [p.to_x_coordinate(), p.to_y_coordinate()].map(|v| (0..6).fold(raw(&v), |v, _| double(v))))
        .map(|[x, y]| Packed { x, y })
        .collect();
    let step = len.div_ceil(SAMPLES).max(1);
    let mut samples: Vec<(usize, G1Affine)> = (0..len).step_by(step).map(|i| (i, bases[i])).collect();
    if samples.last().is_none_or(|&(i, _)| i != len - 1) {
        samples.push((len - 1, bases[len - 1]));
    }
    cache.slots[slot_idx] = Some(Slot { from, len, samples, id, last_used: tick });
    cache.publish();
    (Some(packed), slot_idx, id, 0)
}

/// X, Y, ZZ and ZZZ, with x = X / ZZ and y = Y / ZZZ, in Montgomery form with a radix of 2^390.
type Sum = [[u64; 6]; 4];

struct WindowSpec {
    chunk_start: usize,
    chunks: usize,
    chunk_len: usize,
}

/// The GPU's part of a multiplication: all that it reads and writes, which stays put until it is done.
pub struct Request {
    turn: Turn,
    submitted: bool,
    _bases: Option<Vec<Packed>>,
    _index: Vec<u32>,
    _tasks: Vec<[u32; 4]>,
    /// Merge entries `(first_spill, count, dest, 0)` followed by reduce entries `(bucket_start, len, 0, 0)`.
    _chunks: Vec<[u32; 4]>,
    partials: Vec<Sum>,
    windows: Vec<WindowSpec>,
}

/// Has the GPU start on `windows`, each given as indices sorted by bucket and the size of each bucket.
pub fn request(turn: Turn, bases: &[G1Affine], windows: &[(Vec<u32>, Vec<u32>)]) -> Request {
    let total_points: usize = windows.iter().map(|(idx, _)| idx.len()).sum();
    if total_points == 0 {
        return Request {
            turn,
            submitted: false,
            _bases: None,
            _index: Vec::new(),
            _tasks: Vec::new(),
            _chunks: Vec::new(),
            partials: Vec::new(),
            windows: windows.iter().map(|_| WindowSpec { chunk_start: 0, chunks: 0, chunk_len: 1 }).collect(),
        };
    }

    let (packed, slot, id, base_offset) = resolve_bases(bases);
    let mut index = Vec::with_capacity(total_points);
    for (idx, _) in windows {
        index.extend_from_slice(idx);
    }

    let split = |count: u32| {
        let count = count as usize;
        (0..count.div_ceil(LONGEST)).map(move |i| LONGEST.min(count - i * LONGEST))
    };

    // The longest tasks first: neighbours run in lockstep, so they should take equally long. A bucket of several tasks
    // gets a spare slot for each, and a merge puts them together.
    let mut of_length = [0u32; LONGEST + 1];
    let mut total_buckets = 0usize;
    let mut spill_slots = 0usize;
    for (_, counts) in windows {
        total_buckets += counts.len();
        for &count in counts {
            if count == 0 {
                continue;
            }
            let parts = (count as usize).div_ceil(LONGEST);
            if parts > 1 {
                spill_slots += parts;
            }
            for length in split(count) {
                of_length[length] += 1;
            }
        }
    }
    let mut next = [0u32; LONGEST + 1];
    let mut total_tasks = 0u32;
    for length in (1..=LONGEST).rev() {
        next[length] = total_tasks;
        total_tasks += of_length[length];
    }

    let mut tasks = vec![[0u32; 4]; total_tasks as usize];
    let mut merges: Vec<[u32; 4]> = Vec::new();
    let mut reduce_chunks: Vec<[u32; 4]> = Vec::new();
    let mut specs = Vec::with_capacity(windows.len());

    let mut from = 0u32;
    let mut bucket_base = 0u32;
    let mut next_spill = total_buckets as u32;
    for (_, counts) in windows {
        let m = counts.len();
        for (local_b, &count) in counts.iter().enumerate() {
            if count == 0 {
                continue;
            }
            let global_b = bucket_base + local_b as u32;
            let parts = (count as usize).div_ceil(LONGEST);
            if parts == 1 {
                let len = count as usize;
                let tid = next[len];
                next[len] += 1;
                tasks[tid as usize] = [from, count, global_b, 0];
                from += count;
            } else {
                let first_spill = next_spill;
                for len in split(count) {
                    let tid = next[len];
                    next[len] += 1;
                    tasks[tid as usize] = [from, len as u32, next_spill, 0];
                    from += len as u32;
                    next_spill += 1;
                }
                merges.push([first_spill, parts as u32, global_b, 0]);
            }
        }
        let chunk_start = reduce_chunks.len();
        // There are 2^(c-1) buckets, so chunks are equally long, and a power of two, as `finish` assumes.
        debug_assert!(m.is_power_of_two());
        let num_chunks = if m == 0 { 0 } else { m.min(MAX_CHUNKS) };
        let chunk_len = if num_chunks == 0 { 1 } else { m / num_chunks };
        for g in 0..num_chunks {
            reduce_chunks.push([bucket_base + (g * chunk_len) as u32, chunk_len as u32, 0, 0]);
        }
        specs.push(WindowSpec { chunk_start, chunks: num_chunks, chunk_len });
        bucket_base += m as u32;
    }

    let merge_count = merges.len();
    let chunk_count = reduce_chunks.len();
    merges.extend_from_slice(&reduce_chunks);
    let chunks = merges;

    let bucket_slots = total_buckets + spill_slots;
    let partials = vec![Sum::default(); chunk_count * 2];
    let request = Request {
        turn,
        submitted: true,
        _bases: packed,
        _index: index,
        _tasks: tasks,
        _chunks: chunks,
        partials,
        windows: specs,
    };

    let address = |at: *const u8| at as usize as i32;
    CONTROL.bases_slot.store(slot as i32, Ordering::Relaxed);
    CONTROL.bases_id.store(id, Ordering::Relaxed);
    if let Some(ref packed) = request._bases {
        CONTROL.bases.store(address(packed.as_ptr().cast()), Ordering::Relaxed);
        CONTROL.bases_bytes.store(size_of_val(&packed[..]) as i32, Ordering::Relaxed);
    } else {
        CONTROL.bases.store(0, Ordering::Relaxed);
        CONTROL.bases_bytes.store(0, Ordering::Relaxed);
    }
    CONTROL.base_offset.store(base_offset as i32, Ordering::Relaxed);
    CONTROL.index.store(address(request._index.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.index_bytes.store(size_of_val(&request._index[..]) as i32, Ordering::Relaxed);
    CONTROL.tasks.store(address(request._tasks.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.task_count.store(request._tasks.len() as i32, Ordering::Relaxed);
    CONTROL.bucket_slots.store(bucket_slots as i32, Ordering::Relaxed);
    CONTROL.chunks.store(address(request._chunks.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.merge_count.store(merge_count as i32, Ordering::Relaxed);
    CONTROL.chunk_count.store(chunk_count as i32, Ordering::Relaxed);
    CONTROL.partials.store(address(request.partials.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.state.store(REQUESTED, Ordering::Release);
    unsafe { memory_atomic_notify(CONTROL.state.as_ptr(), 1) };
    request
}

impl Request {
    /// Waits for the GPU's reduced window sums, or returns `None` if the CPU threads must handle these windows.
    ///
    /// `own_ms` is how long the threads took for their windows, from which the next split follows.
    pub fn finish<K: Kernel>(mut self, own_ms: f64) -> Option<Vec<G1Projective>> {
        if !self.submitted {
            return Some(vec![G1Projective::zero(); self.windows.len()]);
        }
        loop {
            let state = CONTROL.state.load(Ordering::Acquire);
            if state == REQUESTED {
                // 2: nothing happened in time.
                if unsafe { memory_atomic_wait32(CONTROL.state.as_ptr(), REQUESTED, PATIENCE_NS) } == 2 {
                    disable();
                    // The GPU may still write here.
                    core::mem::forget(self);
                    return None;
                }
                continue;
            }
            CONTROL.state.store(IDLE, Ordering::Release);
            if state == COLLISION {
                return None;
            }
            if state != DONE {
                disable();
                return None;
            }
            break;
        }
        let gpu_ms = last_ms();
        let own = self.turn.of - self.turn.windows;
        let share = &mut self.turn.shares[self.turn.log];
        if own > 0 {
            let (gpu_rate, own_rate) = (self.turn.windows as f64 / gpu_ms.max(1.0), own as f64 / own_ms.max(1.0));
            *share = (*share + gpu_rate / (gpu_rate + own_rate)) / 2.0;
        }
        let affine = partials_to_affine::<K>(&self.partials)?;
        let sums: Vec<G1Projective> = self
            .windows
            .par_iter()
            .map(|spec| {
                if spec.chunks == 0 {
                    return G1Projective::zero();
                }
                let mut sum_tri = G1Projective::zero();
                let mut suffix_run = G1Projective::zero();
                let mut weighted_run = G1Projective::zero();
                for g in (0..spec.chunks).rev() {
                    let base = 2 * (spec.chunk_start + g);
                    if let Some(t) = affine[base + 1] {
                        sum_tri.add_assign_mixed(&t);
                    }
                    if g > 0 {
                        if let Some(r) = affine[base] {
                            suffix_run.add_assign_mixed(&r);
                        }
                        weighted_run += suffix_run;
                    }
                }
                for _ in 0..spec.chunk_len.trailing_zeros() {
                    weighted_run.double_in_place();
                }
                sum_tri + weighted_run
            })
            .collect();
        WINDOWS.fetch_add(self.turn.windows, Ordering::Relaxed);
        Some(sums)
    }
}

/// The factor for the way back: `FROM` does so from a radix of 2^384.
fn from_gpu<K: Kernel>() -> [u64; 6] {
    (0..6).fold(K::FROM, |v, _| halve(v))
}

fn fq(v: [u64; 6]) -> Fq {
    Fp384(BigInteger384(v), core::marker::PhantomData)
}

/// Subtracts the modulus if that is possible.
fn reduce_once(v: [u64; 6]) -> [u64; 6] {
    if !geq(&v, &P64) {
        return v;
    }
    let mut borrow = false;
    core::array::from_fn(|i| {
        let (d, b1) = v[i].overflowing_sub(P64[i]);
        let (d, b2) = d.overflowing_sub(borrow as u64);
        borrow = b1 | b2;
        d
    })
}

/// Twice an element modulo p. The modulus leaves the top bits free.
fn double(v: [u64; 6]) -> [u64; 6] {
    reduce_once(core::array::from_fn(|i| v[i] << 1 | if i > 0 { v[i - 1] >> 63 } else { 0 }))
}

/// Half an element modulo p.
fn halve(v: [u64; 6]) -> [u64; 6] {
    let mut carry = 0u128;
    let even: [u64; 6] = if v[0] & 1 == 0 {
        v
    } else {
        core::array::from_fn(|i| {
            carry += v[i] as u128 + P64[i] as u128;
            let word = carry as u64;
            carry >>= 64;
            word
        })
    };
    core::array::from_fn(|i| even[i] >> 1 | if i < 5 { even[i + 1] << 63 } else { 0 })
}

/// Divides by the Zs, sharing one inversion per batch. Sums that are all zero are the identity, which is `None`. So is the
/// whole if another Z is zero modulo p.
fn partials_to_affine<K: Kernel>(sums: &[Sum]) -> Option<Vec<Option<G1Affine>>> {
    let mut out = vec![None; sums.len()];
    let nonzero: Vec<usize> = sums.iter().enumerate().filter_map(|(i, s)| (s[3] != [0; 6]).then_some(i)).collect();
    if nonzero.is_empty() {
        return Some(out);
    }
    let factor = from_gpu::<K>();
    // The shader leaves values of up to 8 p.
    let reduced = |v: &[u64; 6]| (0..8).fold(*v, |v, _| reduce_once(v));
    let converted: Option<Vec<Vec<(usize, G1Affine)>>> = nonzero
        .par_chunks(512)
        .map(|indices| {
            let from = K::unpack(&factor, &factor);
            let to = K::unpack(&K::TO, &K::TO);
            let load = |a: &[u64; 6], b: &[u64; 6]| K::mul(&K::unpack(&reduced(a), &reduced(b)), &from);
            let pair = |i: usize| (&sums[indices[2 * i]], &sums[indices[(2 * i + 1).min(indices.len() - 1)]]);
            let half = indices.len().div_ceil(2);
            let mut acc = K::unpack(&K::ONE, &K::ONE);
            let mut prefix = Vec::with_capacity(half);
            let mut cubes = Vec::with_capacity(half);
            for i in 0..half {
                let (a, b) = pair(i);
                let zzz = load(&a[3], &b[3]);
                prefix.push(acc);
                acc = K::mul(&acc, &zzz);
                cubes.push(zzz);
            }
            let mut inverse = invert::<K>(&acc)?;
            let mut chunk_out = Vec::with_capacity(indices.len());
            for i in (0..half).rev() {
                let (a, b) = pair(i);
                // 1 / ZZZ, and (ZZ / ZZZ)^2 = 1 / ZZ.
                let cube = K::mul(&prefix[i], &inverse);
                inverse = K::mul(&cubes[i], &inverse);
                let square = K::sqr(&K::mul(&load(&a[2], &b[2]), &cube));
                let x = K::mul(&load(&a[0], &b[0]), &square);
                let y = K::mul(&load(&a[1], &b[1]), &cube);
                let [x0, x1] = K::pack(&K::mul(&x, &to));
                let [y0, y1] = K::pack(&K::mul(&y, &to));
                chunk_out.push((indices[2 * i], G1Affine::from_coordinates_unchecked((fq(x0), fq(y0), false))));
                if 2 * i + 1 < indices.len() {
                    chunk_out.push((indices[2 * i + 1], G1Affine::from_coordinates_unchecked((fq(x1), fq(y1), false))));
                }
            }
            Some(chunk_out)
        })
        .collect();
    for chunk in converted? {
        for (i, pt) in chunk {
            out[i] = Some(pt);
        }
    }
    Some(out)
}

const _: () = assert!(NEG == 1 << 31, "The shader takes the sign from the top bit");
