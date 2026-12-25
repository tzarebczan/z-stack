//! Vectorized scalar-field (`Fr`) bulk operations for AHP rounds and polynomial arithmetic.
use crate::{
    kernel::FrKernel,
    ntt::fr,
};
use rayon::prelude::*;
use snarkvm_curves::bls12_377::Fr;
use snarkvm_fields::{Field, One, Zero};

const CHUNK: usize = 1 << 10;
const INV_CHUNK: usize = 4096;

#[inline(always)]
fn raw(v: &Fr) -> &[u64; 4] {
    &v.0.0
}

#[inline(always)]
fn raw_mut(v: &mut Fr) -> &mut [u64; 4] {
    &mut v.0.0
}

/// Multiplies `a[i]` by `b[i] * c` (where `c = 2^256 / R_k`) and returns `1 / c` (`fr(K::RADIX)`).
/// Callers followed by an IFFT can fold `1 / c` into the IFFT scale at zero extra cost.
pub fn mul_assign_unscaled<K: FrKernel>(a: &mut [Fr], b: &[Fr]) -> Fr {
    assert_eq!(a.len(), b.len());
    let inv_c = fr(K::RADIX);
    a.par_chunks_mut(CHUNK).zip_eq(b.par_chunks(CHUNK)).for_each(|(ac, bc)| {
        let mut ap = ac.chunks_exact_mut(2);
        let mut bp = bc.chunks_exact(2);
        for (ap, bp) in (&mut ap).zip(&mut bp) {
            let [a0, a1] = ap else { unreachable!() };
            let [b0, b1] = bp else { unreachable!() };
            let va = K::unpack(raw(a0), raw(a1));
            let vb = K::unpack(raw(b0), raw(b1));
            K::pack(&K::mul(&va, &vb), raw_mut(a0), raw_mut(a1));
        }
        if let ([al], [bl]) = (ap.into_remainder(), bp.remainder()) {
            let va = K::unpack(raw(al), raw(al));
            let vb = K::unpack(raw(bl), raw(bl));
            K::pack(&K::mul(&va, &vb), raw_mut(al), &mut [0; 4]);
        }
    });
    inv_c
}

/// Computes `out[i] = (alpha - row[i]) * (beta - col[i]) * c` and returns `(out, 1 / c)`.
pub fn cross_products_unscaled<K: FrKernel>(alpha: Fr, beta: Fr, row: &[Fr], col: &[Fr]) -> (Vec<Fr>, Fr) {
    assert_eq!(row.len(), col.len());
    let n = row.len();
    let inv_c = fr(K::RADIX);
    let mut out = vec![Fr::zero(); n];
    let va = K::unpack(raw(&alpha), raw(&alpha));
    let vb = K::unpack(raw(&beta), raw(&beta));
    out.par_chunks_mut(CHUNK)
        .zip_eq(row.par_chunks(CHUNK))
        .zip_eq(col.par_chunks(CHUNK))
        .for_each(|((oc, rc), cc)| {
            let mut op = oc.chunks_exact_mut(2);
            let mut rp = rc.chunks_exact(2);
            let mut cp = cc.chunks_exact(2);
            for ((op, rp), cp) in (&mut op).zip(&mut rp).zip(&mut cp) {
                let [o0, o1] = op else { unreachable!() };
                let [r0, r1] = rp else { unreachable!() };
                let [c0, c1] = cp else { unreachable!() };
                let dr = K::sub(&va, &K::unpack(raw(r0), raw(r1)));
                // Second operand of K::mul must be reduced.
                let dc = K::norm(&K::sub(&vb, &K::unpack(raw(c0), raw(c1))));
                K::pack(&K::mul(&dr, &dc), raw_mut(o0), raw_mut(o1));
            }
            if let (([ol], [rl]), [cl]) = ((op.into_remainder(), rp.remainder()), cp.remainder()) {
                let dr = K::sub(&va, &K::unpack(raw(rl), raw(rl)));
                let dc = K::norm(&K::sub(&vb, &K::unpack(raw(cl), raw(cl))));
                K::pack(&K::mul(&dr, &dc), raw_mut(ol), &mut [0; 4]);
            }
        });
    (out, inv_c)
}

