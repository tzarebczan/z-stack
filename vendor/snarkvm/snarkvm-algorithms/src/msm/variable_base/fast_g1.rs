#![allow(unsafe_code)]
//! [z-stack] Work-stealing, counting-sorted, tree-weighed Pippenger MSM for native BLS12-377 G1.
//!
//! Designed for heterogeneous ARM64 mobile CPUs (big.LITTLE) and desktop x86-64 CPUs:
//! - 2-slot compact 96-byte `Pt` SRS cache (no `infinity` padding, 1.5 cache lines/pt, `is_zero` checked once).
//! - O(N) counting sort per window with zero intermediate `digits` allocation.
//! - Fine-grained work-stealing tasks (`TASK = 4096` points) so fast cores steal work from slow cores.
//! - Fused AArch64 `affine_add_step` (1.7 KB code size, loads modulus once per point add instead of 11x).
//! - Binary-tree affine `weigh()` (~12 Fq muls per bucket vs ~31 in projective running-sum).

use core::cell::RefCell;
use rayon::prelude::*;
use snarkvm_curves::{
    AffineCurve,
    ProjectiveCurve,
    bls12_377::{Fq, G1Affine, G1Projective},
};
use snarkvm_fields::{Field, One, Zero};
use snarkvm_utilities::BigInteger256;
use std::sync::{Arc, RwLock};


/// Compact non-identity affine point (96 bytes = `[u64; 12]`, no `infinity` padding).
#[repr(C)]
#[derive(Clone, Copy)]
struct Pt {
    x: Fq,
    y: Fq,
}

const ZERO_FQ: Fq = snarkvm_fields::Fp384(snarkvm_utilities::BigInteger384([0; 6]), core::marker::PhantomData);
const EMPTY: Pt = Pt { x: ZERO_FQ, y: ZERO_FQ };
/// Additions sharing one Montgomery batch inversion: 256 * 96 B = 24 KB fits cleanly in L1D cache.
const BATCH: usize = 256;
/// Points per bucket accumulation task; fine enough to balance big.LITTLE phone cores with zero tail stall.
const TASK: usize = 1 << 12;
const NEG: u32 = 1 << 31;

#[cfg(target_arch = "aarch64")]
const FQ_MODULUS: [u64; 7] = {
    use snarkvm_curves::bls12_377::FqParameters;
    use snarkvm_fields::FieldParameters;
    let p = FqParameters::MODULUS.0;
    [p[0], p[1], p[2], p[3], p[4], p[5], FqParameters::INV]
};

#[derive(Clone)]
struct CachedBases {
    ptr: usize,
    len: usize,
    first: G1Affine,
    last: G1Affine,
    pts: Arc<Vec<Pt>>,
}

static BASE_CACHE: RwLock<Vec<CachedBases>> = RwLock::new(Vec::new());

/// Returns compact 96-byte `Pt` array for `bases`, caching the 2 most recent SRS slices (or `None` if any base is zero).
fn cached_pts(bases: &[G1Affine]) -> Option<Arc<Vec<Pt>>> {
    let key_ptr = bases.as_ptr() as usize;
    let key_len = bases.len();
    let first = bases[0];
    let last = bases[key_len - 1];
    {
        let guard = BASE_CACHE.read().unwrap();
        if let Some(hit) = guard.iter().find(|e| e.ptr == key_ptr && e.len == key_len && e.first == first && e.last == last) {
            return Some(Arc::clone(&hit.pts));
        }
    }
    if bases.par_iter().with_min_len(4096).any(|p| p.is_zero()) {
        return None;
    }
    let pts: Arc<Vec<Pt>> = Arc::new(
        bases
            .par_iter()
            .with_min_len(4096)
            .map(|p| Pt { x: p.to_x_coordinate(), y: p.to_y_coordinate() })
            .collect(),
    );
    let mut guard = BASE_CACHE.write().unwrap();
    if let Some(hit) = guard.iter().find(|e| e.ptr == key_ptr && e.len == key_len && e.first == first && e.last == last) {
        return Some(Arc::clone(&hit.pts));
    }
    if guard.len() >= 2 {
        guard.remove(0);
    }
    guard.push(CachedBases { ptr: key_ptr, len: key_len, first, last, pts: Arc::clone(&pts) });
    Some(pts)
}

