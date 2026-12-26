//! Pippenger's method over G1 with signed digits. Buckets are summed as trees of affine additions that share one
//! inversion per batch, two additions per vector operation. No bucket is touched by two threads.
use crate::kernel::Kernel;
use rayon::prelude::*;
use snarkvm_curves::{
    AffineCurve, ProjectiveCurve,
    bls12_377::{Fq, G1Affine, G1Projective},
};
use snarkvm_fields::{Field, Fp384, Zero};
use snarkvm_utilities::{BigInteger256, BigInteger384};
use std::{
    any::Any,
    cell::RefCell,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

/// An affine point in a kernel's working form. Never the identity.
#[repr(C, align(64))]
#[derive(Clone, Copy)]
pub struct Pt {
    pub x: [u64; 8],
    pub y: [u64; 8],
}
pub(crate) const EMPTY: Pt = Pt { x: [0; 8], y: [0; 8] };

/// Additions that share an inversion. With more, their points no longer stay close in the cache for the second pass.
const BATCH: usize = 512;
/// Points one bucket task handles; smaller chunks balance big.LITTLE phone cores better.
const TASK: usize = 1 << 12;

pub(crate) fn raw(v: &Fq) -> [u64; 6] {
    v.0.0
}
fn fq(v: [u64; 6]) -> Fq {
    Fp384(BigInteger384(v), core::marker::PhantomData)
}

/// Stores the points `(x, y)` of both lanes. The coordinates are reduced.
#[inline(always)]
pub(crate) fn store<K: Kernel>(x: &K::V, y: &K::V) -> [Pt; 2] {
    let [mut a, mut b] = [EMPTY; 2];
    K::store(x, &mut a.x, &mut b.x);
    K::store(y, &mut a.y, &mut b.y);
    [a, b]
}

/// Runtime memory-mode flag: when `true` (iOS / <=4 GB phones / <=1 GiB WASM memory), uses 1-slot base cache
/// (8 MiB cap) and bounded batches of windows. When `false` (plenty of RAM), keeps both SRS
/// base arrays cached (2 slots) and runs outer windows in parallel for maximum throughput.
static LOW_MEMORY: AtomicBool = AtomicBool::new(false);

pub fn set_low_memory(enabled: bool) {
    LOW_MEMORY.store(enabled, Ordering::Relaxed);
    if enabled {
        let mut guard = BASE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
        guard[1] = None;
    }
}

pub fn is_low_memory() -> bool {
    LOW_MEMORY.load(Ordering::Relaxed)
}

/// Caches converted SRS base arrays across the 26 MSM calls of a proof so we do not reconvert and allocate 33–67 MB
/// on every commitment. Keyed by `(kernel choice, slice pointer, len, sampled endpoints)` and cleared on `forget_bases()`.
struct BaseSlot {
    choice: crate::Choice,
    from: usize,
    len: usize,
    samples: Vec<(usize, G1Affine)>,
    points: Arc<Vec<Pt>>,
}
static BASE_CACHE: Mutex<[Option<BaseSlot>; 2]> = Mutex::new([const { None }; 2]);

pub fn forget_bases() {
    *BASE_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = [const { None }; 2];
}

fn sample_points(bases: &[G1Affine]) -> Vec<(usize, G1Affine)> {
    const SAMPLES: usize = 32;
    if bases.is_empty() {
        return Vec::new();
    }
    let step = (bases.len() / SAMPLES).max(1);
    (0..bases.len()).step_by(step).take(SAMPLES).map(|i| (i, bases[i])).collect()
}

/// Takes points out of snarkVM's form, reusing a cached conversion when the same SRS slice (or a prefix of it) is seen
/// again, or returns `None` if any point is the identity.
fn load_bases<K: Kernel>(bases: &[G1Affine]) -> Option<(Arc<Vec<Pt>>, usize)> {
    const MIN_CACHE: usize = 1 << 14;
    let from = bases.as_ptr() as usize;
    let len = bases.len();
    let stride = core::mem::size_of::<G1Affine>();
    let low_mem = is_low_memory();

    if len >= MIN_CACHE {
        let guard = BASE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
        for slot in guard.iter().flatten() {
            if slot.choice != K::CHOICE || from < slot.from {
                continue;
            }
            let byte_off = from - slot.from;
            if byte_off % stride != 0 {
                continue;
            }
            let offset = byte_off / stride;
            if offset + len <= slot.len {
                // Verify sample points that fall within our slice match (guards against freed+reused memory).
                let ok = slot
                    .samples
                    .iter()
                    .filter(|&&(idx, _)| idx >= offset && idx < offset + len)
                    .all(|&(idx, pt)| bases[idx - offset] == pt);
                if ok && slot.samples.iter().any(|&(idx, _)| idx >= offset && idx < offset + len) {
                    return Some((Arc::clone(&slot.points), offset));
                }
            }
        }
    }

    // In low-memory mode, drop the old cached slot BEFORE allocating the new one so peak RAM stays <= 1 array.
    if low_mem && len >= MIN_CACHE {
        *BASE_CACHE.lock().unwrap_or_else(|p| p.into_inner()) = [const { None }; 2];
    }

    // Convert two bases per SIMD operation directly into the final allocation.
    // Collecting Option<Pt> through Rayon otherwise needs a second full-size buffer.
    let mut converted = vec![EMPTY; len];
    converted.par_chunks_mut(2).with_min_len(512).zip_eq(bases.par_chunks(2)).try_for_each(|(dst, pair)| {
        let a = &pair[0];
        let b = pair.last().unwrap();
        if a.is_zero() || b.is_zero() {
            return None;
        }
        let x = K::load_mont(&raw(&a.to_x_coordinate()), &raw(&b.to_x_coordinate()));
        let y = K::load_mont(&raw(&a.to_y_coordinate()), &raw(&b.to_y_coordinate()));
        dst.copy_from_slice(&store::<K>(&x, &y)[..dst.len()]);
        Some(())
    })?;
    let arc = Arc::new(converted);

    if len >= MIN_CACHE {
        let mut guard = BASE_CACHE.lock().unwrap_or_else(|p| p.into_inner());
        let target = if low_mem {
            guard[1] = None;
            0
        } else {
            guard
                .iter()
                .position(|s| s.as_ref().is_some_and(|s| s.choice == K::CHOICE && s.from == from))
                .or_else(|| guard.iter().position(|s| s.is_none()))
                .unwrap_or(1)
        };
        guard[target] =
            Some(BaseSlot { choice: K::CHOICE, from, len, samples: sample_points(bases), points: Arc::clone(&arc) });
    }
    Some((arc, 0))
}

fn point(x: Fq, y: Fq) -> G1Affine {
    G1Affine::from_coordinates_unchecked((x, y, false))
}

fn to_affine<K: Kernel>(p: &Pt) -> G1Affine {
    let v = K::load(&p.x, &p.y);
    let [x, y] = K::pack_mont(&v);
    point(fq(x), fq(y))
}

/// The inverses of both lanes, or `None` if one is zero.
#[inline(never)]
pub(crate) fn invert<K: Kernel>(v: &K::V) -> Option<K::V> {
    let [a, b] = K::pack_mont(v);
    let (a, b) = (fq(a), fq(b));
    let i = (a * b).inverse()?;
    let (ia, ib) = (i * b, i * a);
    Some(K::load_mont(&raw(&ia), &raw(&ib)))
}

/// Where a tree round takes its operands from.
trait Source<K: Kernel>: Sync {
    /// Coordinates of points `i` (lane 0) and `j` (lane 1).
    fn x(&self, i: usize, j: usize) -> K::V;
    fn y(&self, i: usize, j: usize) -> K::V;
    /// Brings the points of some additions into the cache.
    #[inline(always)]
    fn fetch(&self, _jobs: &[(u32, u32, u32)]) {}
}
impl<K: Kernel> Source<K> for [Pt] {
    #[inline(always)]
    fn x(&self, i: usize, j: usize) -> K::V {
        K::load(&self[i].x, &self[j].x)
    }
    #[inline(always)]
    fn y(&self, i: usize, j: usize) -> K::V {
        K::load(&self[i].y, &self[j].y)
    }
}
/// Points of the SRS selected by index; the top bit negates.
struct Selected<'a> {
    bases: &'a [Pt],
    index: &'a [u32],
}
pub(crate) const NEG: u32 = 1 << 31;
impl<K: Kernel> Source<K> for Selected<'_> {
    #[inline(always)]
    fn x(&self, i: usize, j: usize) -> K::V {
        K::load(&self.bases[(self.index[i] & !NEG) as usize].x, &self.bases[(self.index[j] & !NEG) as usize].x)
    }
    #[inline(always)]
    fn y(&self, i: usize, j: usize) -> K::V {
        let (a, b) = (self.index[i], self.index[j]);
        let y = K::load(&self.bases[(a & !NEG) as usize].y, &self.bases[(b & !NEG) as usize].y);
        K::negate(&y, a & NEG != 0, b & NEG != 0)
    }
    /// These points lie all over the setup. In a loop of nothing but loads, the processor waits for many at a time.
    #[inline(always)]
    fn fetch(&self, jobs: &[(u32, u32, u32)]) {
        let mut all = 0;
        for &(a, b, _) in jobs {
            for i in [a, b] {
                let p = &self.bases[(self.index[i as usize] & !NEG) as usize];
                all ^= p.x[0] ^ p.y[0];
            }
        }
        core::hint::black_box(all);
    }
}

