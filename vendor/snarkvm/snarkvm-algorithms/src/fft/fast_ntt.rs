#![allow(unsafe_code)]
//! [z-stack] Cache-blocked radix-4 NTT and zero-bit-reversal fused coset polynomial multiplication for native CPUs.
//!
//! Replaces snarkVM's 18-pass radix-2 memory-bound FFTs and separate `distribute_powers`/`size_inv` passes with
//! L1/L2 cache-blocked radix-4 butterflies (`BLOCK = 2048` elements = 64 KiB) and fused coset/inverse scaling.

use core::any::TypeId;
use rayon::prelude::*;
use snarkvm_curves::bls12_377::Fr;
use snarkvm_fields::{FftField, Field, One};
use std::sync::{Arc, RwLock};


/// Minimum domain size to use cache-blocked radix-4 NTT.
pub(crate) const MIN_FAST_NTT: usize = 1 << 10;
/// Sub-transform size fitting comfortably in L1/L2 cache (2048 * 32 B = 64 KiB).
const BLOCK: usize = 1 << 11;
/// Parallel chunk size for top-level butterflies.
const PIECE: usize = 1 << 10;

// [z-stack] As on wasm, share the lower-order roots between domains. Never hold the
// lock over a Rayon join: a stolen task may itself need a table on the same worker.
type Layer = Arc<Vec<Fr>>;
static TABLES: RwLock<Vec<Option<(Fr, Layer)>>> = RwLock::new(Vec::new());

fn layers(log: usize, root: Fr) -> Vec<Layer> {
    let mut roots = vec![root; log + 1];
    for k in (0..log).rev() {
        roots[k] = roots[k + 1].square();
    }
    let known: Vec<_> = {
        let tables = TABLES.read().unwrap();
        roots.iter().enumerate().map(|(k, r)| {
            tables.get(k)?.as_ref().filter(|(key, _)| key == r).map(|(_, layer)| Arc::clone(layer))
        }).collect()
    };
    if known.iter().all(Option::is_some) {
        return known.into_iter().flatten().collect();
    }
    let mut out = Vec::with_capacity(log + 1);
    for (k, (layer, &r)) in known.into_iter().zip(&roots).enumerate() {
        if let Some(layer) = layer {
            out.push(layer);
            continue;
        }
        let mut tw = vec![Fr::one(); (1usize << k) / 2];
        tw.par_chunks_mut(PIECE).enumerate().for_each(|(chunk, dst)| {
            let mut cur = r.pow([(chunk * PIECE) as u64]);
            for slot in dst {
                *slot = cur;
                cur *= r;
            }
        });
        out.push(Arc::new(tw));
    }
    let mut tables = TABLES.write().unwrap();
    if tables.len() <= log {
        tables.resize_with(log + 1, || None);
    }
    for (slot, (r, layer)) in tables.iter_mut().zip(roots.into_iter().zip(&mut out)) {
        if let Some((_, existing)) = slot.as_ref().filter(|(key, _)| *key == r) {
            *layer = Arc::clone(existing);
        } else {
            *slot = Some((r, Arc::clone(layer)));
        }
    }
    out
}

/// Top-down radix-4 DIF butterflies (input natural order -> output bit-reversed order).
fn dif_layer(x: &mut [Fr], layers: &[Layer]) {
    if x.len() <= BLOCK {
        return dif_block(x, layers);
    }
    let log = x.len().trailing_zeros() as usize;
    let quarter = x.len() / 4;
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
            dif_butterflies(
                a,
                b,
                c,
                d,
                &outer[start..start + a.len()],
                &outer[quarter + start..quarter + start + a.len()],
                &inner[start..start + a.len()],
            );
        });
    x.par_chunks_mut(quarter).for_each(|chunk| dif_layer(chunk, layers));
}