/// Computes `h[i] = c.get(i).unwrap_or(0) * scale - h[i]` in place.
pub fn sub_scaled<K: FrKernel>(h: &mut [Fr], c: &[Fr], scale: Fr) {
    let radix = fr(K::RADIX);
    let sc = K::twiddle(raw(&(scale * radix)));
    let vsc = K::pair(&sc, &sc);
    let zero = [0u64; 4];
    let common = h.len().min(c.len());
    let (h_head, h_tail) = h.split_at_mut(common);
    let c_head = &c[..common];

    h_head.par_chunks_mut(CHUNK).zip_eq(c_head.par_chunks(CHUNK)).for_each(|(hc, cc)| {
        let mut hp = hc.chunks_exact_mut(2);
        let mut cp = cc.chunks_exact(2);
        for (hp, cp) in (&mut hp).zip(&mut cp) {
            let [h0, h1] = hp else { unreachable!() };
            let [c0, c1] = cp else { unreachable!() };
            let scaled = K::mul(&K::unpack(raw(c0), raw(c1)), &vsc);
            let diff = K::norm(&K::sub(&scaled, &K::unpack(raw(h0), raw(h1))));
            K::pack(&diff, raw_mut(h0), raw_mut(h1));
        }
        if let ([hl], [cl]) = (hp.into_remainder(), cp.remainder()) {
            let scaled = K::mul(&K::unpack(raw(cl), raw(cl)), &vsc);
            let diff = K::norm(&K::sub(&scaled, &K::unpack(raw(hl), raw(hl))));
            K::pack(&diff, raw_mut(hl), &mut [0; 4]);
        }
    });

    if !h_tail.is_empty() {
        let vz = K::unpack(&zero, &zero);
        h_tail.par_chunks_mut(CHUNK).for_each(|hc| {
            let mut hp = hc.chunks_exact_mut(2);
            for hp in &mut hp {
                let [h0, h1] = hp else { unreachable!() };
                let neg = K::norm(&K::sub(&vz, &K::unpack(raw(h0), raw(h1))));
                K::pack(&neg, raw_mut(h0), raw_mut(h1));
            }
            if let [hl] = hp.into_remainder() {
                *hl = -*hl;
            }
        });
    }
}

/// Computes `out[i] = wa * a[i] + wb * b[i] + wc * c[i]`.
pub fn lincomb3<K: FrKernel>(a: &[Fr], b: &[Fr], c: &[Fr], wa: Fr, wb: Fr, wc: Fr) -> Vec<Fr> {
    assert!(a.len() == b.len() && a.len() == c.len());
    let radix = fr(K::RADIX);
    let va = K::splat(&K::twiddle(raw(&(wa * radix))));
    let vb = K::splat(&K::twiddle(raw(&(wb * radix))));
    let vc = K::splat(&K::twiddle(raw(&(wc * radix))));
    let mut out = vec![Fr::zero(); a.len()];
    out.par_chunks_mut(CHUNK)
        .zip_eq(a.par_chunks(CHUNK))
        .zip_eq(b.par_chunks(CHUNK))
        .zip_eq(c.par_chunks(CHUNK))
        .for_each(|(((oc, ac), bc), cc)| {
            let mut op = oc.chunks_exact_mut(2);
            let mut ap = ac.chunks_exact(2);
            let mut bp = bc.chunks_exact(2);
            let mut cp = cc.chunks_exact(2);
            for (((op, ap), bp), cp) in (&mut op).zip(&mut ap).zip(&mut bp).zip(&mut cp) {
                let [o0, o1] = op else { unreachable!() };
                let [a0, a1] = ap else { unreachable!() };
                let [b0, b1] = bp else { unreachable!() };
                let [c0, c1] = cp else { unreachable!() };
                let pa = K::mul(&K::unpack(raw(a0), raw(a1)), &va);
                let pb = K::mul(&K::unpack(raw(b0), raw(b1)), &vb);
                let pc = K::mul(&K::unpack(raw(c0), raw(c1)), &vc);
                let sum = K::norm(&K::add(&K::add(&pa, &pb), &pc));
                K::pack(&sum, raw_mut(o0), raw_mut(o1));
            }
            if let ([ol], [al], [bl], [cl]) = (op.into_remainder(), ap.remainder(), bp.remainder(), cp.remainder()) {
                *ol = wa * *al + wb * *bl + wc * *cl;
            }
        });
    out
}