/// Scratch space a thread keeps.
struct Scratch<K: Kernel> {
    prefix: Vec<K::V>,
    delta: Vec<K::V>,
    /// The points of a tree's current layer, and of the next one.
    layers: [Vec<Pt>; 2],
    plan: Plan,
}
impl<K: Kernel> Scratch<K> {
    /// Lends the thread's scratch space to `run`, which must not wait for other threads: they could bring it here again.
    fn with<T>(run: impl FnOnce(&mut Self) -> T) -> T {
        thread_local!(static KEPT: RefCell<Option<Box<dyn Any>>> = const { RefCell::new(None) });
        KEPT.with_borrow_mut(|kept| {
            if !kept.as_ref().is_some_and(|kept| kept.is::<Self>()) {
                *kept = Some(Box::new(Self {
                    prefix: Vec::with_capacity(BATCH / 2 + 1),
                    delta: Vec::with_capacity(BATCH / 2 + 1),
                    layers: Default::default(),
                    plan: Default::default(),
                }));
            }
            run(kept.as_mut().unwrap().downcast_mut().unwrap())
        })
    }
}

/// How one layer of trees follows from the one before.
#[derive(Default)]
struct Plan {
    /// The points to add, and where the sum goes.
    jobs: Vec<(u32, u32, u32)>,
    /// Points without a partner, and where they go.
    lone: Vec<(u32, u32)>,
}
impl Plan {
    /// Pairs up the points of each bucket. Returns how many points the next layer has, and updates the counts to it.
    fn next(&mut self, counts: &mut [u32]) -> usize {
        self.jobs.clear();
        self.lone.clear();
        let (mut from, mut to) = (0u32, 0u32);
        for c in counts {
            for _ in 0..*c / 2 {
                self.jobs.push((from, from + 1, to));
                from += 2;
                to += 1;
            }
            if *c % 2 == 1 {
                self.lone.push((from, to));
                from += 1;
                to += 1;
            }
            *c = c.div_ceil(2);
        }
        to as usize
    }
}

