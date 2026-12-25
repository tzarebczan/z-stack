//! Number-theoretic transforms over the scalar field.
//!
//! The first layer of a transform of size n pairs element k with k + n/2, and what follows are two independent
//! transforms of size n/2 with the same twiddles. So element k goes to one lane of vector k and k + n/2 to the other,
//! and every later layer works on whole vectors.

use crate::kernel::FrKernel;
use rayon::prelude::*;
use snarkvm_curves::bls12_377::Fr;
use snarkvm_fields::{Field, Fp256};
use snarkvm_utilities::BigInteger256;
use std::sync::{Arc, Mutex, RwLock};

/// Reuses a scratch vector across NTT calls to avoid repeated 10–20 MB allocations and page faults.
struct WorkBuf<V: Send + 'static> {
    buf: Vec<V>,
    pool: &'static Mutex<Option<Vec<V>>>,
}
impl<V: Send + 'static> WorkBuf<V> {
    fn take(pool: &'static Mutex<Option<Vec<V>>>, cap: usize) -> Self {
        let mut buf = pool.lock().unwrap().take().unwrap_or_default();
        buf.clear();
        if buf.capacity() < cap {
            buf.reserve(cap - buf.len());
        }
        Self { buf, pool }
    }
}
impl<V: Send + 'static> Drop for WorkBuf<V> {
    fn drop(&mut self) {
        let mut guard = self.pool.lock().unwrap();
        let buf = core::mem::take(&mut self.buf);
        if guard.as_ref().is_none_or(|old| buf.capacity() > old.capacity()) {
            *guard = Some(buf);
        }
    }
}

/// Blocks of this many vectors (80 bytes each) fit the second-level cache.
const BLOCK: usize = 1 << 11;
/// Butterflies per parallel piece of a layer.
const PIECE: usize = 1 << 9;

fn raw(v: &Fr) -> &[u64; 4] {
    &v.0.0
}

/// A field element from its Montgomery limbs.
pub(crate) fn fr(v: [u64; 4]) -> Fr {
    Fp256(BigInteger256(v), core::marker::PhantomData)
}

/// The powers of a primitive root of unity, below half its order, as twiddles.
type Layer<K> = Arc<Vec<<K as FrKernel>::Twiddle>>;

/// `Tables[k]` belongs to the root of order `2^k`. Transforms of every size share them.
pub type Tables<K> = RwLock<Vec<Option<(Fr, Layer<K>)>>>;

/// Returns the layers of a transform of size `2^log` over `root`, indexed by the logarithm of their order.
fn layers<K: FrKernel>(log: usize, root: Fr) -> Vec<Layer<K>> {
    let mut roots = vec![root; log + 1];
    for k in (0..log).rev() {
        roots[k] = roots[k + 1].square();
    }
    let known: Vec<Option<Layer<K>>> = {
        let tables = K::tables().read().unwrap();
        let of =
            |k: usize| tables.get(k)?.as_ref().filter(|(root, _)| *root == roots[k]).map(|(_, layer)| layer.clone());
        (0..=log).map(of).collect()
    };
    if known.iter().all(Option::is_some) {
        return known.into_iter().flatten().collect();
    }
    // Made without holding the lock: a worker that blocks on it could be the one its holder waits for.
    let layers: Vec<_> = known
        .into_iter()
        .enumerate()
        .map(|(k, layer)| layer.unwrap_or_else(|| Arc::new(powers::<K>(roots[k], (1 << k) / 2))))
        .collect();
    let mut tables = K::tables().write().unwrap();
    if tables.len() <= log {
        tables.resize_with(log + 1, || None);
    }
    for (slot, made) in tables.iter_mut().zip(roots.into_iter().zip(&layers)) {
        *slot = Some((made.0, made.1.clone()));
    }
    layers
}

fn powers<K: FrKernel>(root: Fr, count: usize) -> Vec<K::Twiddle> {
    const CHUNK: usize = 1 << 10;
    // snarkVM's elements carry a factor 2^256; a twiddle carries the kernel's radix instead.
    let factor = fr(K::RADIX);
    (0..count.max(1).div_ceil(CHUNK))
        .into_par_iter()
        .flat_map_iter(|chunk| {
            let mut power = root.pow([(chunk * CHUNK) as u64]) * factor;
            (0..CHUNK.min(count.max(1) - chunk * CHUNK)).map(move |_| {
                let twiddle = K::twiddle(raw(&power));
                power *= root;
                twiddle
            })
        })
        .collect()
}