/// Fused coset-scaling (`x[k] *= coset^k`) + first radix-4 DIF layer in a SINGLE DRAM pass!
fn dif_coset_in_place(x: &mut [Fr], coset: Fr, layers: &[Layer]) {
    let n = x.len();
    if n <= BLOCK {
        let mut p = Fr::one();
        for slot in x.iter_mut() {
            *slot *= p;
            p *= coset;
        }
        return dif_block(x, layers);
    }
    let log = n.trailing_zeros() as usize;
    let quarter = n / 4;
    let (outer, inner) = (&layers[log], &layers[log - 1]);
    let g_q = coset.pow([quarter as u64]);
    let g_2q = g_q.square();
    let g_3q = g_2q * g_q;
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
            let o0 = &outer[start..start + a.len()];
            let o1 = &outer[quarter + start..quarter + start + a.len()];
            let inn = &inner[start..start + a.len()];
            let mut p0 = coset.pow([start as u64]);
            let mut p1 = p0 * g_q;
            let mut p2 = p0 * g_2q;
            let mut p3 = p0 * g_3q;
            for j in 0..a.len() {
                let va = a[j] * p0;
                let vb = b[j] * p1;
                let vc = c[j] * p2;
                let vd = d[j] * p3;
                p0 *= coset;
                p1 *= coset;
                p2 *= coset;
                p3 *= coset;
                let u0 = va + vc;
                let u2 = (va - vc) * o0[j];
                let u1 = vb + vd;
                let u3 = (vb - vd) * o1[j];
                a[j] = u0 + u1;
                b[j] = (u0 - u1) * inn[j];
                c[j] = u2 + u3;
                d[j] = (u2 - u3) * inn[j];
            }
        });
    x.par_chunks_mut(quarter).for_each(|chunk| dif_layer(chunk, layers));
}

/// Fused copy + coset-scaling + first radix-4 DIF layer reading from `src` into `dst` (ZERO separate memcpy!).
fn dif_coset_from_slice(src: &[Fr], dst: &mut [Fr], coset: Fr, layers: &[Layer]) {
    let n = dst.len();
    debug_assert_eq!(src.len(), n);
    if n <= BLOCK {
        let mut p = Fr::one();
        for (d, s) in dst.iter_mut().zip(src.iter()) {
            *d = *s * p;
            p *= coset;
        }
        return dif_block(dst, layers);
    }
    let log = n.trailing_zeros() as usize;
    let quarter = n / 4;
    let (outer, inner) = (&layers[log], &layers[log - 1]);
    let g_q = coset.pow([quarter as u64]);
    let g_2q = g_q.square();
    let g_3q = g_2q * g_q;
    let (sa, srest) = src.split_at(quarter);
    let (sb, srest) = srest.split_at(quarter);
    let (sc, sd) = srest.split_at(quarter);
    let (da, drest) = dst.split_at_mut(quarter);
    let (db, drest) = drest.split_at_mut(quarter);
    let (dc, dd) = drest.split_at_mut(quarter);
    da.par_chunks_mut(PIECE)
        .zip_eq(db.par_chunks_mut(PIECE))
        .zip_eq(dc.par_chunks_mut(PIECE))
        .zip_eq(dd.par_chunks_mut(PIECE))
        .enumerate()
        .for_each(|(i, (((da, db), dc), dd))| {
            let start = i * PIECE;
            let len = da.len();
            let (sa, sb, sc, sd) = (
                &sa[start..start + len],
                &sb[start..start + len],
                &sc[start..start + len],
                &sd[start..start + len],
            );
            let o0 = &outer[start..start + len];
            let o1 = &outer[quarter + start..quarter + start + len];
            let inn = &inner[start..start + len];
            let mut p0 = coset.pow([start as u64]);
            let mut p1 = p0 * g_q;
            let mut p2 = p0 * g_2q;
            let mut p3 = p0 * g_3q;
            for j in 0..len {
                let va = sa[j] * p0;
                let vb = sb[j] * p1;
                let vc = sc[j] * p2;
                let vd = sd[j] * p3;
                p0 *= coset;
                p1 *= coset;
                p2 *= coset;
                p3 *= coset;
                let u0 = va + vc;
                let u2 = (va - vc) * o0[j];
                let u1 = vb + vd;
                let u3 = (vb - vd) * o1[j];
                da[j] = u0 + u1;
                db[j] = (u0 - u1) * inn[j];
                dc[j] = u2 + u3;
                dd[j] = (u2 - u3) * inn[j];
            }
        });
    dst.par_chunks_mut(quarter).for_each(|chunk| dif_layer(chunk, layers));
}