/// At least `n` points of any value.
fn at_least(points: &mut Vec<Pt>, n: usize) {
    if points.len() < n {
        points.resize(n, EMPTY);
    }
}

/// Adds point `a` and point `b` for each `(a, b, to)`, writing to `out[to]`. Returns `false`, with `out` unspecified,
/// if two points share an x coordinate.
#[inline(always)]
fn add_all<K: Kernel, S: Source<K> + ?Sized>(
    src: &S,
    jobs: &[(u32, u32, u32)],
    out: &mut [Pt],
    offset: usize,
    prefix: &mut Vec<K::V>,
    delta: &mut Vec<K::V>,
) -> bool {
    for jobs in jobs.chunks(BATCH) {
        prefix.clear();
        delta.clear();
        src.fetch(jobs);
        let mut acc = K::unpack(&K::ONE, &K::ONE);
        let half = jobs.len().div_ceil(2);
        // An odd job is done twice.
        let pick = |k: usize| (jobs[2 * k], jobs[(2 * k + 1).min(jobs.len() - 1)]);
        for k in 0..half {
            let (p, q) = pick(k);
            let d = K::sub(&src.x(p.1 as usize, q.1 as usize), &src.x(p.0 as usize, q.0 as usize));
            prefix.push(acc);
            acc = K::mul(&d, &acc);
            delta.push(d);
        }
        let Some(mut inv) = invert::<K>(&acc) else { return false };
        for k in (0..half).rev() {
            let (p, q) = pick(k);
            let i = K::mul(&prefix[k], &inv);
            inv = K::mul(&delta[k], &inv);
            let (x1, y1) = (src.x(p.0 as usize, q.0 as usize), src.y(p.0 as usize, q.0 as usize));
            let (x2, y2) = (src.x(p.1 as usize, q.1 as usize), src.y(p.1 as usize, q.1 as usize));
            let l = K::mul(&K::sub(&y2, &y1), &i);
            let x3 = K::norm(&K::sub(&K::sub(&K::sqr(&l), &x1), &x2));
            let y3 = K::norm(&K::sub(&K::mul(&K::sub(&x1, &x3), &l), &y1));
            let [a, b] = store::<K>(&x3, &y3);
            out[q.2 as usize - offset] = b;
            out[p.2 as usize - offset] = a;
        }
    }
    true
}

