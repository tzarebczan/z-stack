// Included by the modules of `fma.rs`, which define `N` and the modulus: `P` and `Q_SHIFT` (`-1/p = 3 * 2^Q_SHIFT - 1 mod 2^51`).
use core::arch::wasm32::*;

const B: u32 = 51;
const C1: f64 = 1.5 * (1u128 << 103) as f64;
const C2: f64 = 1.5 * (1u64 << 52) as f64;
const C1B: i64 = C1.to_bits() as i64;
const C2B: i64 = C2.to_bits() as i64;
const E52: f64 = (1u64 << 52) as f64;
const E52B: i64 = E52.to_bits() as i64;
const MASK: i64 = (1 << B) - 1;

#[derive(Clone, Copy)]
pub struct Fe(pub [v128; N]);

#[inline(always)]
fn sp(x: f64) -> v128 { f64x2_splat(x) }

/// Folds two columns' product terms: `hi` and `lo` bit patterns still carry their constants.
#[inline(always)]
fn mac(t: &mut [v128; 2 * N + 1], k: usize, a: v128, b: v128) {
    let h = f64x2_relaxed_madd(a, b, sp(C1));
    let l = f64x2_relaxed_madd(a, b, f64x2_sub(sp(C1 + C2), h));
    t[k] = i64x2_add(t[k], l);
    t[k + 1] = i64x2_add(t[k + 1], h);
}

/// Start value of column `k`: cancels the constants of every term it receives and biases it positive.
/// Column `k` receives, over the product and the reduction, `lo(k)` low terms and `lo(k-1)` high terms, each twice.
const fn lo_terms(k: usize) -> i64 { if k < N { k as i64 + 1 } else if k < 2 * N - 1 { (2 * N - 1 - k) as i64 } else { 0 } }
const BIAS: i64 = 1 << 58;
const HALF: i64 = 1 << (B - 1);
const fn start(k: usize) -> i64 {
    let hi = if k == 0 { 0 } else { lo_terms(k - 1) };
    let mut s = 0i64.wrapping_sub((2 * lo_terms(k)).wrapping_mul(C2B)).wrapping_sub((2 * hi).wrapping_mul(C1B));
    if k < N {
        // The bias moves on with the carry out of this column.
        s = s.wrapping_add(BIAS);
        if k > 0 { s = s.wrapping_sub(BIAS >> B); }
    } else {
        s = s.wrapping_add(BIAS + HALF).wrapping_sub(if k == N { BIAS >> B } else { 0 });
    }
    s
}
const START: [i64; 2 * N] = { let mut s = [0; 2 * N]; let mut k = 0; while k < 2 * N { s[k] = start(k); k += 1; } s };

#[inline(always)]
fn reduce_step(t: &mut [v128; 2 * N + 1], i: usize) {
    // The constants still in column i are multiples of 2^51, so its low bits are already exact.
    // NINV = 3 * 2^Q_SHIFT - 1 mod 2^51.
    let ti = t[i];
    let t3 = i64x2_add(ti, i64x2_shl(ti, 1));
    let qu = i64x2_sub(i64x2_shl(t3, Q_SHIFT), ti);
    let qb = v128_and(i64x2_add(qu, i64x2_splat(HALF)), i64x2_splat(MASK));
    let q = f64x2_sub(v128_or(qb, i64x2_splat(E52B)), sp(E52 + HALF as f64));
    let mut j = 0;
    while j < N { mac(t, i + j, q, sp(P[j])); j += 1; }
    t[i + 1] = i64x2_add(t[i + 1], u64x2_shr(t[i], B));
}
#[inline(always)]
fn finish(t: &[v128; 2 * N + 1]) -> Fe {
    let mut r = [i64x2_splat(0); N];
    let mut carry = i64x2_splat(0);
    let mut k = 0;
    while k < N {
        let v = t[N + k];
        // Limb in [0, 2^51) then centred by 2^50; the carry is biased by BIAS >> 51.
        if k < N - 1 {
            let l = f64x2_sub(v128_or(v128_and(v, i64x2_splat(MASK)), i64x2_splat(E52B)), sp(E52 + HALF as f64));
            r[k] = if k == 0 { l } else { f64x2_add(l, carry) };
            let c = u64x2_shr(v, B);
            carry = f64x2_sub(v128_or(c, i64x2_splat(E52B)), sp(E52 + (BIAS >> B) as f64));
        } else {
            // The top limb is small; it keeps its sign.
            let w = i64x2_add(v, i64x2_splat(C2B.wrapping_sub(BIAS + HALF)));
            r[k] = f64x2_add(f64x2_sub(w, sp(C2)), carry);
        }
        k += 1;
    }
    Fe(r)
}

#[inline(always)]
pub fn mul(a: &Fe, b: &Fe) -> Fe {
    let mut t = [i64x2_splat(0); 2 * N + 1];
    let mut k = 0;
    while k < 2 * N { t[k] = i64x2_splat(START[k]); k += 1; }
    let mut i = 0;
    while i < N {
        let ai = a.0[i];
        let mut j = 0;
        while j < N { mac(&mut t, i + j, ai, b.0[j]); j += 1; }
        reduce_step(&mut t, i);
        i += 1;
    }
    finish(&t)
}

#[inline(always)]
pub fn sqr(a: &Fe) -> Fe {
    let mut t = [i64x2_splat(0); 2 * N + 1];
    // Off-diagonal terms are taken once and doubled.
    let mut i = 0;
    while i < N {
        let mut j = i + 1;
        while j < N { mac(&mut t, i + j, a.0[i], a.0[j]); j += 1; }
        i += 1;
    }
    let mut k = 0;
    while k < 2 * N { t[k] = i64x2_add(i64x2_shl(t[k], 1), i64x2_splat(START[k])); k += 1; }
    let mut i = 0;
    while i < N {
        mac(&mut t, 2 * i, a.0[i], a.0[i]);
        i += 1;
    }
    let mut i = 0;
    while i < N { reduce_step(&mut t, i); i += 1; }
    finish(&t)
}

#[inline(always)]
pub fn sub(a: &Fe, b: &Fe) -> Fe { let mut r = *a; let mut i = 0; while i < N { r.0[i] = f64x2_sub(a.0[i], b.0[i]); i += 1; } r }
#[inline(always)]
pub fn add(a: &Fe, b: &Fe) -> Fe { let mut r = *a; let mut i = 0; while i < N { r.0[i] = f64x2_add(a.0[i], b.0[i]); i += 1; } r }

/// Brings a value of at most a few p back to about [-p, p], with limbs of at most 2^50 (plus a few units).
#[inline(always)]
pub fn norm(a: &Fe) -> Fe {
    let q = f64x2_nearest(f64x2_mul(a.0[N - 1], sp(1.0 / (P[N - 1] + 0.8))));
    let m = sp(C1);
    let mut r = *a;
    let mut c = sp(0.0);
    let mut i = 0;
    while i < N {
        let v = f64x2_relaxed_nmadd(q, sp(P[i]), a.0[i]);
        if i < N - 1 {
            let h = f64x2_sub(f64x2_add(v, m), m);
            r.0[i] = f64x2_add(f64x2_sub(v, h), c);
            c = f64x2_mul(h, sp(1.0 / (1u64 << B) as f64));
        } else { r.0[i] = f64x2_add(v, c); }
        i += 1;
    }
    r
}