fn dif_block(x: &mut [Fr], layers: &[Layer]) {
    let mut size = x.len();
    while size >= 4 {
        let quarter = size / 4;
        let log = size.trailing_zeros() as usize;
        let (outer, inner) = (&layers[log], &layers[log - 1]);
        let (o0, o1) = outer.split_at(quarter);
        for chunk in x.chunks_exact_mut(size) {
            let (a, rest) = chunk.split_at_mut(quarter);
            let (b, rest) = rest.split_at_mut(quarter);
            let (c, d) = rest.split_at_mut(quarter);
            dif_butterflies(a, b, c, d, o0, o1, inner);
        }
        size /= 4;
    }
    if size == 2 {
        for pair in x.chunks_exact_mut(2) {
            let (a, b) = (pair[0], pair[1]);
            pair[0] = a + b;
            pair[1] = a - b;
        }
    }
}

#[inline(always)]
fn dif_butterflies(a: &mut [Fr], b: &mut [Fr], c: &mut [Fr], d: &mut [Fr], o0: &[Fr], o1: &[Fr], inner: &[Fr]) {
    for j in 0..a.len() {
        let (va, vb, vc, vd) = (a[j], b[j], c[j], d[j]);
        let u0 = va + vc;
        let u2 = (va - vc) * o0[j];
        let u1 = vb + vd;
        let u3 = (vb - vd) * o1[j];
        a[j] = u0 + u1;
        b[j] = (u0 - u1) * inner[j];
        c[j] = u2 + u3;
        d[j] = (u2 - u3) * inner[j];
    }
}

/// Bottom-up radix-4 DIT inverse butterflies (bit-reversed -> natural order).
fn dit_layer(x: &mut [Fr], layers: &[Layer]) {
    if x.len() <= BLOCK {
        return dit_block(x, layers);
    }
    let quarter = x.len() / 4;
    x.par_chunks_mut(quarter).for_each(|chunk| dit_layer(chunk, layers));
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
            dit_butterflies(a, b, c, d, i * PIECE, quarter, outer, inner);
        });
}

/// Bottom-up radix-4 DIT inverse fused with final `scale` (and optional `coset_inv^k`) in the LAST layer!
fn dit_scaled(x: &mut [Fr], layers: &[Layer], scale: Fr, coset_inv: Option<Fr>) {
    let n = x.len();
    if n <= BLOCK {
        dit_block(x, layers);
        if let Some(g) = coset_inv {
            let mut p = scale;
            for slot in x.iter_mut() {
                *slot *= p;
                p *= g;
            }
        } else if !scale.is_one() {
            for slot in x.iter_mut() {
                *slot *= scale;
            }
        }
        return;
    }
    let quarter = n / 4;
    x.par_chunks_mut(quarter).for_each(|chunk| dit_layer(chunk, layers));
    let log = n.trailing_zeros() as usize;
    let (outer, inner) = (&layers[log], &layers[log - 1]);
    let (a, rest) = x.split_at_mut(quarter);
    let (b, rest) = rest.split_at_mut(quarter);
    let (c, d) = rest.split_at_mut(quarter);
    match coset_inv {
        Some(g) => {
            let g_q = g.pow([quarter as u64]);
            let g_2q = g_q.square();
            let g_3q = g_2q * g_q;
            a.par_chunks_mut(PIECE)
                .zip_eq(b.par_chunks_mut(PIECE))
                .zip_eq(c.par_chunks_mut(PIECE))
                .zip_eq(d.par_chunks_mut(PIECE))
                .enumerate()
                .for_each(|(i, (((a, b), c), d))| {
                    let start = i * PIECE;
                    dit_butterflies(a, b, c, d, start, quarter, outer, inner);
                    let mut p0 = g.pow([start as u64]) * scale;
                    let mut p1 = p0 * g_q;
                    let mut p2 = p0 * g_2q;
                    let mut p3 = p0 * g_3q;
                    for j in 0..a.len() {
                        a[j] *= p0;
                        b[j] *= p1;
                        c[j] *= p2;
                        d[j] *= p3;
                        p0 *= g;
                        p1 *= g;
                        p2 *= g;
                        p3 *= g;
                    }
                });
        }
        None => {
            let do_scale = !scale.is_one();
            a.par_chunks_mut(PIECE)
                .zip_eq(b.par_chunks_mut(PIECE))
                .zip_eq(c.par_chunks_mut(PIECE))
                .zip_eq(d.par_chunks_mut(PIECE))
                .enumerate()
                .for_each(|(i, (((a, b), c), d))| {
                    dit_butterflies(a, b, c, d, i * PIECE, quarter, outer, inner);
                    if do_scale {
                        for j in 0..a.len() {
                            a[j] *= scale;
                            b[j] *= scale;
                            c[j] *= scale;
                            d[j] *= scale;
                        }
                    }
                });
        }
    }
}

