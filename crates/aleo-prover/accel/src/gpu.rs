//! Shares the sums of a multi-scalar multiplication with a GPU.
//!
//! WebGPU answers with promises, for which no thread here can wait. So another worker, `gpu.worker.ts`, holds the device
//! and shares this memory: a request goes into [`Control`], and the thread that made it sleeps until its state changes.
//!
//! The GPU adds points into partial buckets for some windows while the threads work on the others. How many follows from
//! how long both took the last time, per size. A GPU that is too slow to help ends up with none.
use crate::{
    P64, geq,
    kernel::Kernel,
    msm::{NEG, Packed, convert, invert},
};
use core::{
    arch::wasm32::{memory_atomic_notify, memory_atomic_wait32},
    mem::size_of_val,
    sync::atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering},
};
use rayon::prelude::*;
use std::sync::{Mutex, MutexGuard};

const IDLE: i32 = 0;
const REQUESTED: i32 = 1;
const DONE: i32 = 2;

/// What `gpu.worker.ts` reads: the state, then addresses and sizes, then the time a request took in microseconds.
#[repr(C)]
pub struct Control {
    state: AtomicI32,
    bases: AtomicI32,
    bases_bytes: AtomicI32,
    index: AtomicI32,
    index_bytes: AtomicI32,
    tasks: AtomicI32,
    task_count: AtomicI32,
    sums: AtomicI32,
    microseconds: AtomicI32,
}
static CONTROL: Control = Control {
    state: AtomicI32::new(IDLE),
    bases: AtomicI32::new(0),
    bases_bytes: AtomicI32::new(0),
    index: AtomicI32::new(0),
    index_bytes: AtomicI32::new(0),
    tasks: AtomicI32::new(0),
    task_count: AtomicI32::new(0),
    sums: AtomicI32::new(0),
    microseconds: AtomicI32::new(0),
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
pub fn enable(share: f64, always: bool) {
    *SHARES.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = [share; 32];
    ALWAYS.store(always, Ordering::Relaxed);
    ENABLED.store(true, Ordering::Relaxed);
}

pub fn disable() {
    ENABLED.store(false, Ordering::Relaxed);
}

/// How many windows the GPU has done so far.
pub fn windows() -> usize {
    WINDOWS.load(Ordering::Relaxed)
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

/// X, Y, ZZ and ZZZ, with x = X / ZZ and y = Y / ZZZ, in Montgomery form with a radix of 2^390.
type Sum = [[u64; 6]; 4];

/// The GPU's part of a multiplication: all that it reads and writes, which stays put until it is done.
pub struct Request {
    turn: Turn,
    bases: Vec<Packed>,
    index: Vec<u32>,
    /// Where in `index` each task starts, and its length.
    tasks: Vec<[u32; 2]>,
    sums: Vec<Sum>,
    /// Per window: which sums make up its buckets in order, and how many each bucket has.
    parts: Vec<(Vec<u32>, Vec<u32>)>,
}

/// Has the GPU start on `windows`, each given as indices sorted by bucket and the size of each bucket.
pub fn request<K: Kernel>(turn: Turn, bases: &[Packed], windows: &[(Vec<u32>, Vec<u32>)]) -> Request {
    let radix = to_gpu::<K>();
    let bases: Vec<_> = bases
        .par_iter()
        .with_min_len(1024)
        .map(|p| {
            let [x, y] = convert::<K>(p.x, p.y, &radix);
            Packed { x, y }
        })
        .collect();
    let index = windows.iter().flat_map(|(index, _)| index).copied().collect();

    // The longest tasks first: neighbours run in lockstep, so they should take equally long.
    let mut of_length = [0u32; LONGEST + 1];
    let split = |count: u32| {
        let count = count as usize;
        (0..count.div_ceil(LONGEST)).map(move |i| LONGEST.min(count - i * LONGEST))
    };
    for &count in windows.iter().flat_map(|(_, counts)| counts) {
        split(count).for_each(|length| of_length[length] += 1);
    }
    let mut next = [0u32; LONGEST + 1];
    let mut total = 0;
    for length in (1..=LONGEST).rev() {
        next[length] = total;
        total += of_length[length];
    }
    let mut tasks = vec![[0; 2]; total as usize];
    let mut from = 0;
    let parts = windows
        .iter()
        .map(|(_, counts)| {
            let mut order = vec![];
            let sizes = counts
                .iter()
                .map(|&count| {
                    let before = order.len();
                    for length in split(count) {
                        let id = next[length];
                        next[length] += 1;
                        tasks[id as usize] = [from, length as u32];
                        from += length as u32;
                        order.push(id);
                    }
                    (order.len() - before) as u32
                })
                .collect();
            (order, sizes)
        })
        .collect();

    let request = Request { turn, bases, index, sums: vec![Sum::default(); tasks.len()], tasks, parts };
    let address = |at: *const u8| at as usize as i32;
    CONTROL.bases.store(address(request.bases.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.bases_bytes.store(size_of_val(&request.bases[..]) as i32, Ordering::Relaxed);
    CONTROL.index.store(address(request.index.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.index_bytes.store(size_of_val(&request.index[..]) as i32, Ordering::Relaxed);
    CONTROL.tasks.store(address(request.tasks.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.task_count.store(request.tasks.len() as i32, Ordering::Relaxed);
    CONTROL.sums.store(address(request.sums.as_ptr().cast()), Ordering::Relaxed);
    CONTROL.state.store(REQUESTED, Ordering::Release);
    unsafe { memory_atomic_notify(CONTROL.state.as_ptr(), 1) };
    request
}

/// What the GPU summed: points, and per window which of them make up its buckets.
pub struct Sums {
    pub points: Vec<Packed>,
    pub windows: Vec<(Vec<u32>, Vec<u32>)>,
}

impl Request {
    /// Waits for the sums, or returns `None` if the threads have to add these up. A GPU that failed is not used again.
    ///
    /// `own_ms` is how long the threads took for their windows, from which the next split follows.
    pub fn finish<K: Kernel>(mut self, own_ms: f64) -> Option<Sums> {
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
        let Some(points) = to_affine::<K>(&self.sums) else {
            // Two points with the same x coordinate met. The threads can handle that.
            return None;
        };
        WINDOWS.fetch_add(self.turn.windows, Ordering::Relaxed);
        Some(Sums { points, windows: self.parts })
    }
}

/// The factor that takes the kernel's Montgomery form to the GPU's: `TO` does so for a radix of 2^384.
fn to_gpu<K: Kernel>() -> [u64; 6] {
    (0..6).fold(K::TO, |v, _| double(v))
}

/// The factor for the way back: `FROM` does so from a radix of 2^384.
fn from_gpu<K: Kernel>() -> [u64; 6] {
    (0..6).fold(K::FROM, |v, _| halve(v))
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

/// Divides by the Zs, sharing one inversion per batch. `None` if one is zero.
fn to_affine<K: Kernel>(sums: &[Sum]) -> Option<Vec<Packed>> {
    let factor = from_gpu::<K>();
    // The shader leaves values of up to 8 p.
    let reduced = |v: &[u64; 6]| (0..8).fold(*v, |v, _| reduce_once(v));
    sums.par_chunks(1024)
        .map(|sums| {
            let from = K::unpack(&factor, &factor);
            let load = |a: &[u64; 6], b: &[u64; 6]| K::mul(&K::unpack(&reduced(a), &reduced(b)), &from);
            // Two sums per vector; an odd one is done twice.
            let pair = |i: usize| (&sums[2 * i], &sums[(2 * i + 1).min(sums.len() - 1)]);
            let half = sums.len().div_ceil(2);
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
            let mut out = vec![Packed { x: [0; 6], y: [0; 6] }; sums.len()];
            for i in (0..half).rev() {
                let (a, b) = pair(i);
                // 1 / ZZZ, and (ZZ / ZZZ)^2 = 1 / ZZ.
                let cube = K::mul(&prefix[i], &inverse);
                inverse = K::mul(&cubes[i], &inverse);
                let square = K::sqr(&K::mul(&load(&a[2], &b[2]), &cube));
                let [xa, xb] = K::pack(&K::mul(&load(&a[0], &b[0]), &square));
                let [ya, yb] = K::pack(&K::mul(&load(&a[1], &b[1]), &cube));
                if let Some(second) = out.get_mut(2 * i + 1) {
                    *second = Packed { x: xb, y: yb };
                }
                out[2 * i] = Packed { x: xa, y: ya };
            }
            Some(out)
        })
        .collect::<Option<Vec<_>>>()
        .map(|chunks| chunks.concat())
}

const _: () = assert!(NEG == 1 << 31, "The shader takes the sign from the top bit");
