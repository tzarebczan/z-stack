//! Pippenger's method over G1 with signed digits. Buckets are summed as trees of affine additions that share one
//! inversion per batch, two additions per vector operation. No bucket is touched by two threads.
use crate::{Choice, kernel::Kernel};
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
    mem::size_of,
    sync::{Arc, Mutex},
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
/// Points one bucket task handles, about 5 ms of work.
const TASK: usize = 1 << 14;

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

struct BaseSlot {
    from: usize,
    len: usize,
    kernel: Choice,
    samples: Vec<(usize, G1Affine)>,
    points: Arc<Vec<Pt>>,
}
/// One cached set of converted base points, matched by address and sampled points just like `gpu.rs`.
/// Holding a single slot (dropped before allocating its replacement) avoids growing peak memory while
/// hitting on consecutive sums over the same SRS prefix or shifted suffix.
static BASE_CACHE: Mutex<Option<BaseSlot>> = Mutex::new(None);

/// Drops cached converted base points. Call when SRS buffers are replaced or freed.
pub fn forget_bases() {
    *BASE_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

/// Takes points out of snarkVM's form (reusing the cached conversion if `bases` is a subslice of it),
/// or returns `None` if one is the identity.
fn load_bases<K: Kernel>(bases: &[G1Affine]) -> Option<(Arc<Vec<Pt>>, usize)> {
    const MIN_CACHE: usize = 1 << 13;
    const SAMPLES: usize = 64;
    let from = bases.as_ptr() as usize;
    let len = bases.len();
    let stride = size_of::<G1Affine>();

    if len >= MIN_CACHE {
        let mut cache = BASE_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(slot) = cache.as_ref()
            && slot.kernel == K::CHOICE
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
                    return Some((slot.points.clone(), offset));
                }
            }
        }
        // Drop the old slot before allocating the new one so peak memory stays bounded to one set.
        *cache = None;
    }

    let converted: Vec<Pt> = bases
        .par_iter()
        .with_min_len(1024)
        .map(|p| {
            if p.is_zero() {
                return None;
            }
            let v = K::load_mont(&raw(&p.to_x_coordinate()), &raw(&p.to_y_coordinate()));
            let mut point = EMPTY;
            K::store(&v, &mut point.x, &mut point.y);
            Some(point)
        })
        .collect::<Option<Vec<Pt>>>()?;
    let points = Arc::new(converted);

    if len >= MIN_CACHE {
        let step = len.div_ceil(SAMPLES).max(1);
        let mut samples: Vec<(usize, G1Affine)> = (0..len).step_by(step).map(|i| (i, bases[i])).collect();
        if samples.last().is_none_or(|&(i, _)| i != len - 1) {
            samples.push((len - 1, bases[len - 1]));
        }
        let mut cache = BASE_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *cache = Some(BaseSlot { from, len, kernel: K::CHOICE, samples, points: points.clone() });
    }
    Some((points, 0))
}

fn point(x: Fq, y: Fq) -> G1Affine {
    G1Affine::from_coordinates_unchecked((x, y, false))
}

fn to_affine<K: Kernel>(p: &Pt) -> G1Affine {
    let v = K::load(&p.x, &p.y);
    let [x, y] = K::pack(&K::mul(&v, &K::unpack(&K::TO, &K::TO)));
    point(fq(x), fq(y))
}