/// Replaces `x` by its values at the powers of `root`, a primitive root of unity of order `x.len()`. With `inverse`,
/// goes back, given the inverse of the length; `root` is the same.
pub fn transform<K: FrKernel>(x: &mut [Fr], root: Fr, inverse: Option<Fr>) {
    transform_coset::<K>(x, root, None, inverse.map(|scale| (scale, None)));
}

/// Fused coset transform:
/// - If `coset_in` is `Some(g)`, scales `x[k]` by `g^k` before the forward transform.
/// - If `inverse` is `Some((scale, coset_out))`, runs the inverse transform and multiplies output `k` by
///   `scale` (and by `g_inv^k` if `coset_out` is `Some(g_inv)`), all in the final pack pass.
pub fn transform_coset<K: FrKernel>(
    x: &mut [Fr],
    root: Fr,
    coset_in: Option<Fr>,
    inverse: Option<(Fr, Option<Fr>)>,
) {
    let n = x.len();
    assert!(n.is_power_of_two() && n >= 8);
    let log = n.trailing_zeros() as usize;
    let layers = layers::<K>(log, root);
    let half = n / 2;

    let (low, high) = x.split_at(half);
    let mut work_guard = WorkBuf::take(K::work_pool(), half);
    let work = &mut work_guard.buf;
    let top = &layers[log];
    if let Some(g) = coset_in {
        let radix = fr(K::RADIX);
        let sq = K::twiddle(raw(&(g.square() * radix)));
        let step = K::pair(&sq, &sq);
        let g_half = g.pow([half as u64]);
        let hm = K::twiddle(raw(&(g_half * radix)));
        let half_mul = K::pair(&hm, &hm);
        work.spare_capacity_mut()[..half]
            .par_chunks_mut(PIECE)
            .zip_eq(low.par_chunks(PIECE))
            .zip_eq(high.par_chunks(PIECE))
            .zip_eq(top.par_chunks(PIECE))
            .enumerate()
            .for_each(|(chunk, (((out, low), high), twiddles))| {
                let first = g.pow([(chunk * PIECE) as u64]) * radix;
                let mut p_lo = K::pair(&K::twiddle(raw(&first)), &K::twiddle(raw(&(first * g))));
                let mut p_hi = K::mul(&p_lo, &half_mul);
                for k in (0..out.len()).step_by(2) {
                    let a = K::mul(&K::unpack(raw(&low[k]), raw(&low[k + 1])), &p_lo);
                    let b = K::mul(&K::unpack(raw(&high[k]), raw(&high[k + 1])), &p_hi);
                    p_lo = K::mul(&p_lo, &step);
                    p_hi = K::mul(&p_hi, &step);
                    let sum = K::norm(&K::add(&a, &b));
                    let difference = K::mul(&K::sub(&a, &b), &K::pair(&twiddles[k], &twiddles[k + 1]));
                    let (first, second) = K::transpose(&sum, &difference);
                    out[k].write(first);
                    out[k + 1].write(second);
                }
            });
    } else {
        work.spare_capacity_mut()[..half]
            .par_chunks_mut(PIECE)
            .zip_eq(low.par_chunks(PIECE))
            .zip_eq(high.par_chunks(PIECE))
            .zip_eq(top.par_chunks(PIECE))
            .for_each(|(((out, low), high), twiddles)| {
                for k in (0..out.len()).step_by(2) {
                    let a = K::unpack(raw(&low[k]), raw(&low[k + 1]));
                    let b = K::unpack(raw(&high[k]), raw(&high[k + 1]));
                    let sum = K::norm(&K::add(&a, &b));
                    let difference = K::mul(&K::sub(&a, &b), &K::pair(&twiddles[k], &twiddles[k + 1]));
                    let (first, second) = K::transpose(&sum, &difference);
                    out[k].write(first);
                    out[k + 1].write(second);
                }
            });
    }
    // SAFETY: the chunks above cover all of the first `half` elements, and `PIECE` and `half` are even.
    unsafe { work.set_len(half) };

    layer::<K>(work, &layers);

    let reversed = |k: usize| (k as u32).reverse_bits() >> (33 - log as u32);
    let chunk_pairs = PIECE.min(half);
    match inverse {
        None => {
            x.par_chunks_mut(2 * chunk_pairs).enumerate().for_each(|(chunk, out)| {
                for (k, pair) in out.chunks_exact_mut(2).enumerate() {
                    let k = chunk * chunk_pairs + k;
                    let [a, b] = pair else { unreachable!() };
                    K::pack(&work[reversed(k) as usize], &mut a.0.0, &mut b.0.0);
                }
            });
        }
        Some((size_inverse, None)) => {
            let factor = K::twiddle(raw(&(size_inverse * fr(K::RADIX))));
            let scale = K::pair(&factor, &factor);
            x.par_chunks_mut(2 * chunk_pairs).enumerate().for_each(|(chunk, out)| {
                for (k, pair) in out.chunks_exact_mut(2).enumerate() {
                    let k = chunk * chunk_pairs + k;
                    let [a, b] = pair else { unreachable!() };
                    let even = &work[reversed((half - k) % half) as usize];
                    let odd = &work[reversed(half - 1 - k) as usize];
                    K::pack(&K::mul(&K::blend(even, odd), &scale), &mut a.0.0, &mut b.0.0);
                }
            });
        }
        Some((size_inverse, Some(g_inv))) => {
            let radix = fr(K::RADIX);
            let sq = K::twiddle(raw(&(g_inv.square() * radix)));
            let step = K::pair(&sq, &sq);
            x.par_chunks_mut(2 * chunk_pairs).enumerate().for_each(|(chunk, out)| {
                let start = chunk * 2 * chunk_pairs;
                let first = g_inv.pow([start as u64]) * size_inverse * radix;
                let mut power = K::pair(&K::twiddle(raw(&first)), &K::twiddle(raw(&(first * g_inv))));
                for (k, pair) in out.chunks_exact_mut(2).enumerate() {
                    let k = chunk * chunk_pairs + k;
                    let [a, b] = pair else { unreachable!() };
                    let even = &work[reversed((half - k) % half) as usize];
                    let odd = &work[reversed(half - 1 - k) as usize];
                    K::pack(&K::mul(&K::blend(even, odd), &power), &mut a.0.0, &mut b.0.0);
                    power = K::mul(&power, &step);
                }
            });
        }
    }
}