/// Sums each bucket: bucket `k` takes the next `counts[k]` entries of `index`. `None` if two partial sums collide.
fn sum_buckets<K: Kernel>(
    bases: &[Pt],
    index: &[u32],
    counts: &[u32],
    out: &mut [Pt],
    s: &mut Scratch<K>,
) -> Option<()> {
    let Scratch { prefix, delta, layers: [cur, next], plan } = s;
    let mut counts = counts.to_vec();
    let src = Selected { bases, index };
    at_least(cur, plan.next(&mut counts));
    if !add_all::<K, _>(&src, &plan.jobs, cur, 0, prefix, delta) {
        return None;
    }
    for &(from, to) in &plan.lone {
        let entry = index[from as usize];
        let mut pt = bases[(entry & !NEG) as usize];
        if entry & NEG != 0 {
            let neg_y = K::negate(&K::load(&pt.y, &pt.y), true, false);
            let mut scratch = [0u64; 8];
            K::store(&neg_y, &mut pt.y, &mut scratch);
        }
        cur[to as usize] = pt;
    }
    while counts.iter().any(|&c| c > 1) {
        at_least(next, plan.next(&mut counts));
        if !add_all::<K, _>(&cur[..], &plan.jobs, next, 0, prefix, delta) {
            return None;
        }
        for &(from, to) in &plan.lone {
            next[to as usize] = cur[from as usize];
        }
        core::mem::swap(cur, next);
    }
    let mut from = 0;
    for (k, &c) in counts.iter().enumerate() {
        if c == 1 {
            out[k] = cur[from];
            from += 1;
        }
    }
    Some(())
}

/// Destinations are strictly increasing, so even sparse jobs can split the output safely.
fn add_all_par<K: Kernel>(src: &[Pt], jobs: &[(u32, u32, u32)], out: &mut [Pt]) -> bool {
    if jobs.len() < 2 * BATCH {
        return Scratch::<K>::with(|s| add_all::<K, _>(src, jobs, out, 0, &mut s.prefix, &mut s.delta));
    }
    let chunk_size = (jobs.len() / 8).clamp(BATCH, 2048);
    let mut tasks = Vec::with_capacity(jobs.len().div_ceil(chunk_size));
    let mut rest = out;
    let mut offset = 0;
    for chunk in jobs.chunks(chunk_size) {
        let end = chunk.last().unwrap().2 as usize + 1;
        let (dst, tail) = rest.split_at_mut(end - offset);
        tasks.push((chunk, dst, offset));
        rest = tail;
        offset = end;
    }
    tasks.into_par_iter().all(|(chunk, dst, offset)| {
        Scratch::<K>::with(|s| add_all::<K, _>(src, chunk, dst, offset, &mut s.prefix, &mut s.delta))
    })
}