#[inline(always)]
fn prefetch_pt(ptr: *const Pt) {
    #[cfg(target_arch = "x86_64")]
    unsafe {
        core::arch::x86_64::_mm_prefetch(ptr.cast::<i8>(), core::arch::x86_64::_MM_HINT_T0);
        core::arch::x86_64::_mm_prefetch(ptr.cast::<i8>().add(64), core::arch::x86_64::_MM_HINT_T0);
    }
    #[cfg(target_arch = "aarch64")]
    unsafe {
        core::arch::asm!(
            "prfm pldl1keep, [{p}]",
            "prfm pldl1keep, [{p}, #64]",
            p = in(reg) ptr,
            options(nostack, preserves_flags),
        );
    }
    #[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
    let _ = ptr;
}

#[derive(Default)]
struct Plan {
    jobs: Vec<(u32, u32, u32)>,
    lone: Vec<(u32, u32)>,
}

impl Plan {
    fn next(&mut self, counts: &mut [u32]) -> usize {
        self.jobs.clear();
        self.lone.clear();
        let (mut from, mut to) = (0u32, 0u32);
        for c in counts.iter_mut() {
            let pairs = *c / 2;
            for _ in 0..pairs {
                self.jobs.push((from, from + 1, to));
                from += 2;
                to += 1;
            }
            if *c & 1 != 0 {
                self.lone.push((from, to));
                from += 1;
                to += 1;
            }
            *c = c.div_ceil(2);
        }
        to as usize
    }
}

#[derive(Default)]
struct Scratch {
    prefix: Vec<Fq>,
    delta: Vec<Fq>,
    layers: [Vec<Pt>; 2],
    plan: Plan,
}

thread_local! {
    static SCRATCH: RefCell<Scratch> = RefCell::new(Scratch::default());
}

fn with_scratch<R>(f: impl FnOnce(&mut Scratch) -> R) -> R {
    SCRATCH.with(|s| f(&mut s.borrow_mut()))
}

#[inline(always)]
fn at_least(v: &mut Vec<Pt>, n: usize) {
    if v.len() < n {
        v.resize(n, EMPTY);
    }
}

#[inline(always)]
fn finish_affine_pair(p1: &Pt, p2: &Pt, prefix_k: &Fq, delta_k: &Fq, inv: &mut Fq, out: &mut Pt, neg_mask: u64) {
    #[cfg(target_arch = "aarch64")]
    {
        let args = snarkvm_fields::aarch64::fp384::AffineAddArgs {
            p1: (p1 as *const Pt).cast::<[u64; 12]>(),
            p2: (p2 as *const Pt).cast::<[u64; 12]>(),
            prefix_k: &(prefix_k.0).0,
            delta_k: &(delta_k.0).0,
            inv: &mut (inv.0).0,
            out: (out as *mut Pt).cast::<[u64; 12]>(),
            neg_mask,
        };
        snarkvm_fields::aarch64::fp384::affine_add_step(&args, &FQ_MODULUS);
    }
    #[cfg(not(target_arch = "aarch64"))]
    {
        let inv_d = *prefix_k * *inv;
        *inv *= *delta_k;
        let y1 = if neg_mask & 1 != 0 { -p1.y } else { p1.y };
        let y2 = if neg_mask & 2 != 0 { -p2.y } else { p2.y };
        let l = (y2 - y1) * inv_d;
        let x3 = l.square() - p1.x - p2.x;
        let y3 = (p1.x - x3) * l - y1;
        *out = Pt { x: x3, y: y3 };
    }
}