/// The inverses of both lanes, or `None` if one is zero.
#[inline(never)]
pub(crate) fn invert<K: Kernel>(v: &K::V) -> Option<K::V> {
    let [a, b] = K::pack(&K::mul(v, &K::unpack(&K::TO, &K::TO)));
    let (a, b) = (fq(a), fq(b));
    let i = (a * b).inverse()?;
    let (ia, ib) = (i * b, i * a);
    let from = K::unpack(&K::FROM, &K::FROM);
    Some(K::mul(&K::unpack(&raw(&ia), &raw(&ib)), &from))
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
            out[q.2 as usize] = b;
            out[p.2 as usize] = a;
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
    if !add_all::<K, _>(&src, &plan.jobs, cur, prefix, delta) {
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
        if !add_all::<K, _>(&cur[..], &plan.jobs, next, prefix, delta) {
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

/// The sum of `(k + 1) * buckets[k]` over the buckets that hold a point. The number of buckets is a power of two.
fn weigh<K: Kernel>(buckets: Vec<Pt>, full: Vec<bool>, s: &mut Scratch<K>) -> Option<G1Projective> {
    let Scratch { prefix, delta, plan, .. } = s;
    // Level by level, halve the weights: sum w * C[w] = 2 * sum w * (C[2w] + C[2w + 1]) + sum C[2w + 1].
    let m = buckets.len();
    let levels = m.trailing_zeros() as usize;
    // Each level's odd entries, summed later in shared batches.
    let mut odd: Vec<Vec<Pt>> = vec![vec![]; levels + 1];
    odd[levels].extend(full[m - 1].then_some(buckets[m - 1]));
    // C[w] is bucket w - 1; the last bucket has weight m, one at the top level.
    let mut cur: Vec<Option<u32>> = (0..m).map(|w| (w > 0 && full[w - 1]).then(|| w as u32 - 1)).collect();
    let mut pts = buckets;
    for level in 0..levels {
        let half = cur.len() / 2;
        let mut out = vec![EMPTY; half];
        let mut jobs = vec![];
        let mut next = vec![None; half];
        for w in 0..half {
            if let Some(i) = cur[2 * w + 1] {
                odd[level].push(pts[i as usize]);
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
        if !add_all::<K, _>(&pts[..], &jobs, &mut out, prefix, delta) {
            return None;
        }
        pts = out;
        cur = next;
    }
    let mut counts: Vec<u32> = odd.iter().map(|o| o.len() as u32).collect();
    let mut cur: Vec<Pt> = odd.concat();
    while counts.iter().any(|&c| c > 1) {
        let mut next = vec![EMPTY; plan.next(&mut counts)];
        if !add_all::<K, _>(&cur[..], &plan.jobs, &mut next, prefix, delta) {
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

/// Adds half of every window's range to each scalar, but for the last window's. Signed digits are then plain bit fields.
fn recode(scalars: &[BigInteger256], c: usize) -> Vec<[u64; 4]> {
    let mut offset = [0u64; 4];
    for w in 0..254usize.div_ceil(c) - 1 {
        let b = w * c + c - 1;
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

/// The digits of window `w` of every recoded scalar, sorted by bucket: the indices (top bit set for a negative digit)
/// and the size of each bucket.
fn sort_window(scalars: &[[u64; 4]], c: usize, w: usize) -> (Vec<u32>, Vec<u32>) {
    let half = 1usize << (c - 1);
    // The last window holds fewer than `c` bits, so its digits are positive and at most half its range as they are.
    let zero = if w + 1 < 254usize.div_ceil(c) { half as i32 } else { 0 };
    let (word, bit) = (w * c / 64, w * c % 64);
    let digit = |s: &[u64; 4]| -> i16 {
        let mut v = s[word] >> bit;
        if bit + c > 64 && word < 3 {
            v |= s[word + 1] << (64 - bit);
        }
        ((v & ((1 << c) - 1)) as i32 - zero) as i16
    };
    let mut counts = vec![0u32; half];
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
    // Trim trailing empty buckets to the next power of two (the top window uses only ~15% of its range).
    let last_used = counts.iter().rposition(|&k| k > 0).map_or(0, |i| i + 1);
    let trimmed = last_used.next_power_of_two().min(half);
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

/// The weighted sum of buckets of points, given as [`sort_window`] returns them.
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
        if let Some(sum) = Scratch::with(|s| weigh::<K>(buckets, full, s)) {
            return sum;
        }
    }
    window_projective::<K>(bases, index, counts)
}

/// The sum of each window, by the threads and, if there is one that helps, a GPU.
fn windows<K: Kernel>(bases: &[G1Affine], scalars: &[[u64; 4]], c: usize) -> Option<Vec<G1Projective>> {
    let count = 254usize.div_ceil(c);
    let own = |points: &[Pt], from: usize| -> Vec<_> {
        (from..count).into_par_iter().map(|w| window::<K>(points, &sort_window(scalars, c, w))).collect()
    };
    #[cfg(target_feature = "atomics")]
    if let Some(turn) = crate::gpu::turn(scalars.len(), count) {
        if bases.par_iter().with_min_len(4096).any(|p| p.is_zero()) {
            return None;
        }
        let sorted: Vec<_> = (0..turn.windows).into_par_iter().map(|w| sort_window(scalars, c, w)).collect();
        let request = crate::gpu::request(turn, bases, &sorted);
        let start = js_sys::Date::now();
        let mut points: Option<(Arc<Vec<Pt>>, usize)> = None;
        let rest = if sorted.len() < count {
            let (loaded, offset) = load_bases::<K>(bases)?;
            let r = own(&loaded[offset..offset + bases.len()], sorted.len());
            points = Some((loaded, offset));
            r
        } else {
            Vec::new()
        };
        let own_ms = js_sys::Date::now() - start;
        let mut sums: Vec<_> = match request.finish::<K>(own_ms) {
            Some(gpu) => gpu,
            None => {
                let (loaded, offset) = match points {
                    Some(loaded) => loaded,
                    None => load_bases::<K>(bases)?,
                };
                let slice = &loaded[offset..offset + bases.len()];
                sorted.par_iter().map(|w| window::<K>(slice, w)).collect()
            }
        };
        sums.extend(rest);
        return Some(sums);
    }
    let (points, offset) = load_bases::<K>(bases)?;
    Some(own(&points[offset..offset + bases.len()], 0))
}

/// The sum of `scalars[i] * bases[i]`, or `None` if a base is the identity. Scalars are plain integers below 2^253.
pub fn msm<K: Kernel>(bases: &[G1Affine], scalars: &[BigInteger256]) -> Option<G1Projective> {
    assert!(scalars.len() <= bases.len() && scalars.len() < NEG as usize);
    let bases = &bases[..scalars.len()];
    let c = window_bits(scalars.len());
    let sums = windows::<K>(bases, &recode(scalars, c), c)?;
    let mut total = G1Projective::zero();
    for s in sums.iter().rev() {
        for _ in 0..c {
            total.double_in_place();
        }
        total += *s;
    }
    Some(total)
}
