// Included by the modules of `int.rs`, which define `B`, `N`, `V` (= ceil(N/2)), `P`, `PADDING`, `BORROW_GUARD`,
// `FLUSH_MUL`, and `CARRY_SUB`.
use core::arch::wasm32::*;

const MASK: i32 = (1 << B) - 1;

#[derive(Clone, Copy)]
pub struct Fe(pub [v128; V]);

const fn pv(k: usize) -> v128 {
    let hi = if 2 * k + 1 < N { P[2 * k + 1] } else { 0 };
    u32x4(P[2 * k], P[2 * k], hi, hi)
}
const PV: [v128; V] = {
    let mut r = [pv(0); V];
    let mut i = 0;
    while i < V { r[i] = pv(i); i += 1; }
    r
};
/// `PADDING` times p, with every limb but the top one increased by `BORROW_GUARD << B`, so subtracting never borrows.
const PAD: [v128; V] = {
    let mut l = [0i64; N];
    let mut c = 0i64;
    let mut i = 0;
    while i < N {
        let v = P[i] as i64 * PADDING + c;
        if i < N - 1 { l[i] = v & MASK as i64; c = v >> B; } else { l[i] = v; }
        i += 1;
    }
    i = 0;
    while i < N - 1 { l[i] += BORROW_GUARD << B; l[i + 1] -= BORROW_GUARD; i += 1; }
    let mut o = [u32x4(0, 0, 0, 0); V];
    i = 0;
    while i < V {
        let e = l[2 * i] as u32;
        let f = if 2 * i + 1 < N { l[2 * i + 1] as u32 } else { 0 };
        o[i] = u32x4(e, e, f, f);
        i += 1;
    }
    o
};

#[inline(always)]
fn row(t: &mut [v128; 2 * N], i: usize, x: v128, b: &[v128; V], skip: bool) {
    let mut k = 0;
    while k < V {
        if !(skip && k == 0) { t[i + 2 * k] = i64x2_add(t[i + 2 * k], u64x2_extmul_low_u32x4(x, b[k])); }
        if 2 * k + 1 < N {
            t[i + 2 * k + 1] = i64x2_add(t[i + 2 * k + 1], u64x2_extmul_high_u32x4(x, b[k]));
        }
        k += 1;
    }
}

#[inline(always)]
fn dup(a: &[v128; V], i: usize) -> v128 {
    let v = a[i / 2];
    if i % 2 == 0 { i64x2_shuffle::<0, 0>(v, v) } else { i64x2_shuffle::<1, 1>(v, v) }
}

#[inline(always)]
fn reduce_step(t: &mut [v128; 2 * N], i: usize) {
    let m = i64x2_splat(MASK as i64);
    // q = -t mod 2^B; t + q * p[0] = t + q is a multiple of 2^B.
    let q = v128_and(i64x2_neg(t[i]), m);
    t[i + 1] = i64x2_add(t[i + 1], u64x2_shr(i64x2_add(t[i], q), B));
    let q = i32x4_shuffle::<0, 2, 0, 2>(q, q);
    row(t, i, q, &PV, true);
}

#[inline(always)]
fn flush(t: &mut [v128; 2 * N], from: usize, to: usize) {
    let m = i64x2_splat(MASK as i64);
    let mut c = i64x2_splat(0);
    let mut k = from;
    while k < to {
        let v = i64x2_add(t[k], c);
        t[k] = v128_and(v, m);
        c = u64x2_shr(v, B);
        k += 1;
    }
    t[to] = i64x2_add(t[to], c);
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
    let mut r = [i64x2_splat(0); V];
    k = 0;
    while k < V {
        let hi = if 2 * k + 1 < N { l[2 * k + 1] } else { i64x2_splat(0) };
        r[k] = i32x4_shuffle::<0, 2, 4, 6>(l[2 * k], hi);
        k += 1;
    }
    Fe(r)
}

#[inline(always)]
pub fn mul(a: &Fe, b: &Fe) -> Fe {
    let mut t = [i64x2_splat(0); 2 * N];
    let mut i = 0;
    while i < N {
        row(&mut t, i, dup(&a.0, i), &b.0, false);
        reduce_step(&mut t, i);
        if FLUSH_MUL && i == N / 2 {
            flush(&mut t, i + 1, i + N);
        }
        i += 1;
    }
    finish(&t)
}

#[inline(always)]
pub fn sqr(a: &Fe) -> Fe { mul(a, a) }

/// Takes `b` as `mul`, `norm` or `unpack` leave it, with a top limb no larger than that of `PAD`.
#[inline(always)]
pub fn sub(a: &Fe, b: &Fe) -> Fe {
    let mut r = *a;
    let mut i = 0;
    while i < V {
        r.0[i] = i32x4_sub(i32x4_add(a.0[i], PAD[i]), b.0[i]);
        i += 1;
    }
    if CARRY_SUB {
        // One parallel carry step keeps every limb <= 2^B + 1 so 30-bit products stay below 2^60.
        let m = u32x4_splat(MASK as u32);
        let mut prev_hi = u32x4_splat(0);
        let mut k = 0;
        while k < V {
            let v = r.0[k];
            let lo = v128_and(v, m);
            let hi = u32x4_shr(v, B);
            let carry = i64x2_shuffle::<1, 2>(prev_hi, hi);
            r.0[k] = i32x4_add(lo, carry);
            prev_hi = hi;
            k += 1;
        }
    }
    r
}
#[inline(always)]
pub fn add(a: &Fe, b: &Fe) -> Fe { let mut r = *a; let mut i = 0; while i < V { r.0[i] = i32x4_add(a.0[i], b.0[i]); i += 1; } r }
