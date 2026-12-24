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
use std::sync::{Arc, RwLock};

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
    let n = x.len();
    assert!(n.is_power_of_two() && n >= 8);
    let log = n.trailing_zeros() as usize;
    let layers = layers::<K>(log, root);
    let half = n / 2;

    let (low, high) = x.split_at(half);
    let mut work: Vec<K::V> = Vec::with_capacity(half);
    let top = &layers[log];
    work.spare_capacity_mut()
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
    // SAFETY: the chunks above cover all of the first `half` elements, and `PIECE` and `half` are even.
    unsafe { work.set_len(half) };

    layer::<K>(&mut work, &layers);

    let scale = inverse.map(|size_inverse| {
        let factor = K::twiddle(raw(&(size_inverse * fr(K::RADIX))));
        K::pair(&factor, &factor)
    });
    let reversed = |k: usize| (k as u32).reverse_bits() >> (33 - log as u32);
    x.par_chunks_mut(2 * PIECE.min(half)).enumerate().for_each(|(chunk, out)| {
        for (k, pair) in out.chunks_exact_mut(2).enumerate() {
            let k = chunk * PIECE.min(half) + k;
            let [a, b] = pair else { unreachable!() };
            match &scale {
                None => K::pack(&work[reversed(k) as usize], &mut a.0.0, &mut b.0.0),
                // The inverse transform is the forward one with its outputs in the opposite order: output n - i of
                // the latter goes to i. The lanes hold outputs 2j and 2j + 1.
                Some(scale) => {
                    let even = &work[reversed((half - k) % half) as usize];
                    let odd = &work[reversed(half - 1 - k) as usize];
                    K::pack(&K::mul(&K::blend(even, odd), scale), &mut a.0.0, &mut b.0.0);
                }
            }
        }
    });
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