/// All remaining layers of a block of vectors.
fn layer<K: FrKernel>(x: &mut [K::V], layers: &[Layer<K>]) {
    if x.len() <= BLOCK {
        return block::<K>(x, layers);
    }
    let quarter = x.len() / 4;
    let log = x.len().trailing_zeros() as usize;
    let (outer, inner) = (&layers[log], &layers[log - 1]);
    {
        let (a, rest) = x.split_at_mut(quarter);
        let (b, rest) = rest.split_at_mut(quarter);
        let (c, d) = rest.split_at_mut(quarter);
        a.par_chunks_mut(PIECE)
            .zip_eq(b.par_chunks_mut(PIECE))
            .zip_eq(c.par_chunks_mut(PIECE))
            .zip_eq(d.par_chunks_mut(PIECE))
            .enumerate()
            .for_each(|(i, (((a, b), c), d))| {
                let range = i * PIECE..i * PIECE + a.len();
                butterflies::<K>(a, b, c, d, &outer[range.clone()], &outer[quarter..][range.clone()], &inner[range]);
            });
    }
    x.par_chunks_mut(quarter).for_each(|x| layer::<K>(x, layers));
}

fn block<K: FrKernel>(x: &mut [K::V], layers: &[Layer<K>]) {
    let mut size = x.len();
    while size >= 4 {
        let quarter = size / 4;
        let log = size.trailing_zeros() as usize;
        let (outer, inner) = (&layers[log], &layers[log - 1]);
        for x in x.chunks_exact_mut(size) {
            let (a, rest) = x.split_at_mut(quarter);
            let (b, rest) = rest.split_at_mut(quarter);
            let (c, d) = rest.split_at_mut(quarter);
            butterflies::<K>(a, b, c, d, &outer[..quarter], &outer[quarter..], &inner[..quarter]);
        }
        size = quarter;
    }
    if size == 2 {
        for x in x.chunks_exact_mut(2) {
            let (a, b) = (x[0], x[1]);
            x[0] = K::norm(&K::add(&a, &b));
            x[1] = K::norm(&K::sub(&a, &b));
        }
    }
}