/// Converts raw snarkVM radix-2^384 affine coordinates `(x, y)` (where `(0, 0)` marks empty) into a kernel `Pt` array
/// and `full` bitmap for [`weigh`]. Runs two points per SIMD lane.
pub(crate) fn convert_packed<K: Kernel>(raw_pts: &[([u64; 6], [u64; 6])]) -> (Vec<Pt>, Vec<bool>) {
    let n = raw_pts.len();
    let mut pts = vec![EMPTY; n];
    let mut full = vec![false; n];
    let mut i = 0;
    while i < n {
        let a = &raw_pts[i];
        let a_ok = a.0 != [0; 6] || a.1 != [0; 6];
        full[i] = a_ok;
        if i + 1 < n {
            let b = &raw_pts[i + 1];
            let b_ok = b.0 != [0; 6] || b.1 != [0; 6];
            full[i + 1] = b_ok;
            if a_ok || b_ok {
                let x = K::load_mont(&a.0, &b.0);
                let y = K::load_mont(&a.1, &b.1);
                let [pa, pb] = store::<K>(&x, &y);
                if a_ok {
                    pts[i] = pa;
                }
                if b_ok {
                    pts[i + 1] = pb;
                }
            }
            i += 2;
        } else {
            if a_ok {
                let x = K::load_mont(&a.0, &a.0);
                let y = K::load_mont(&a.1, &a.1);
                let [pa, _] = store::<K>(&x, &y);
                pts[i] = pa;
            }
            i += 1;
        }
    }
    (pts, full)
}

/// The sum of `(k + 1) * buckets[k]` over the buckets that hold a point. The number of buckets is a power of two.
pub(crate) fn weigh<K: Kernel>(buckets: Vec<Pt>, full: Vec<bool>) -> Option<G1Projective> {
    // Level by level, halve the weights: sum w * C[w] = 2 * sum w * (C[2w] + C[2w + 1]) + sum C[2w + 1].
    let m = buckets.len();
    let levels = m.trailing_zeros() as usize;
    // Store the odd points in level order. There are at most m/2 + m/4 + ... + 1
    // of them plus the weight-m point. Avoid growing and concatenating one Vec per level.
    let mut odd = Vec::with_capacity(m);
    let mut counts = Vec::with_capacity(levels + 1);
    let top = full[m - 1].then_some(buckets[m - 1]);
    // C[w] is bucket w - 1; the last bucket has weight m, one at the top level.
    let mut cur: Vec<Option<u32>> = (0..m).map(|w| (w > 0 && full[w - 1]).then(|| w as u32 - 1)).collect();
    let mut pts = buckets;
    let mut jobs = Vec::with_capacity(m / 2);
    for _ in 0..levels {
        let begin = odd.len();
        let half = cur.len() / 2;
        let mut out = vec![EMPTY; half];
        jobs.clear();
        let mut next = vec![None; half];
        for w in 0..half {
            if let Some(i) = cur[2 * w + 1] {
                odd.push(pts[i as usize]);
            }
            // Weight zero from here on.
            if w == 0 {
                continue;
            }
            next[w] = match (cur[2 * w], cur[2 * w + 1]) {
                (None, None) => None,
                (Some(a), Some(b)) => {
                    jobs.push((a, b, w as u32));
                    Some(w as u32)
                }
                (Some(a), None) | (None, Some(a)) => {
                    out[w] = pts[a as usize];
                    Some(w as u32)
                }
            };
        }
        if !add_all_par::<K>(&pts[..], &jobs, &mut out) {
            return None;
        }
        counts.push((odd.len() - begin) as u32);
        pts = out;
        cur = next;
    }
    counts.push(u32::from(top.is_some()));
    odd.extend(top);
    let mut cur = odd;
    let mut plan = Plan { jobs, lone: Vec::new() };
    while counts.iter().any(|&c| c > 1) {
        let mut next = vec![EMPTY; plan.next(&mut counts)];
        if !add_all_par::<K>(&cur[..], &plan.jobs, &mut next) {
            return None;
        }
        for &(from, to) in &plan.lone {
            next[to as usize] = cur[from as usize];
        }
        cur = next;
    }
    let mut end = cur.len();
    let mut sum = G1Projective::zero();
    for &c in counts.iter().rev() {
        sum.double_in_place();
        if c == 1 {
            end -= 1;
            sum.add_assign_mixed(&to_affine::<K>(&cur[end]));
        }
    }
    Some(sum)
}