/// Replaces each nonzero `v[i]` with `coeff / v[i]`, leaving zeros as zero.
pub fn batch_inversion_and_mul<K: FrKernel>(v: &mut [Fr], coeff: Fr) {
    v.par_chunks_mut(INV_CHUNK).for_each(|chunk| {
        if chunk.len() < 8 || chunk.iter().any(|x| x.is_zero()) {
            snarkvm_fields::batch_inversion_and_mul(chunk, &coeff);
            return;
        }
        let pairs = chunk.len() / 2;
        let has_odd = chunk.len() % 2 == 1;
        let mut prefix = Vec::with_capacity(pairs + has_odd as usize);
        let mut elems = Vec::with_capacity(pairs + has_odd as usize);
        // `K::RADIX` is 1 in the kernel's Montgomery form (radix R_k).
        // Each snarkVM raw element `v * 2^256` is already `(v * c) * R_k`, and the factor `c` cancels on inversion.
        let mut acc = K::unpack(&K::RADIX, &K::RADIX);
        for k in 0..pairs {
            let d = K::unpack(raw(&chunk[2 * k]), raw(&chunk[2 * k + 1]));
            prefix.push(acc);
            acc = K::mul(&acc, &d);
            elems.push(d);
        }
        if has_odd {
            let last = raw(&chunk[chunk.len() - 1]);
            let d = K::unpack(last, &K::RADIX);
            prefix.push(acc);
            acc = K::mul(&acc, &d);
            elems.push(d);
        }
        let mut a0 = [0u64; 4];
        let mut a1 = [0u64; 4];
        K::pack(&acc, &mut a0, &mut a1);
        let (f0, f1) = (fr(a0), fr(a1));
        let Some(inv_prod) = (f0 * f1).inverse() else {
            snarkvm_fields::batch_inversion_and_mul(chunk, &coeff);
            return;
        };
        let inv0 = coeff * inv_prod * f1;
        let inv1 = coeff * inv_prod * f0;
        let mut inv = K::unpack(raw(&inv0), raw(&inv1));
        if has_odd {
            let k = pairs;
            let res = K::mul(&prefix[k], &inv);
            inv = K::mul(&elems[k], &inv);
            let mut dummy = [0u64; 4];
            K::pack(&res, raw_mut(&mut chunk[chunk.len() - 1]), &mut dummy);
        }
        for k in (0..pairs).rev() {
            let res = K::mul(&prefix[k], &inv);
            inv = K::mul(&elems[k], &inv);
            let (left, right) = chunk[2 * k..2 * k + 2].split_at_mut(1);
            K::pack(&res, raw_mut(&mut left[0]), raw_mut(&mut right[0]));
        }
    });
}

/// Computes `val[i] = row[i] * col[i] * val[i]` in place using 2-wide SIMD `Fr` arithmetic.
/// Exploits the common `val[i] == 1` fast path (2 SIMD muls instead of 3 per pair).
pub fn mul_row_col_val<K: FrKernel>(row: &[Fr], col: &[Fr], val: &mut [Fr]) {
    assert!(row.len() == col.len() && row.len() == val.len());
    let radix = fr(K::RADIX);
    let r2 = radix * radix;
    let r3 = r2 * radix;
    let v_r2 = K::splat(&K::twiddle(raw(&r2)));
    let v_r3 = K::splat(&K::twiddle(raw(&r3)));
    let one = Fr::one();
    val.par_chunks_mut(CHUNK)
        .zip_eq(row.par_chunks(CHUNK))
        .zip_eq(col.par_chunks(CHUNK))
        .for_each(|((vc, rc), cc)| {
            let mut vp = vc.chunks_exact_mut(2);
            let mut rp = rc.chunks_exact(2);
            let mut cp = cc.chunks_exact(2);
            for ((vp, rp), cp) in (&mut vp).zip(&mut rp).zip(&mut cp) {
                let [v0, v1] = vp else { unreachable!() };
                let [r0, r1] = rp else { unreachable!() };
                let [c0, c1] = cp else { unreachable!() };
                let rc_prod = K::mul(&K::unpack(raw(r0), raw(r1)), &K::unpack(raw(c0), raw(c1)));
                let res = if *v0 == one && *v1 == one {
                    K::mul(&rc_prod, &v_r2)
                } else {
                    let rcv = K::mul(&rc_prod, &K::unpack(raw(v0), raw(v1)));
                    K::mul(&rcv, &v_r3)
                };
                K::pack(&res, raw_mut(v0), raw_mut(v1));
            }
            if let (([vl], [rl]), [cl]) = ((vp.into_remainder(), rp.remainder()), cp.remainder()) {
                *vl = if *vl == one { *rl * *cl } else { *rl * *cl * *vl };
            }
        });
}