/// Two layers at once. The first pairs `a` with `c` and `b` with `d`, the second the neighbours.
#[inline(always)]
fn butterflies<K: FrKernel>(
    a: &mut [K::V],
    b: &mut [K::V],
    c: &mut [K::V],
    d: &mut [K::V],
    outer_ac: &[K::Twiddle],
    outer_bd: &[K::Twiddle],
    inner: &[K::Twiddle],
) {
    let n = a.len();
    assert!(b.len() == n && c.len() == n && d.len() == n);
    assert!(outer_ac.len() >= n && outer_bd.len() >= n && inner.len() >= n);
    for j in 0..n {
        let (va, vb, vc, vd) = (a[j], b[j], c[j], d[j]);
        let (s0, s1) = (K::add(&va, &vc), K::add(&vb, &vd));
        let d0 = K::mul(&K::sub(&va, &vc), &K::splat(&outer_ac[j]));
        let d1 = K::mul(&K::sub(&vb, &vd), &K::splat(&outer_bd[j]));
        let w = K::splat(&inner[j]);
        a[j] = K::norm(&K::add(&s0, &s1));
        b[j] = K::mul(&K::sub(&s0, &s1), &w);
        c[j] = K::norm(&K::add(&d0, &d1));
        d[j] = K::mul(&K::sub(&d0, &d1), &w);
    }
}

/// Computes `out[k] = IFFT(CosetFFT(a) * CosetFFT(b))[k] * scale * coset_inv^k` directly into `a` without any
/// bit-reversal permutation or intermediate pack/unpack passes.
/// `a` and `b` must have equal power-of-two length `n >= 8`.
pub fn coset_product_ifft<K: FrKernel>(
    a: &mut [Fr],
    b: &[Fr],
    root: Fr,
    coset: Fr,
    coset_inv: Fr,
    scale: Fr,
) {
    let n = a.len();
    assert!(n == b.len() && n.is_power_of_two() && n >= 8);
    let log = n.trailing_zeros() as usize;
    let layers = layers::<K>(log, root);
    let half = n / 2;
    let top = &layers[log];

    let radix = fr(K::RADIX);
    let sq = K::twiddle(raw(&(coset.square() * radix)));
    let step = K::pair(&sq, &sq);
    let g_half = coset.pow([half as u64]);
    let hm = K::twiddle(raw(&(g_half * radix)));
    let half_mul = K::pair(&hm, &hm);

    let dif_coset = |src: &[Fr], work: &mut Vec<K::V>| {
        let (low, high) = src.split_at(half);
        work.clear();
        if work.capacity() < half {
            work.reserve(half);
        }
        work.spare_capacity_mut()[..half]
            .par_chunks_mut(PIECE)
            .zip_eq(low.par_chunks(PIECE))
            .zip_eq(high.par_chunks(PIECE))
            .zip_eq(top.par_chunks(PIECE))
            .enumerate()
            .for_each(|(chunk, (((out, low), high), twiddles))| {
                let first = coset.pow([(chunk * PIECE) as u64]) * radix;
                let mut p_lo = K::pair(&K::twiddle(raw(&first)), &K::twiddle(raw(&(first * coset))));
                let mut p_hi = K::mul(&p_lo, &half_mul);
                for k in (0..out.len()).step_by(2) {
                    let va = K::mul(&K::unpack(raw(&low[k]), raw(&low[k + 1])), &p_lo);
                    let vb = K::mul(&K::unpack(raw(&high[k]), raw(&high[k + 1])), &p_hi);
                    p_lo = K::mul(&p_lo, &step);
                    p_hi = K::mul(&p_hi, &step);
                    let sum = K::norm(&K::add(&va, &vb));
                    let difference = K::mul(&K::sub(&va, &vb), &K::pair(&twiddles[k], &twiddles[k + 1]));
                    let (first, second) = K::transpose(&sum, &difference);
                    out[k].write(first);
                    out[k + 1].write(second);
                }
            });
        // SAFETY: the chunks above initialized all `half` elements.
        unsafe { work.set_len(half) };
        layer::<K>(work, &layers);
    };

    let mut work_a = WorkBuf::take(K::work_pool(), half);
    let mut work_b = Vec::with_capacity(half);
    dif_coset(a, &mut work_a.buf);
    dif_coset(b, &mut work_b);

    // Pointwise multiply in bit-reversed kernel form!
    work_a.buf.par_chunks_mut(PIECE).zip_eq(work_b.par_chunks(PIECE)).for_each(|(ac, bc)| {
        for (va, vb) in ac.iter_mut().zip(bc) {
            *va = K::mul(va, vb);
        }
    });
    drop(work_b);

    // Exact inverse DIT butterflies (bottom-up) using negated reversed forward twiddles (0 bytes extra tables).
    dit_layer::<K>(&mut work_a.buf, &layers);

    // Final sequential pass undoing the top DIF layer + coset_inv scaling + `scale * radix` (cancelling K::mul's factor).
    let (out_lo, out_hi) = a.split_at_mut(half);
    let sq_inv = K::twiddle(raw(&(coset_inv.square() * radix)));
    let step_inv = K::pair(&sq_inv, &sq_inv);
    let g_inv_half = coset_inv.pow([half as u64]);
    let hm_inv = K::twiddle(raw(&(g_inv_half * radix)));
    let half_mul_inv = K::pair(&hm_inv, &hm_inv);
    // Multiplying work_a * work_b introduced 2^256 / R_k; multiplying `scale` by `fr(K::RADIX)` (= R_k / 2^256) cancels it.
    let total_scale = scale * radix;
    let one_tw = K::twiddle(raw(&radix));

    work_a
        .buf
        .par_chunks(PIECE)
        .zip_eq(out_lo.par_chunks_mut(PIECE))
        .zip_eq(out_hi.par_chunks_mut(PIECE))
        .enumerate()
        .for_each(|(chunk, ((w, lo), hi))| {
            let start = chunk * PIECE;
            let first = coset_inv.pow([start as u64]) * total_scale * radix;
            let mut p_lo = K::pair(&K::twiddle(raw(&first)), &K::twiddle(raw(&(first * coset_inv))));
            let mut p_hi = K::mul(&p_lo, &half_mul_inv);
            for k in (0..w.len()).step_by(2) {
                let idx = start + k;
                let (sum, diff) = K::transpose(&w[k], &w[k + 1]);
                let (v_lo, v_hi) = if idx == 0 {
                    // k = 0 has inv_top[0] = +1, k = 1 has inv_top[1] = -top[half - 1].
                    let d = K::mul(&diff, &K::pair(&one_tw, &top[half - 1]));
                    // Lane 0: (sum + d, sum - d); Lane 1: (sum - d, sum + d).
                    let add = K::add(&sum, &d);
                    let sub = K::sub(&sum, &d);
                    (K::blend(&add, &sub), K::blend(&sub, &add))
                } else {
                    // Both lanes have inv_top[idx] = -top[half - idx] and inv_top[idx + 1] = -top[half - idx - 1].
                    let d = K::mul(&diff, &K::pair(&top[half - idx], &top[half - idx - 1]));
                    (K::sub(&sum, &d), K::add(&sum, &d))
                };
                let [lo0, lo1] = &mut lo[k..k + 2] else { unreachable!() };
                let [hi0, hi1] = &mut hi[k..k + 2] else { unreachable!() };
                K::pack(&K::mul(&v_lo, &p_lo), &mut lo0.0.0, &mut lo1.0.0);
                K::pack(&K::mul(&v_hi, &p_hi), &mut hi0.0.0, &mut hi1.0.0);
                p_lo = K::mul(&p_lo, &step_inv);
                p_hi = K::mul(&p_hi, &step_inv);
            }
        });
}

