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

/// An affine point: both coordinates reduced, in the kernel's Montgomery form. Never the identity.
#[repr(C, align(16))]
#[derive(Clone, Copy)]
pub struct Packed {
    pub x: [u64; 6],
    pub y: [u64; 6],
}

/// An affine point in a kernel's working form.
#[repr(C, align(64))]
#[derive(Clone, Copy)]
struct Pt {
    x: [u64; 8],
    y: [u64; 8],
}
const EMPTY: Pt = Pt { x: [0; 8], y: [0; 8] };

/// Additions that share an inversion.
const BATCH: usize = 2048;
/// Points one bucket task handles, about 5 ms of work.
const TASK: usize = 1 << 14;

fn raw(v: &Fq) -> [u64; 6] {
    v.0.0
}
fn fq(v: [u64; 6]) -> Fq {
    Fp384(BigInteger384(v), core::marker::PhantomData)
}

/// Converts field elements between snarkVM's Montgomery form and the kernel's.
pub fn convert<K: Kernel>(a: [u64; 6], b: [u64; 6], factor: &[u64; 6]) -> [[u64; 6]; 2] {
    K::pack(&K::mul(&K::unpack(&a, &b), &K::unpack(factor, factor)))
}

/// Takes points out of snarkVM's form, or returns `None` if one is the identity, which has no packed form.
pub fn pack_bases<K: Kernel>(bases: &[G1Affine]) -> Option<Vec<Packed>> {
    bases
        .par_iter()
        .with_min_len(1024)
        .map(|p| {
            if p.is_zero() {
                return None;
            }
            let [x, y] = convert::<K>(raw(&p.to_x_coordinate()), raw(&p.to_y_coordinate()), &K::FROM);
            Some(Packed { x, y })
        })
        .collect()
}

/// [`msm`] over snarkVM's types. Packing costs about two percent of the sum, so nothing is kept between calls.
pub fn msm_affine<K: Kernel>(bases: &[G1Affine], scalars: &[BigInteger256]) -> Option<G1Projective> {
    let bases = pack_bases::<K>(&bases[..scalars.len()])?;
    Some(msm::<K>(&bases, scalars))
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
    bases: &'a [Packed],
    index: &'a [u32],
}
pub(crate) const NEG: u32 = 1 << 31;
impl<K: Kernel> Source<K> for Selected<'_> {
    #[inline(always)]
    fn x(&self, i: usize, j: usize) -> K::V {
        K::unpack(&self.bases[(self.index[i] & !NEG) as usize].x, &self.bases[(self.index[j] & !NEG) as usize].x)
    }
    #[inline(always)]
    fn y(&self, i: usize, j: usize) -> K::V {
        let (a, b) = (self.index[i], self.index[j]);
        let y = |v: u32| {
            let y = &self.bases[(v & !NEG) as usize].y;
            if v & NEG != 0 { neg(y) } else { *y }
        };
        K::unpack(&y(a), &y(b))
    }
}
#[inline(always)]
fn neg(y: &[u64; 6]) -> [u64; 6] {
    let mut r = [0; 6];
    let mut borrow = false;
    let mut i = 0;
    while i < 6 {
        let (d, b1) = crate::P64[i].overflowing_sub(y[i]);
        let (d, b2) = d.overflowing_sub(borrow as u64);
        r[i] = d;
        borrow = b1 | b2;
        i += 1;
    }
    r
}

/// Scratch space a thread keeps between batches.
struct Scratch<K: Kernel> {
    prefix: Vec<K::V>,
    delta: Vec<K::V>,
}
impl<K: Kernel> Scratch<K> {
    fn new() -> Self {
        Self { prefix: Vec::with_capacity(BATCH / 2 + 1), delta: Vec::with_capacity(BATCH / 2 + 1) }
    }
}