fn dit_block(x: &mut [Fr], layers: &[Layer]) {
    let total = x.len();
    let mut size = if total.trailing_zeros() % 2 == 1 {
        for pair in x.chunks_exact_mut(2) {
            let (a, b) = (pair[0], pair[1]);
            pair[0] = a + b;
            pair[1] = a - b;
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
            dit_butterflies(a, b, c, d, 0, quarter, outer, inner);
        }
        size *= 4;
    }
}

#[inline(always)]
fn dit_butterflies(
    a: &mut [Fr],
    b: &mut [Fr],
    c: &mut [Fr],
    d: &mut [Fr],
    start: usize,
    quarter: usize,
    outer: &[Fr],
    inner: &[Fr],
) {
    let n = a.len();
    let m = 2 * quarter;
    let mut j = 0;
    if start == 0 && n > 0 {
        let (va, vb, vc, vd) = (a[0], b[0], c[0], d[0]);
        let (u0, u1) = (va + vb, va - vb);
        let (u2, u3) = (vc + vd, vc - vd);
        let w1 = u3 * outer[quarter];
        a[0] = u0 + u2;
        c[0] = u0 - u2;
        b[0] = u1 - w1;
        d[0] = u1 + w1;
        j = 1;
    }
    while j < n {
        let idx = start + j;
        let (va, vb, vc, vd) = (a[j], b[j], c[j], d[j]);
        let wi = inner[quarter - idx];
        let vb_w = vb * wi;
        let vd_w = vd * wi;
        let (u0, u1) = (va - vb_w, va + vb_w);
        let (u2, u3) = (vc - vd_w, vc + vd_w);
        let w0 = u2 * outer[m - idx];
        let w1 = u3 * outer[quarter - idx];
        a[j] = u0 - w0;
        c[j] = u0 + w0;
        b[j] = u1 - w1;
        d[j] = u1 + w1;
        j += 1;
    }
}

#[inline]
pub(crate) fn is_fast_fr<T: 'static, F: FftField>(len: usize) -> bool {
    len >= MIN_FAST_NTT
        && len.is_power_of_two()
        && TypeId::of::<T>() == TypeId::of::<Fr>()
        && TypeId::of::<F>() == TypeId::of::<Fr>()
}

