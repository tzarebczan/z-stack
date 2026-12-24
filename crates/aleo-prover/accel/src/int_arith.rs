// Included by the modules of `int.rs`, which define `N` and the modulus `P`, and how many times `sub` adds it.
use core::arch::wasm32::*;

const B: u32 = 28;
const MASK: i32 = (1 << B) - 1;

#[derive(Clone, Copy)]
pub struct Fe(pub [v128; N / 2]);

const fn pv(k: usize) -> v128 { u32x4(P[2 * k], P[2 * k], P[2 * k + 1], P[2 * k + 1]) }
const PV: [v128; N / 2] = {
    let mut r = [pv(0); N / 2];
    let mut i = 0;
    while i < N / 2 { r[i] = pv(i); i += 1; }
    r
};
/// `PADDING` times p, with every limb but the top one at least 2^29, so subtracting limbs below 2^29 never borrows.
const PAD: [v128; N / 2] = {
    let mut l = [0i64; N];
    let mut c = 0i64;
    let mut i = 0;
    while i < N {
        let v = P[i] as i64 * PADDING + c;
        if i < N - 1 { l[i] = v & MASK as i64; c = v >> B; } else { l[i] = v; }
        i += 1;
    }
    i = 0;
    while i < N - 1 { l[i] += 2 << B; l[i + 1] -= 2; i += 1; }
    let mut o = [u32x4(0, 0, 0, 0); N / 2];
    i = 0;
    while i < N / 2 { let (e, f) = (l[2 * i] as u32, l[2 * i + 1] as u32); o[i] = u32x4(e, e, f, f); i += 1; }
    o
};

#[inline(always)]
fn row(t: &mut [v128; 2 * N], i: usize, x: v128, b: &[v128; N / 2], skip: bool) {
    let mut k = 0;
    while k < N / 2 {
        if !(skip && k == 0) { t[i + 2 * k] = i64x2_add(t[i + 2 * k], u64x2_extmul_low_u32x4(x, b[k])); }
        t[i + 2 * k + 1] = i64x2_add(t[i + 2 * k + 1], u64x2_extmul_high_u32x4(x, b[k]));
        k += 1;
    }
}

#[inline(always)]
fn dup(a: &[v128; N / 2], i: usize) -> v128 {
    let v = a[i / 2];
    if i % 2 == 0 { i64x2_shuffle::<0, 0>(v, v) } else { i64x2_shuffle::<1, 1>(v, v) }
}

#[inline(always)]
fn reduce_step(t: &mut [v128; 2 * N], i: usize) {
    let m = i64x2_splat(MASK as i64);
    // q = -t mod 2^28; t + q * p[0] = t + q is a multiple of 2^28.
    let q = v128_and(i64x2_neg(t[i]), m);
    t[i + 1] = i64x2_add(t[i + 1], u64x2_shr(i64x2_add(t[i], q), B));
    let q = i32x4_shuffle::<0, 2, 0, 2>(q, q);
    row(t, i, q, &PV, true);
}

#[inline(always)]
fn finish(t: &[v128; 2 * N]) -> Fe {
    let m = i64x2_splat(MASK as i64);
    let mut l = [i64x2_splat(0); N];
    let mut c = i64x2_splat(0);
    let mut k = 0;
    while k < N {
        let v = i64x2_add(t[N + k], c);
        if k < N - 1 { l[k] = v128_and(v, m); c = u64x2_shr(v, B); } else { l[k] = v; }
        k += 1;
    }
    let mut r = [i64x2_splat(0); N / 2];
    k = 0;
    while k < N / 2 { r[k] = i32x4_shuffle::<0, 2, 4, 6>(l[2 * k], l[2 * k + 1]); k += 1; }
    Fe(r)
}

#[inline(always)]
pub fn mul(a: &Fe, b: &Fe) -> Fe {
    let mut t = [i64x2_splat(0); 2 * N];
    let mut i = 0;
    while i < N { row(&mut t, i, dup(&a.0, i), &b.0, false); reduce_step(&mut t, i); i += 1; }
    finish(&t)
}
#[inline(always)]
pub fn sqr(a: &Fe) -> Fe { mul(a, a) }
#[inline(always)]
pub fn sub(a: &Fe, b: &Fe) -> Fe { let mut r = *a; let mut i = 0; while i < N / 2 { r.0[i] = i32x4_sub(i32x4_add(a.0[i], PAD[i]), b.0[i]); i += 1; } r }
#[inline(always)]
pub fn add(a: &Fe, b: &Fe) -> Fe { let mut r = *a; let mut i = 0; while i < N / 2 { r.0[i] = i32x4_add(a.0[i], b.0[i]); i += 1; } r }