/// First tree round: reads directly from compact 96-byte cached `Pt` SRS with Pass-1 and Pass-2 prefetching.
fn add_all_bases(
    bases: &[Pt],
    index: &[u32],
    jobs: &[(u32, u32, u32)],
    out: &mut [Pt],
    prefix: &mut Vec<Fq>,
    delta: &mut Vec<Fq>,
) -> bool {
    const PREFETCH_DIST: usize = 8;
    for chunk in jobs.chunks(BATCH) {
        prefix.clear();
        delta.clear();
        let mut acc = Fq::one();
        for (k, &(i, j, _)) in chunk.iter().enumerate() {
            if k + PREFETCH_DIST < chunk.len() {
                let (pi, pj, _) = chunk[k + PREFETCH_DIST];
                prefetch_pt(bases.as_ptr().wrapping_add((index[pi as usize] & !NEG) as usize));
                prefetch_pt(bases.as_ptr().wrapping_add((index[pj as usize] & !NEG) as usize));
            }
            let x1 = bases[(index[i as usize] & !NEG) as usize].x;
            let x2 = bases[(index[j as usize] & !NEG) as usize].x;
            let d = x2 - x1;
            prefix.push(acc);
            acc *= d;
            delta.push(d);
        }
        let Some(mut inv) = acc.inverse() else {
            return false;
        };
        for k in (0..chunk.len()).rev() {
            if k >= PREFETCH_DIST {
                let (pi, pj, _) = chunk[k - PREFETCH_DIST];
                prefetch_pt(bases.as_ptr().wrapping_add((index[pi as usize] & !NEG) as usize));
                prefetch_pt(bases.as_ptr().wrapping_add((index[pj as usize] & !NEG) as usize));
            }
            let (i, j, to) = chunk[k];
            let ai = index[i as usize];
            let bj = index[j as usize];
            let p1 = &bases[(ai & !NEG) as usize];
            let p2 = &bases[(bj & !NEG) as usize];
            let neg_mask = ((ai >> 31) as u64) | (((bj >> 31) as u64) << 1);
            finish_affine_pair(p1, p2, &prefix[k], &delta[k], &mut inv, &mut out[to as usize], neg_mask);
        }
    }
    true
}

/// Inner tree rounds and `weigh`: reads compact `Pt` directly from `src`.
fn add_all_pts(
    src: &[Pt],
    jobs: &[(u32, u32, u32)],
    out: &mut [Pt],
    offset: usize,
    prefix: &mut Vec<Fq>,
    delta: &mut Vec<Fq>,
) -> bool {
    for chunk in jobs.chunks(BATCH) {
        prefix.clear();
        delta.clear();
        let mut acc = Fq::one();
        for &(i, j, _) in chunk {
            let d = src[j as usize].x - src[i as usize].x;
            prefix.push(acc);
            acc *= d;
            delta.push(d);
        }
        let Some(mut inv) = acc.inverse() else {
            return false;
        };
        for k in (0..chunk.len()).rev() {
            let (i, j, to) = chunk[k];
            finish_affine_pair(&src[i as usize], &src[j as usize], &prefix[k], &delta[k], &mut inv, &mut out[to as usize - offset], 0);
        }
    }
    true
}

/// Destinations are strictly increasing, so even sparse jobs can split the output safely.
fn add_all_pts_par(src: &[Pt], jobs: &[(u32, u32, u32)], out: &mut [Pt]) -> bool {
    if jobs.len() < 2 * BATCH {
        return with_scratch(|s| add_all_pts(src, jobs, out, 0, &mut s.prefix, &mut s.delta));
    }
    let chunk_size = (jobs.len() / 16).clamp(BATCH, 2048);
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
        with_scratch(|s| add_all_pts(src, chunk, dst, offset, &mut s.prefix, &mut s.delta))
    })
}