/// Adds point `a` and point `b` for each `(a, b, to)`, writing to `out[to]`. Returns `false`, with `out` unspecified,
/// if two points share an x coordinate.
#[inline(always)]
fn add_all<K: Kernel, S: Source<K> + ?Sized>(
    src: &S,
    jobs: &[(u32, u32, u32)],
    out: &mut [Pt],
    s: &mut Scratch<K>,
) -> bool {
    for jobs in jobs.chunks(BATCH) {
        s.prefix.clear();
        s.delta.clear();
        let mut acc = K::unpack(&K::ONE, &K::ONE);
        let half = jobs.len().div_ceil(2);
        // An odd job is done twice.
        let pick = |k: usize| (jobs[2 * k], jobs[(2 * k + 1).min(jobs.len() - 1)]);
        for k in 0..half {
            let (p, q) = pick(k);
            let d = K::sub(&src.x(p.1 as usize, q.1 as usize), &src.x(p.0 as usize, q.0 as usize));
            s.prefix.push(acc);
            acc = K::mul(&d, &acc);
            s.delta.push(d);
        }
        let Some(mut inv) = invert::<K>(&acc) else { return false };
        for k in (0..half).rev() {
            let (p, q) = pick(k);
            let i = K::mul(&s.prefix[k], &inv);
            inv = K::mul(&s.delta[k], &inv);
            let (x1, y1) = (src.x(p.0 as usize, q.0 as usize), src.y(p.0 as usize, q.0 as usize));
            let (x2, y2) = (src.x(p.1 as usize, q.1 as usize), src.y(p.1 as usize, q.1 as usize));
            let l = K::mul(&K::sub(&y2, &y1), &i);
            let x3 = K::norm(&K::sub(&K::sub(&K::sqr(&l), &x1), &x2));
            let y3 = K::norm(&K::sub(&K::mul(&K::sub(&x1, &x3), &l), &y1));
            let (mut a, mut b) = (EMPTY, EMPTY);
            K::store(&x3, &mut a.x, &mut b.x);
            K::store(&y3, &mut a.y, &mut b.y);
            out[q.2 as usize] = b;
            out[p.2 as usize] = a;
        }
    }
    true
}