/// Fused zero-bit-reversal coset polynomial product + inverse coset transform:
/// `a[k] = IFFT(CosetFFT(a) * CosetFFT(b))[k] * scale * coset_inv^k`.
pub(crate) fn coset_product_ifft<F: FftField>(
    a: &mut [F],
    b: &[F],
    root: F,
    coset: F,
    coset_inv: F,
    scale: F,
) {
    assert!(TypeId::of::<F>() == TypeId::of::<Fr>());
    // SAFETY: `F` is `Fr`.
    let a = unsafe { core::slice::from_raw_parts_mut(a.as_mut_ptr().cast::<Fr>(), a.len()) };
    let b = unsafe { core::slice::from_raw_parts(b.as_ptr().cast::<Fr>(), b.len()) };
    let (root, coset, coset_inv, scale): (Fr, Fr, Fr, Fr) = unsafe {
        (
            core::mem::transmute_copy(&root),
            core::mem::transmute_copy(&coset),
            core::mem::transmute_copy(&coset_inv),
            core::mem::transmute_copy(&scale),
        )
    };
    let n = a.len();
    let log = n.trailing_zeros() as usize;
    let layers = layers(log, root);

    // Allocate uninitialized-equivalent buffer for `b` (no upfront copy of `b` — fused into `dif_coset_from_slice`!).
    let mut b_work = vec![Fr::one(); n];
    rayon::join(
        || dif_coset_in_place(a, coset, &layers),
        || dif_coset_from_slice(b, &mut b_work, coset, &layers),
    );

    // Pointwise multiply in bit-reversed form.
    a.par_chunks_mut(PIECE).zip_eq(b_work.par_chunks(PIECE)).for_each(|(ac, bc)| {
        for (va, vb) in ac.iter_mut().zip(bc) {
            *va *= *vb;
        }
    });
    drop(b_work);

    // DIT inverse back to natural order fused with `scale * coset_inv^k`!
    dit_scaled(a, &layers, scale, Some(coset_inv));
}

/// Parallel bit-reversal permutation in place.
fn bit_reverse(x: &mut [Fr]) {
    let n = x.len();
    let shift = usize::BITS - n.trailing_zeros();
    if n < 1 << 14 {
        for i in 0..n {
            let j = i.reverse_bits() >> shift;
            if i < j {
                x.swap(i, j);
            }
        }
        return;
    }
    let ptr = x.as_mut_ptr() as usize;
    (0..n / PIECE).into_par_iter().for_each(|chunk| {
        let p = ptr as *mut Fr;
        for i in chunk * PIECE..(chunk + 1) * PIECE {
            let j = i.reverse_bits() >> shift;
            if i < j {
                // SAFETY: `i < j` guarantees each pair `(i, j)` is swapped by at most one thread.
                unsafe { core::ptr::swap(p.add(i), p.add(j)) };
            }
        }
    });
}

/// Cache-blocked radix-4 forward FFT on `Fr` (`in_order = true` for `II`, `false` for `IO`).
pub(crate) fn fft_fr<T: 'static, F: FftField>(x: &mut [T], root: F, in_order: bool) {
    assert!(is_fast_fr::<T, F>(x.len()));
    // SAFETY: `T` and `F` are `Fr`.
    let x = unsafe { core::slice::from_raw_parts_mut(x.as_mut_ptr().cast::<Fr>(), x.len()) };
    let root: Fr = unsafe { core::mem::transmute_copy(&root) };
    let log = x.len().trailing_zeros() as usize;
    let layers = layers(log, root);
    dif_layer(x, &layers);
    if in_order {
        bit_reverse(x);
    }
}

/// Cache-blocked radix-4 inverse FFT on `Fr` fused with `scale` (`in_order = true` for `II`, `false` for `OI`).
pub(crate) fn ifft_fr<T: 'static, F: FftField>(x: &mut [T], root: F, scale: F, in_order: bool) {
    assert!(is_fast_fr::<T, F>(x.len()));
    // SAFETY: `T` and `F` are `Fr`.
    let x = unsafe { core::slice::from_raw_parts_mut(x.as_mut_ptr().cast::<Fr>(), x.len()) };
    let (root, scale): (Fr, Fr) = unsafe { (core::mem::transmute_copy(&root), core::mem::transmute_copy(&scale)) };
    let log = x.len().trailing_zeros() as usize;
    let layers = layers(log, root);
    if in_order {
        bit_reverse(x);
    }
    dit_scaled(x, &layers, scale, None);
}

pub(crate) fn fft_in_order<T: 'static, F: FftField>(x: &mut [T], root: F) {
    fft_fr(x, root, true);
}