fn sum_buckets(bases: &[Pt], index: &[u32], counts: &[u32], out: &mut [Pt], s: &mut Scratch) -> Option<()> {
    let Scratch { prefix, delta, layers: [cur, next], plan } = s;
    let mut counts = counts.to_vec();
    at_least(cur, plan.next(&mut counts));
    if !add_all_bases(bases, index, &plan.jobs, cur, prefix, delta) {
        return None;
    }
    for &(from, to) in &plan.lone {
        let entry = index[from as usize];
        let p = bases[(entry & !NEG) as usize];
        cur[to as usize] = Pt { x: p.x, y: if entry & NEG != 0 { -p.y } else { p.y } };
    }
    while counts.iter().any(|&c| c > 1) {
        at_least(next, plan.next(&mut counts));
        if !add_all_pts(cur, &plan.jobs, next, 0, prefix, delta) {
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

/// Binary-tree affine bucket reduction: computes `sum_{k=0..m-1} (k + 1) * buckets[k]` in ~2 affine adds per bucket.
fn weigh(buckets: Vec<Pt>, full: Vec<bool>) -> Option<G1Projective> {
    let m = buckets.len();
    if m == 0 {
        return Some(G1Projective::zero());
    }
    let levels = m.trailing_zeros() as usize;
    // Store the odd points in level order. There are at most m/2 + m/4 + ... + 1
    // of them plus the weight-m point. Avoid growing and concatenating one Vec per level.
    let mut odd = Vec::with_capacity(m);
    let mut counts = Vec::with_capacity(levels + 1);
    let top = full[m - 1].then_some(buckets[m - 1]);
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
        if !add_all_pts_par(&pts, &jobs, &mut out) {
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
        if !add_all_pts_par(&cur, &plan.jobs, &mut next) {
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
            let p = cur[end];
            sum.add_assign_mixed(&G1Affine::from_coordinates_unchecked((p.x, p.y, false)));
        }
    }
    Some(sum)
}

fn window_projective(bases: &[Pt], index: &[u32], counts: &[u32]) -> G1Projective {
    let mut buckets = vec![G1Projective::zero(); counts.len()];
    let mut from = 0;
    for (bucket, &c) in buckets.iter_mut().zip(counts) {
        for &i in &index[from..from + c as usize] {
            let p = bases[(i & !NEG) as usize];
            let aff = G1Affine::from_coordinates_unchecked((p.x, if i & NEG != 0 { -p.y } else { p.y }, false));
            bucket.add_assign_mixed(&aff);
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

#[inline]
fn window_bits(n: usize) -> usize {
    // 6 Fq muls per bucket addition, 12 Fq muls per bucket in binary-tree affine `weigh`.
    (5..=16).min_by_key(|&c| 254usize.div_ceil(c) * (6 * n + 12 * (1 << (c - 1)))).unwrap()
}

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

/// O(N) counting sort of window `w` digits into bucket-ordered base indices.
fn sort_window(scalars: &[[u64; 4]], c: usize, w: usize) -> (Vec<u32>, Vec<u32>) {
    let half = 1usize << (c - 1);
    let zero = if w + 1 < 254usize.div_ceil(c) { half as i32 } else { 0 };
    let (word, bit) = (w * c / 64, w * c % 64);
    let mask = (1u64 << c) - 1;
    let digit = |s: &[u64; 4]| -> i16 {
        let mut v = s[word] >> bit;
        if bit + c > 64 && word < 3 {
            v |= s[word + 1] << (64 - bit);
        }
        ((v & mask) as i32 - zero) as i16
    };
    let mut counts = vec![0u32; half];
    for s in scalars {
        let d = digit(s);
        if d != 0 {
            counts[d.unsigned_abs() as usize - 1] += 1;
        }
    }
    let last_used = counts.iter().rposition(|&k| k > 0).map_or(0, |i| i + 1);
    let trimmed = last_used.next_power_of_two().min(half);
    counts.truncate(trimmed);
    let mut at = Vec::with_capacity(trimmed);
    let mut total = 0u32;
    for &k in &counts {
        at.push(total);
        total += k;
    }
    let mut index = vec![0u32; total as usize];
    for (i, s) in scalars.iter().enumerate() {
        let d = digit(s);
        if d != 0 {
            let p = &mut at[d.unsigned_abs() as usize - 1];
            index[*p as usize] = i as u32 | if d < 0 { NEG } else { 0 };
            *p += 1;
        }
    }
    (index, counts)
}

fn window(bases: &[Pt], (index, counts): &(Vec<u32>, Vec<u32>)) -> G1Projective {
    if counts.is_empty() {
        return G1Projective::zero();
    }
    let mut buckets = vec![EMPTY; counts.len()];
    let mut tasks = Vec::new();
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
        .map(|(idx, cnt, out)| idx.is_empty() || with_scratch(|s| sum_buckets(bases, idx, cnt, out, s)).is_some())
        .reduce(|| true, |a, b| a && b);
    if ok {
        let full = counts.iter().map(|&k| k > 0).collect();
        let res = weigh(buckets, full);
        if let Some(sum) = res {
            return sum;
        }
    }
    window_projective(bases, index, counts)
}

/// Computes `sum(bases[i] * scalars[i])`, or returns `None` if `n` is outside the fast path or any base is zero.
pub(crate) fn msm(bases: &[G1Affine], scalars: &[BigInteger256]) -> Option<G1Projective> {
    let n = scalars.len();
    if n < 256 || n >= NEG as usize {
        return None;
    }
    let bases = cached_pts(&bases[..n])?;
    let c = window_bits(n);
    let recoded = recode(scalars, c);
    let count = 254usize.div_ceil(c);
    let sums: Vec<G1Projective> = (0..count)
        .into_par_iter()
        .map(|w| {
            let sorted = sort_window(&recoded, c, w);
            window(&bases, &sorted)
        })
        .collect();
    let mut total = G1Projective::zero();
    for s in sums.iter().rev() {
        for _ in 0..c {
            total.double_in_place();
        }
        total += *s;
    }
    Some(total)
}