/// Sums each bucket: bucket `k` takes the next `counts[k]` entries of `index`. `None` if two partial sums collide.
fn sum_buckets<K: Kernel>(
    bases: &[Packed],
    index: &[u32],
    counts: &[u32],
    out: &mut [Pt],
    s: &mut Scratch<K>,
) -> Option<()> {
    let mut counts = counts.to_vec();
    let mut jobs = Vec::with_capacity(index.len() / 2 + 1);
    let mut lone = vec![];
    let plan = |counts: &mut [u32], jobs: &mut Vec<(u32, u32, u32)>, lone: &mut Vec<(u32, u32)>| -> u32 {
        jobs.clear();
        lone.clear();
        let (mut from, mut to) = (0u32, 0u32);
        for c in counts.iter_mut() {
            for _ in 0..*c / 2 {
                jobs.push((from, from + 1, to));
                from += 2;
                to += 1;
            }
            if *c % 2 == 1 {
                lone.push((from, to));
                from += 1;
                to += 1;
            }
            *c = c.div_ceil(2);
        }
        to
    };
    let src = Selected { bases, index };
    let n = plan(&mut counts, &mut jobs, &mut lone) as usize;
    let mut cur = vec![EMPTY; n];
    if !add_all::<K, _>(&src, &jobs, &mut cur, s) {
        return None;
    }
    for &(from, to) in &lone {
        let i = from as usize;
        let (x, y) = (Source::<K>::x(&src, i, i), Source::<K>::y(&src, i, i));
        let mut p = EMPTY;
        let mut unused = [0; 8];
        K::store(&x, &mut p.x, &mut unused);
        K::store(&y, &mut p.y, &mut unused);
        cur[to as usize] = p;
    }
    let mut next = vec![EMPTY; n.div_ceil(2) + counts.len()];
    while counts.iter().any(|&c| c > 1) {
        plan(&mut counts, &mut jobs, &mut lone);
        if !add_all::<K, _>(&cur[..], &jobs, &mut next[..], s) {
            return None;
        }
        for &(from, to) in &lone {
            next[to as usize] = cur[from as usize];
        }
        core::mem::swap(&mut cur, &mut next);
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
        if !add_all::<K, _>(&pts[..], &jobs, &mut out, s) {
            return None;
        }
        pts = out;
        cur = next;
    }
    let mut counts: Vec<u32> = odd.iter().map(|o| o.len() as u32).collect();
    let mut cur: Vec<Pt> = odd.concat();
    while counts.iter().any(|&c| c > 1) {
        let (mut from, mut to) = (0u32, 0u32);
        let mut jobs = vec![];
        let mut lone = vec![];
        for c in counts.iter_mut() {
            for _ in 0..*c / 2 {
                jobs.push((from, from + 1, to));
                from += 2;
                to += 1;
            }
            if *c % 2 == 1 {
                lone.push((from, to));
                from += 1;
                to += 1;
            }
            *c = c.div_ceil(2);
        }
        let mut next = vec![EMPTY; to as usize];
        if !add_all::<K, _>(&cur[..], &jobs, &mut next, s) {
            return None;
        }
        for (from, to) in lone {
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
fn window_projective<K: Kernel>(bases: &[Packed], index: &[u32], counts: &[u32]) -> G1Projective {
    let mut buckets = vec![G1Projective::zero(); counts.len()];
    let mut from = 0;
    for (bucket, &c) in buckets.iter_mut().zip(counts) {
        for &i in &index[from..from + c as usize] {
            let b = &bases[(i & !NEG) as usize];
            let [x, y] = convert::<K>(b.x, b.y, &K::TO);
            let y = if i & NEG != 0 { -fq(y) } else { fq(y) };
            bucket.add_assign_mixed(&point(fq(x), y));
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

/// The digits of window `w` of every scalar, sorted by bucket: the indices (top bit set for a negative digit) and the
/// size of each bucket.
fn sort_window(scalars: &[BigInteger256], c: usize, w: usize) -> (Vec<u32>, Vec<u32>) {
    let half = 1usize << (c - 1);
    // Adding half of every window's range up front turns the signed recoding into a plain bit field.
    let mut offset = [0u64; 5];
    for i in 0..254usize.div_ceil(c) {
        let b = i * c + c - 1;
        if b / 64 < 5 {
            offset[b / 64] |= 1 << (b % 64);
        }
    }
    let digit = |s: &BigInteger256| -> i32 {
        let mut t = [0u64; 5];
        let mut carry = 0u128;
        for i in 0..5 {
            let v = (if i < 4 { s.0[i] } else { 0 }) as u128 + offset[i] as u128 + carry;
            t[i] = v as u64;
            carry = v >> 64;
        }
        let b = w * c;
        let mut v = t[b / 64] >> (b % 64);
        if b % 64 + c > 64 && b / 64 + 1 < 5 {
            v |= t[b / 64 + 1] << (64 - b % 64);
        }
        (v & ((1 << c) - 1)) as i32 - half as i32
    };
    let mut counts = vec![0u32; half];
    let digits: Vec<i32> = scalars
        .iter()
        .map(|s| {
            let d = digit(s);
            if d != 0 {
                counts[d.unsigned_abs() as usize - 1] += 1;
            }
            d
        })
        .collect();
    let mut at = Vec::with_capacity(half);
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
fn window<K: Kernel>(bases: &[Packed], (index, counts): &(Vec<u32>, Vec<u32>)) -> G1Projective {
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
        .map(|(idx, cnt, out)| idx.is_empty() || sum_buckets::<K>(bases, idx, cnt, out, &mut Scratch::new()).is_some())
        .reduce(|| true, |a, b| a && b);
    if ok {
        let full = counts.iter().map(|&k| k > 0).collect();
        if let Some(sum) = weigh::<K>(buckets, full, &mut Scratch::new()) {
            return sum;
        }
    }
    window_projective::<K>(bases, index, counts)
}

/// The sum of each window, by the threads and, if there is one that helps, a GPU.
fn windows<K: Kernel>(bases: &[Packed], scalars: &[BigInteger256], c: usize, count: usize) -> Vec<G1Projective> {
    let own = |from: usize| -> Vec<_> {
        (from..count).into_par_iter().map(|w| window::<K>(bases, &sort_window(scalars, c, w))).collect()
    };
    #[cfg(target_feature = "atomics")]
    if let Some(turn) = crate::gpu::turn(scalars.len(), count) {
        let sorted: Vec<_> = (0..turn.windows).into_par_iter().map(|w| sort_window(scalars, c, w)).collect();
        let request = crate::gpu::request::<K>(turn, bases, &sorted);
        let start = js_sys::Date::now();
        let rest = own(sorted.len());
        let mut sums: Vec<_> = match request.finish::<K>(js_sys::Date::now() - start) {
            Some(gpu) => gpu.windows.par_iter().map(|w| window::<K>(&gpu.points, w)).collect(),
            None => sorted.par_iter().map(|w| window::<K>(bases, w)).collect(),
        };
        sums.extend(rest);
        return sums;
    }
    own(0)
}

/// The sum of `scalars[i] * bases[i]`. Scalars are plain integers below 2^253.
pub fn msm<K: Kernel>(bases: &[Packed], scalars: &[BigInteger256]) -> G1Projective {
    assert!(scalars.len() <= bases.len() && scalars.len() < NEG as usize);
    if scalars.is_empty() {
        return G1Projective::zero();
    }
    let c = window_bits(scalars.len());
    let sums = windows::<K>(&bases[..scalars.len()], scalars, c, 254usize.div_ceil(c));
    let mut total = G1Projective::zero();
    for s in sums.iter().rev() {
        for _ in 0..c {
            total.double_in_place();
        }
        total += *s;
    }
    total
}