/// The slow way round for inputs whose partial sums collide, such as repeated points.
fn window_projective<K: Kernel>(bases: &[Pt], index: &[u32], counts: &[u32]) -> G1Projective {
    let mut buckets = vec![G1Projective::zero(); counts.len()];
    let mut from = 0;
    for (bucket, &c) in buckets.iter_mut().zip(counts) {
        for &i in &index[from..from + c as usize] {
            let mut p = to_affine::<K>(&bases[(i & !NEG) as usize]);
            if i & NEG != 0 {
                p = -p;
            }
            bucket.add_assign_mixed(&p);
        }
        from += c as usize;
    }
    let (mut run, mut sum) = (G1Projective::zero(), G1Projective::zero());
    for b in buckets.iter().rev() {
        run += *b;
        sum += run;
    }
    sum
}

/// The window width with the fewest field multiplications.
pub fn window_bits(n: usize) -> usize {
    (4..=16).min_by_key(|&c| 254usize.div_ceil(c) * (6 * n + 14 * (1 << (c - 1)))).unwrap()
}

/// Compact GPU window width: keeps GPU bucket count <= 4096 so normalization, readback, and CPU `weigh()` stay 4x leaner.
#[cfg(target_feature = "atomics")]
fn gpu_window_bits(_n: usize, c_cpu: usize) -> usize {
    c_cpu
}

/// Builds a variable-width `(bit_pos, width)` window layout: `n_gpu` low windows of width `c_gpu`, then CPU windows of
/// width `c_cpu` covering all 254 bits.
fn window_layout(n_gpu: usize, c_gpu: usize, c_cpu: usize) -> Vec<(usize, usize)> {
    let mut layout = Vec::with_capacity(254 / c_gpu.min(c_cpu) + 2);
    let mut bit = 0usize;
    for _ in 0..n_gpu {
        if bit >= 254 {
            break;
        }
        let w = c_gpu.min(254 - bit);
        layout.push((bit, w));
        bit += w;
    }
    while bit < 254 {
        let w = c_cpu.min(254 - bit);
        layout.push((bit, w));
        bit += w;
    }
    layout
}

/// Adds half of every window's range to each scalar, except the top window. Signed digits are then plain bit fields.
fn recode_layout(scalars: &[BigInteger256], layout: &[(usize, usize)]) -> Vec<[u64; 4]> {
    let mut offset = [0u64; 4];
    for &(bit_pos, width) in &layout[..layout.len().saturating_sub(1)] {
        let b = bit_pos + width - 1;
        offset[b / 64] |= 1 << (b % 64);
    }
    scalars
        .par_iter()
        .with_min_len(1024)
        .map(|s| {
            let mut carry = 0u128;
            core::array::from_fn(|i| {
                carry += s.0[i] as u128 + offset[i] as u128;
                let word = carry as u64;
                carry >>= 64;
                word
            })
        })
        .collect()
}