/// Bottom-up DIT inverse of `layer`, using negated reversed forward twiddles.
fn dit_layer<K: FrKernel>(x: &mut [K::V], layers: &[Layer<K>]) {
    if x.len() <= BLOCK {
        return dit_block::<K>(x, layers);
    }
    let quarter = x.len() / 4;
    x.par_chunks_mut(quarter).for_each(|x| dit_layer::<K>(x, layers));
    let log = x.len().trailing_zeros() as usize;
    let (outer, inner) = (&layers[log], &layers[log - 1]);
    let (a, rest) = x.split_at_mut(quarter);
    let (b, rest) = rest.split_at_mut(quarter);
    let (c, d) = rest.split_at_mut(quarter);
    a.par_chunks_mut(PIECE)
        .zip_eq(b.par_chunks_mut(PIECE))
        .zip_eq(c.par_chunks_mut(PIECE))
        .zip_eq(d.par_chunks_mut(PIECE))
        .enumerate()
        .for_each(|(i, (((a, b), c), d))| {
            let start = i * PIECE;
            dit_butterflies::<K>(a, b, c, d, start, quarter, outer, inner);
        });
}

fn dit_block<K: FrKernel>(x: &mut [K::V], layers: &[Layer<K>]) {
    let total = x.len();
    // Match `block`'s exact stopping parity: if total's log is odd, `block` ended with a size-2 layer.
    let mut size = if total.trailing_zeros() % 2 == 1 {
        for x in x.chunks_exact_mut(2) {
            let (a, b) = (x[0], x[1]);
            x[0] = K::norm(&K::add(&a, &b));
            x[1] = K::norm(&K::sub(&a, &b));
        }
        8
    } else {
        4
    };
    while size <= total {
        let quarter = size / 4;
        let log = size.trailing_zeros() as usize;
        let (outer, inner) = (&layers[log], &layers[log - 1]);
        for chunk in x.chunks_exact_mut(size) {
            let (a, rest) = chunk.split_at_mut(quarter);
            let (b, rest) = rest.split_at_mut(quarter);
            let (c, d) = rest.split_at_mut(quarter);
            dit_butterflies::<K>(a, b, c, d, 0, quarter, outer, inner);
        }
        size *= 4;
    }
}

