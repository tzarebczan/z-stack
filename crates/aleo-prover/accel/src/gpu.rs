//! Shares the sums of a multi-scalar multiplication with a GPU via Hybrid XYZZ-Buckets + Kaliski-GCD Normalization.
//!
//! The GPU runs 1 single XYZZ mixed-addition bucket pass (`bucket_main`) followed by 3-pass Kaliski Binary Extended GCD
//! batch normalization (`norm_prefix` -> `norm_invert` -> `norm_finish`), returning compact 96-byte affine bucket sums
//! (radix 2^384). CPU threads finish binary-tree `weigh()` in parallel in a few milliseconds — eliminating `reduce_main`
//! (`add_xyzz` + `dbl_xyzz`), which cut PowerVR shader compile from 10.1 s -> ~0.5 s and halved GPU runtime.

use crate::{
    kernel::Kernel,
    msm::{NEG, convert_packed, raw, weigh},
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

const BASE_SLOTS: usize = 4;
/// Points per GPU bucket task; buckets longer than this split into spill slots folded on CPU (essentially 0 for random scalars).
const LONGEST: usize = 128;

/// Exact 15-word control block matching `packages/aleo/src/gpu.worker.ts`.
#[repr(C)]
pub struct Control {
    state: AtomicI32,
    bases_slot: AtomicI32,
    bases_id: AtomicI32,
    bases: AtomicI32,
    bases_bytes: AtomicI32,
    base_offset: AtomicI32,
    index: AtomicI32,
    index_bytes: AtomicI32,
    tasks: AtomicI32,
    task_count: AtomicI32,
    bucket_slots: AtomicI32,
    out_ptr: AtomicI32,
    microseconds: AtomicI32,
    live_slots: AtomicI32,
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
    out_ptr: AtomicI32::new(0),
    microseconds: AtomicI32::new(0),
    live_slots: AtomicI32::new(0),
    cache_bytes: AtomicI32::new(0),
};
static ENABLED: AtomicBool = AtomicBool::new(false);
static ALWAYS: AtomicBool = AtomicBool::new(false);
static SHARES: Mutex<[f64; 32]> = Mutex::new([0.0; 32]);
static WINDOWS: AtomicUsize = AtomicUsize::new(0);

const MIN_LOG: u32 = 15;
const PATIENCE_NS: i64 = 30_000_000_000;

pub fn control() -> *const Control {
    &CONTROL
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

pub fn share() -> f64 {
    SHARES.try_lock().map(|s| s[16]).unwrap_or(0.0)
}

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

pub fn forget_points() {
    CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).slots = [const { None }; BASE_SLOTS];
    crate::msm::forget_bases();
}

pub fn windows() -> usize {
    WINDOWS.load(Ordering::Relaxed)
}

pub fn discard(windows: usize) {
    WINDOWS.store(windows, Ordering::Relaxed);
}

pub fn last_ms() -> f64 {
    CONTROL.microseconds.load(Ordering::Relaxed) as f64 / 1000.0
}

pub struct Turn {
    shares: MutexGuard<'static, [f64; 32]>,
    log: usize,
    pub windows: usize,
    pub gpu_bits: usize,
    pub cpu_bits: usize,
}

pub fn turn(points: usize, c_gpu: usize) -> Option<Turn> {
    let log = points.max(1).ilog2();
    if !enabled() || log < MIN_LOG {
        return None;
    }
    let shares = SHARES.try_lock().ok()?;
    let max_windows = 254usize.div_ceil(c_gpu);
    let share = shares[log as usize];
    let given = if share >= 0.99 {
        max_windows
    } else {
        let target_bits = (share * 254.0).round();
        (target_bits / c_gpu as f64).round() as usize
    };
    let given = given.max(ALWAYS.load(Ordering::Relaxed) as usize).min(max_windows);
    let gpu_bits = (given * c_gpu).min(254);
    let cpu_bits = 254 - gpu_bits;
    (given > 0).then_some(Turn { shares, log: log as usize, windows: given, gpu_bits, cpu_bits })
}

/// Compact affine point (96 bytes): x and y in snarkVM's exact radix-2^384 Montgomery form.
#[repr(C, align(16))]
#[derive(Clone, Copy, Default)]
struct Packed {
    x: [u64; 6],
    y: [u64; 6],
}

struct Slot {
    from: usize,
    len: usize,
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

    fn publish(&self) {
        let live = self.slots.iter().enumerate().fold(0, |live, (i, slot)| live | (slot.is_some() as i32) << i);
        CONTROL.live_slots.store(live, Ordering::Relaxed);
    }
}
static CACHE: Mutex<Cache> = Mutex::new(Cache { slots: [const { None }; BASE_SLOTS], tick: 0 });
static NEXT_ID: AtomicI32 = AtomicI32::new(1);

fn resolve_bases(bases: &[G1Affine]) -> (Option<Vec<Packed>>, usize, i32, u32) {
    const SAMPLES: usize = 64;
    let mut cache = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    cache.tick += 1;
    let tick = cache.tick;
    let from = bases.as_ptr() as usize;
    let len = bases.len();
    let stride = size_of::<G1Affine>();
    let budget = CONTROL.cache_bytes.load(Ordering::Relaxed) as usize;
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
        .map(|p| Packed { x: raw(&p.to_x_coordinate()), y: raw(&p.to_y_coordinate()) })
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

struct WindowSpec {
    bucket_start: usize,
    bucket_len: usize,
}

/// Rare bucket split across multiple GPU tasks (`count > LONGEST`), folded into its window sum on CPU.
struct SpillSpec {
    win_idx: usize,
    weight: u32,
    first_slot: usize,
    parts: usize,
}

pub struct Request {
    turn: Turn,
    submitted: bool,
    _bases: Option<Vec<Packed>>,
    _index: Vec<u32>,
    _tasks: Vec<[u32; 4]>,
    out_pts: Vec<Packed>,
    windows: Vec<WindowSpec>,
    spills: Vec<SpillSpec>,
}

pub fn request(turn: Turn, bases: &[G1Affine], windows: &[(Vec<u32>, Vec<u32>)]) -> Request {
    let total_points: usize = windows.iter().map(|(idx, _)| idx.len()).sum();
    if total_points == 0 {
        return Request {
            turn,
            submitted: false,
            _bases: None,
            _index: Vec::new(),
            _tasks: Vec::new(),
            out_pts: Vec::new(),
            windows: windows.iter().map(|_| WindowSpec { bucket_start: 0, bucket_len: 0 }).collect(),
            spills: Vec::new(),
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

    // Sort tasks longest-first so GPU warps stay lockstep with minimal divergence.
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
    let mut specs = Vec::with_capacity(windows.len());
    let mut spills = Vec::new();
    let mut from = 0u32;
    let mut bucket_base = 0usize;
    let mut next_spill = total_buckets as u32;

    for (win_idx, (_, counts)) in windows.iter().enumerate() {
        let m = counts.len();
        specs.push(WindowSpec { bucket_start: bucket_base, bucket_len: m });
        for (local_b, &count) in counts.iter().enumerate() {
            if count == 0 {
                continue;
            }
            let parts = (count as usize).div_ceil(LONGEST);
            if parts == 1 {
                let len = count as usize;
                let tid = next[len];
                next[len] += 1;
                tasks[tid as usize] = [from, count, (bucket_base + local_b) as u32, 0];
                from += count;
            } else {
                let first_spill = next_spill as usize;
                for len in split(count) {
                    let tid = next[len];
                    next[len] += 1;
                    tasks[tid as usize] = [from, len as u32, next_spill, 0];
                    from += len as u32;
                    next_spill += 1;
                }
                spills.push(SpillSpec { win_idx, weight: (local_b + 1) as u32, first_slot: first_spill, parts });
            }
        }
        bucket_base += m;
    }

    let bucket_slots = total_buckets + spill_slots;
    let out_pts = vec![Packed::default(); bucket_slots];
    let request = Request {
        turn,
        submitted: true,
        _bases: packed,
        _index: index,
        _tasks: tasks,
        out_pts,
        windows: specs,
        spills,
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
    CONTROL.out_ptr.store(address(request.out_pts.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.state.store(REQUESTED, Ordering::Release);
    unsafe { memory_atomic_notify(CONTROL.state.as_ptr(), 1) };
    request
}

fn fq(v: [u64; 6]) -> Fq {
    Fp384(BigInteger384(v), core::marker::PhantomData)
}

fn weigh_projective_fallback(raw: &[Packed]) -> G1Projective {
    let (mut run, mut sum) = (G1Projective::zero(), G1Projective::zero());
    for p in raw.iter().rev() {
        if p.x != [0; 6] || p.y != [0; 6] {
            run.add_assign_mixed(&G1Affine::from_coordinates_unchecked((fq(p.x), fq(p.y), false)));
        }
        sum += run;
    }
    sum
}

impl Request {
    /// Waits for the GPU's normalized affine bucket sums and finishes binary-tree `weigh()` in parallel on CPU.
    pub fn finish<K: Kernel>(mut self, own_ms: f64) -> Option<Vec<G1Projective>> {
        if !self.submitted {
            return Some(vec![G1Projective::zero(); self.windows.len()]);
        }
        loop {
            let state = CONTROL.state.load(Ordering::Acquire);
            if state == REQUESTED {
                if unsafe { memory_atomic_wait32(CONTROL.state.as_ptr(), REQUESTED, PATIENCE_NS) } == 2 {
                    disable();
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
        let share = &mut self.turn.shares[self.turn.log];
        if self.turn.cpu_bits > 0 && self._bases.is_none() {
            let gpu_rate = self.turn.gpu_bits as f64 / gpu_ms.max(1.0);
            let own_rate = self.turn.cpu_bits as f64 / own_ms.max(1.0);
            *share = (*share + gpu_rate / (gpu_rate + own_rate)) / 2.0;
        }

        // DONE guarantees the worker finished reading all inputs. Release the upload
        // before allocating conversion scratch; never free a timed-out request here.
        drop(self._bases);
        drop(self._index);
        drop(self._tasks);

        // Convert each window's normalized affine buckets and weigh in parallel across all CPU threads!
        let out_pts = &self.out_pts;
        let mut sums: Vec<G1Projective> = self
            .windows
            .par_iter()
            .map(|spec| {
                if spec.bucket_len == 0 {
                    return G1Projective::zero();
                }
                let slice = &out_pts[spec.bucket_start..spec.bucket_start + spec.bucket_len];
                // SAFETY: `Packed` has `#[repr(C)]` layout `([u64; 6], [u64; 6])` (same size & alignment).
                let pairs: &[([u64; 6], [u64; 6])] =
                    unsafe { core::slice::from_raw_parts(slice.as_ptr().cast(), slice.len()) };
                let (pts, full) = convert_packed::<K>(pairs);
                weigh::<K>(pts, full).unwrap_or_else(|| weigh_projective_fallback(slice))
            })
            .collect();

        // Fold any rare spilled bucket (`count > LONGEST`) directly into its window sum.
        for sp in &self.spills {
            let mut acc = G1Projective::zero();
            for p in &out_pts[sp.first_slot..sp.first_slot + sp.parts] {
                if p.x != [0; 6] || p.y != [0; 6] {
                    acc.add_assign_mixed(&G1Affine::from_coordinates_unchecked((fq(p.x), fq(p.y), false)));
                }
            }
            if !acc.is_zero() {
                let mut w = sp.weight;
                let mut bit_pt = acc;
                let mut weighted = G1Projective::zero();
                while w != 0 {
                    if w & 1 != 0 {
                        weighted += bit_pt;
                    }
                    w >>= 1;
                    if w != 0 {
                        bit_pt.double_in_place();
                    }
                }
                sums[sp.win_idx] += weighted;
            }
        }



        WINDOWS.fetch_add(self.turn.windows, Ordering::Relaxed);
        Some(sums)
    }
}

const _: () = assert!(NEG == 1 << 31, "The shader takes the sign from the top bit");
const _: () = assert!(size_of::<Packed>() == size_of::<([u64; 6], [u64; 6])>());