/// The digits of window `(bit_pos, width)` of every recoded scalar, sorted by bucket.
fn sort_window_at(scalars: &[[u64; 4]], bit_pos: usize, width: usize, is_last: bool) -> (Vec<u32>, Vec<u32>) {
    let max_buckets = if is_last { 1usize << width } else { 1usize << (width - 1) };
    let zero = if is_last { 0i32 } else { (1i32) << (width - 1) };
    let mask = (1u64 << width) - 1;
    let (word, bit) = (bit_pos / 64, bit_pos % 64);
    let digit = |s: &[u64; 4]| -> i16 {
        let mut v = s[word] >> bit;
        if bit + width > 64 && word < 3 {
            v |= s[word + 1] << (64 - bit);
        }
        ((v & mask) as i32 - zero) as i16
    };
    let mut counts = vec![0u32; max_buckets];
    let digits: Vec<i16> = scalars
        .iter()
        .map(|s| {
            let d = digit(s);
            if d != 0 {
                counts[d.unsigned_abs() as usize - 1] += 1;
            }
            d
        })
        .collect();
    // Trim trailing empty buckets to the next power of two (the top window uses only a fraction of its range).
    let last_used = counts.iter().rposition(|&k| k > 0).map_or(0, |i| i + 1);
    let trimmed = last_used.next_power_of_two().min(max_buckets);
    counts.truncate(trimmed);
    let mut at = Vec::with_capacity(trimmed);
    let mut total = 0;
    for &k in &counts {
        at.push(total);
        total += k;
    }
    let mut index = vec![0u32; total as usize];
    for (i, &d) in digits.iter().enumerate() {
        if d != 0 {
            let p = &mut at[d.unsigned_abs() as usize - 1];
            index[*p as usize] = i as u32 | if d < 0 { NEG } else { 0 };
            *p += 1;
        }
    }
    (index, counts)
}

/// The weighted sum of buckets of points, given as [`sort_window_at`] returns them.
fn window<K: Kernel>(bases: &[Pt], (index, counts): &(Vec<u32>, Vec<u32>)) -> G1Projective {
    let mut buckets = vec![EMPTY; counts.len()];
    // Cut the buckets into runs of about TASK points.
    let mut tasks = vec![];
    {
        let (mut out, mut idx, mut cnt) = (&mut buckets[..], &index[..], &counts[..]);
        while !cnt.is_empty() {
            let (mut k, mut points) = (0, 0usize);
            while k < cnt.len() && (points < TASK || k == 0) {
                points += cnt[k] as usize;
                k += 1;
            }
            let (o, rest) = out.split_at_mut(k);
            out = rest;
            tasks.push((&idx[..points], &cnt[..k], o));
            idx = &idx[points..];
            cnt = &cnt[k..];
        }
    }
    let ok = tasks
        .into_par_iter()
        .map(|(idx, cnt, out)| idx.is_empty() || Scratch::with(|s| sum_buckets::<K>(bases, idx, cnt, out, s)).is_some())
        .reduce(|| true, |a, b| a && b);
    if ok {
        let full = counts.iter().map(|&k| k > 0).collect();
        if let Some(sum) = weigh::<K>(buckets, full) {
            return sum;
        }
    }
    window_projective::<K>(bases, index, counts)
}

/// The sum of `scalars[i] * bases[i]`, or `None` if a base is the identity. Scalars are plain integers below 2^253.
pub fn msm<K: Kernel>(bases: &[G1Affine], scalars: &[BigInteger256]) -> Option<G1Projective> {
    assert!(scalars.len() <= bases.len() && scalars.len() < NEG as usize);
    let bases = &bases[..scalars.len()];
    // Keep the CPU conversion (128 B/point), GPU upload (96 B/point), recoding and
    // bucket indices bounded together. Use the same MSM on consecutive slices of
    // the original inputs; even a one-point tail must contribute to the sum.
    const BLOCK: usize = 1 << 16;
    if is_low_memory() && scalars.len() > BLOCK {
        let mut sum = G1Projective::zero();
        for (points, terms) in bases.chunks(BLOCK).zip(scalars.chunks(BLOCK)) {
            sum += msm_block::<K>(points, terms)?;
        }
        return Some(sum);
    }
    msm_block::<K>(bases, scalars)
}