/// Exact inverse of `butterflies`, using forward twiddles `outer` (len `2 * quarter`) and `inner` (len `quarter`).
/// Since `w^{-j} = -w^{m - j}` for `j > 0`, multiplying by the positive forward twiddle just swaps `+` and `-`.
#[inline(always)]
fn dit_butterflies<K: FrKernel>(
    a: &mut [K::V],
    b: &mut [K::V],
    c: &mut [K::V],
    d: &mut [K::V],
    start: usize,
    quarter: usize,
    outer: &[K::Twiddle],
    inner: &[K::Twiddle],
) {
    let n = a.len();
    let m = 2 * quarter;
    let mut j = 0;
    if start == 0 && n > 0 {
        // j = 0: inv_inner[0] = +1, inv_outer_ac[0] = +1, inv_outer_bd[0] = -outer[quarter].
        let (va, vb, vc, vd) = (a[0], b[0], c[0], d[0]);
        let (u0, u1) = (K::add(&va, &vb), K::sub(&va, &vb));
        let (u2, u3) = (K::add(&vc, &vd), K::sub(&vc, &vd));
        let w1 = K::mul(&u3, &K::splat(&outer[quarter]));
        a[0] = K::norm(&K::add(&u0, &u2));
        c[0] = K::norm(&K::sub(&u0, &u2));
        // w1 has negated sign (inv_outer_bd[0] = -outer[quarter]), so swap + and -.
        b[0] = K::norm(&K::sub(&u1, &w1));
        d[0] = K::norm(&K::add(&u1, &w1));
        j = 1;
    }
    while j < n {
        let idx = start + j;
        let (va, vb, vc, vd) = (a[j], b[j], c[j], d[j]);
        // inv_inner[idx] = -inner[quarter - idx]: swap + and -.
        let wi = K::splat(&inner[quarter - idx]);
        let vb_w = K::mul(&vb, &wi);
        let vd_w = K::mul(&vd, &wi);
        let (u0, u1) = (K::sub(&va, &vb_w), K::add(&va, &vb_w));
        let (u2, u3) = (K::sub(&vc, &vd_w), K::add(&vc, &vd_w));
        // inv_outer_ac[idx] = -outer[m - idx], inv_outer_bd[idx] = -outer[quarter - idx]: swap + and -.
        let w0 = K::mul(&u2, &K::splat(&outer[m - idx]));
        let w1 = K::mul(&u3, &K::splat(&outer[quarter - idx]));
        a[j] = K::norm(&K::sub(&u0, &w0));
        c[j] = K::norm(&K::add(&u0, &w0));
        b[j] = K::norm(&K::sub(&u1, &w1));
        d[j] = K::norm(&K::add(&u1, &w1));
        j += 1;
    }
}

/// Multiplies element `i` by `factor * base^i`.
pub fn scale_by_powers<K: FrKernel>(x: &mut [Fr], base: Fr, factor: Fr) {
    const CHUNK: usize = 1 << 10;
    let radix = fr(K::RADIX);
    let square = K::twiddle(raw(&(base.square() * radix)));
    let step = K::pair(&square, &square);
    x.par_chunks_mut(CHUNK).enumerate().for_each(|(chunk, x)| {
        let first = base.pow([(chunk * CHUNK) as u64]) * factor * radix;
        let mut power = K::pair(&K::twiddle(raw(&first)), &K::twiddle(raw(&(first * base))));
        let mut pairs = x.chunks_exact_mut(2);
        for pair in &mut pairs {
            let [a, b] = pair else { unreachable!() };
            K::pack(&K::mul(&K::unpack(raw(a), raw(b)), &power), &mut a.0.0, &mut b.0.0);
            power = K::mul(&power, &step);
        }
        if let [last] = pairs.into_remainder() {
            K::pack(&K::mul(&K::unpack(raw(last), raw(last)), &power), &mut last.0.0, &mut [0; 4]);
        }
    });
}