fn msm_block<K: Kernel>(bases: &[G1Affine], scalars: &[BigInteger256]) -> Option<G1Projective> {
    let c_cpu = window_bits(scalars.len());

    #[cfg(target_feature = "atomics")]
    if let Some(turn) = crate::gpu::turn(scalars.len(), gpu_window_bits(scalars.len(), c_cpu)) {
        if bases.par_iter().with_min_len(4096).any(|p| p.is_zero()) {
            return None;
        }
        let c_gpu = gpu_window_bits(scalars.len(), c_cpu);
        let layout = window_layout(turn.windows, c_gpu, c_cpu);
        let n_gpu = turn.windows.min(layout.len());
        let last_idx = layout.len() - 1;
        let recoded = recode_layout(scalars, &layout);
        let sorted: Vec<_> = (0..n_gpu)
            .into_par_iter()
            .map(|w| sort_window_at(&recoded, layout[w].0, layout[w].1, w == last_idx))
            .collect();
        let request = crate::gpu::request(turn, bases, &sorted);
        // The request owns the contiguous upload. Don't keep a second copy of all GPU
        // indices alive while allocating the CPU's points and per-window scratch.
        drop(sorted);
        let start = js_sys::Date::now();
        let mut points: Option<(Arc<Vec<Pt>>, usize)> = None;
        let rest: Vec<G1Projective> = if n_gpu < layout.len() {
            let (loaded, off) = load_bases::<K>(bases)?;
            let pts = &loaded[off..off + bases.len()];
            let r = cpu_windows::<K>(pts, &recoded, &layout, n_gpu);
            points = Some((loaded, off));
            r
        } else {
            Vec::new()
        };
        let own_ms = js_sys::Date::now() - start;
        let mut sums: Vec<_> = match request.finish::<K>(own_ms) {
            Some(gpu) => gpu,
            None => {
                let (loaded, off) = match points {
                    Some(loaded) => loaded,
                    None => load_bases::<K>(bases)?,
                };
                // Only a failed GPU request needs these windows sorted again. Keep the
                // original layout: the last GPU window isn't necessarily the top one.
                let pts = &loaded[off..off + bases.len()];
                (0..n_gpu)
                    .into_par_iter()
                    .map(|w| window::<K>(pts, &sort_window_at(&recoded, layout[w].0, layout[w].1, w == last_idx)))
                    .collect()
            }
        };
        sums.extend(rest);
        let mut total = sums[last_idx];
        for w in (0..last_idx).rev() {
            for _ in 0..layout[w].1 {
                total.double_in_place();
            }
            total += sums[w];
        }
        return Some(total);
    }

    let layout = window_layout(0, c_cpu, c_cpu);
    let last_idx = layout.len() - 1;
    let recoded = recode_layout(scalars, &layout);
    let (points, off) = load_bases::<K>(bases)?;
    let pts = &points[off..off + bases.len()];
    let sums = cpu_windows::<K>(pts, &recoded, &layout, 0);
    let mut total = sums[last_idx];
    for w in (0..last_idx).rev() {
        for _ in 0..layout[w].1 {
            total.double_in_place();
        }
        total += sums[w];
    }
    Some(total)
}

/// Keep the four-window bound for the largest commitments. For smaller ones,
/// spend the same scratch budget on more independent windows, with fewer barriers.
fn cpu_windows<K: Kernel>(
    pts: &[Pt],
    recoded: &[[u64; 4]],
    layout: &[(usize, usize)],
    start: usize,
) -> Vec<G1Projective> {
    let batch = if is_low_memory() {
        match pts.len() {
            0..=65_536 => 16,
            65_537..=131_072 => 8,
            _ => 4,
        }
    } else {
        layout.len()
    };
    let mut out = Vec::with_capacity(layout.len() - start);
    for first in (start..layout.len()).step_by(batch) {
        let end = (first + batch).min(layout.len());
        let part: Vec<_> = (first..end)
            .into_par_iter()
            .map(|w| {
                let (bit, width) = layout[w];
                window::<K>(pts, &sort_window_at(recoded, bit, width, w + 1 == layout.len()))
            })
            .collect();
        out.extend(part);
    }
    out
}
