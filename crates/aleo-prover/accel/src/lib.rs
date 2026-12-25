//! Vectorized BLS12-377 arithmetic for proving in the browser.
//!
//! WebAssembly has no carry flag and no 64x64 to 128 bit multiplication, so ordinary field code runs an order of
//! magnitude slower than on a CPU. The kernels here multiply two field elements at a time, either with fused
//! multiply-adds on doubles ([`fma`]) or with 32x32 to 64 bit integer products ([`int`]).
#![cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#![allow(clippy::needless_range_loop)]
// Threads need a nightly toolchain anyway.
#![cfg_attr(target_feature = "atomics", feature(stdarch_wasm_atomic_wait))]

mod consts;
#[cfg(target_feature = "relaxed-simd")]
pub mod fma;
pub mod fr_ops;
#[cfg(target_feature = "atomics")]
pub mod gpu;
pub mod int;
pub mod kernel;
pub mod msm;
pub mod ntt;

use core::sync::atomic::{AtomicU8, Ordering};
use snarkvm_curves::bls12_377::{Fr, G1Affine, G1Projective};
use snarkvm_utilities::BigInteger256;

pub(crate) use consts::*;

/// Which kernel multi-scalar multiplications use. Every kernel gives the same sums.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Choice {
    Int = 0,
    Fma = 1,
}
static CHOICE: AtomicU8 = AtomicU8::new(Choice::Int as u8);

/// The kernel in use.
pub fn choice() -> Choice {
    if CHOICE.load(Ordering::Relaxed) == Choice::Fma as u8 { Choice::Fma } else { Choice::Int }
}

/// Uses `kernel` from here on. Returns `false` if this machine cannot run it.
pub fn choose(kernel: Choice) -> bool {
    let usable = kernel == Choice::Int || fused();
    if usable {
        CHOICE.store(kernel as u8, Ordering::Relaxed);
    }
    usable
}

/// Whether `relaxed_madd` rounds once here. The specification also allows rounding twice, which engines do on
/// processors without fused multiply-add, and which the floating-point kernel cannot use.
pub fn fused() -> bool {
    #[cfg(target_feature = "relaxed-simd")]
    {
        use core::arch::wasm32::*;
        let x = core::hint::black_box(f64x2_splat(1.0 + f64::EPSILON));
        let y = core::hint::black_box(f64x2_splat(-(1.0 + 2.0 * f64::EPSILON)));
        let r = f64x2_relaxed_madd(x, x, y);
        f64x2_extract_lane::<0>(r) == f64::EPSILON * f64::EPSILON && f64x2_extract_lane::<1>(r) != 0.0
    }
    #[cfg(not(target_feature = "relaxed-simd"))]
    false
}

/// Times both field kernels on a tight single-threaded `Fq::mul` loop (no thread-pool jitter) and returns the faster.
pub fn fastest_kernel() -> Choice {
    if !fused() {
        return Choice::Int;
    }
    #[cfg(target_feature = "relaxed-simd")]
    {
        use core::hint::black_box;
        const ITERS: usize = 20_000;
        let a0 = [0x1234_5678_9abc_def0u64, 1, 2, 3, 4, 5];
        let a1 = [0xfedc_ba98_7654_3210u64, 6, 7, 8, 9, 10];
        let b0 = [0x0fed_cba9_8765_4321u64, 11, 12, 13, 14, 15];
        let b1 = [0x1122_3344_5566_7788u64, 16, 17, 18, 19, 20];
        let time_fma = || {
            let mut a = fma::fq::unpack(&a0, &a1);
            let b = fma::fq::unpack(&b0, &b1);
            let start = js_sys::Date::now();
            for _ in 0..ITERS {
                a = fma::fq::mul(&a, &b);
            }
            black_box(a);
            js_sys::Date::now() - start
        };
        let time_int = || {
            let mut a = int::fq::unpack(&a0, &a1);
            let b = int::fq::unpack(&b0, &b1);
            let start = js_sys::Date::now();
            for _ in 0..ITERS {
                a = int::fq::mul(&a, &b);
            }
            black_box(a);
            js_sys::Date::now() - start
        };
        // Warmup both, then take minimum of 3 alternating pairs.
        let _ = (time_fma(), time_int());
        let (mut best_fma, mut best_int) = (f64::INFINITY, f64::INFINITY);
        for _ in 0..3 {
            best_fma = best_fma.min(time_fma());
            best_int = best_int.min(time_int());
        }
        if best_fma <= best_int { Choice::Fma } else { Choice::Int }
    }
    #[cfg(not(target_feature = "relaxed-simd"))]
    Choice::Int
}

/// Below this many terms the scalar code keeps up.
const MIN_TERMS: usize = 256;

/// The sum of `scalars[i] * bases[i]`, or `None` if the sum is small or a base is the identity, which the kernels
/// cannot hold.
pub fn msm_g1(bases: &[G1Affine], scalars: &[BigInteger256]) -> Option<G1Projective> {
    if scalars.len() < MIN_TERMS {
        return None;
    }
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => msm::msm::<kernel::Fma>(bases, scalars),
        _ => msm::msm::<kernel::Int>(bases, scalars),
    }
}

/// Below this size snarkVM's transforms are as fast.
pub const MIN_TRANSFORM: usize = 256;

/// Transforms `x` in place, as [`ntt::transform`] does, or returns `false` if it is small.
pub fn transform(x: &mut [Fr], root: Fr, inverse: Option<Fr>) -> bool {
    if x.len() < MIN_TRANSFORM {
        return false;
    }
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => ntt::transform::<kernel::Fma>(x, root, inverse),
        _ => ntt::transform::<kernel::Int>(x, root, inverse),
    }
    true
}

/// Fused coset transform, or returns `false` if `x` is small.
pub fn transform_coset(x: &mut [Fr], root: Fr, coset_in: Option<Fr>, inverse: Option<(Fr, Option<Fr>)>) -> bool {
    if x.len() < MIN_TRANSFORM {
        return false;
    }
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => ntt::transform_coset::<kernel::Fma>(x, root, coset_in, inverse),
        _ => ntt::transform_coset::<kernel::Int>(x, root, coset_in, inverse),
    }
    true
}

/// Zero-bit-reversal fused coset polynomial product + inverse coset transform into `a`.
pub fn coset_product_ifft(a: &mut [Fr], b: &[Fr], root: Fr, coset: Fr, coset_inv: Fr, scale: Fr) -> bool {
    if a.len() < MIN_TRANSFORM {
        return false;
    }
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => ntt::coset_product_ifft::<kernel::Fma>(a, b, root, coset, coset_inv, scale),
        _ => ntt::coset_product_ifft::<kernel::Int>(a, b, root, coset, coset_inv, scale),
    }
    true
}

/// Multiplies element `i` of `x` by `factor * base^i`.
pub fn scale_by_powers(x: &mut [Fr], base: Fr, factor: Fr) {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => ntt::scale_by_powers::<kernel::Fma>(x, base, factor),
        _ => ntt::scale_by_powers::<kernel::Int>(x, base, factor),
    }
}

/// Multiplies `a[i]` by `b[i] * c` in place and returns `1 / c` to fold into a subsequent IFFT scale.
pub fn fr_mul_assign_unscaled(a: &mut [Fr], b: &[Fr]) -> Fr {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => fr_ops::mul_assign_unscaled::<kernel::Fma>(a, b),
        _ => fr_ops::mul_assign_unscaled::<kernel::Int>(a, b),
    }
}

/// Computes `out[i] = (alpha - row[i]) * (beta - col[i]) * c` and returns `(out, 1 / c)`.
pub fn fr_cross_products_unscaled(alpha: Fr, beta: Fr, row: &[Fr], col: &[Fr]) -> (Vec<Fr>, Fr) {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => fr_ops::cross_products_unscaled::<kernel::Fma>(alpha, beta, row, col),
        _ => fr_ops::cross_products_unscaled::<kernel::Int>(alpha, beta, row, col),
    }
}

/// Computes `h[i] = c.get(i).unwrap_or(0) * scale - h[i]` in place.
pub fn fr_sub_scaled(h: &mut [Fr], c: &[Fr], scale: Fr) {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => fr_ops::sub_scaled::<kernel::Fma>(h, c, scale),
        _ => fr_ops::sub_scaled::<kernel::Int>(h, c, scale),
    }
}

/// Computes `out[i] = wa * a[i] + wb * b[i] + wc * c[i]`.
pub fn fr_lincomb3(a: &[Fr], b: &[Fr], c: &[Fr], wa: Fr, wb: Fr, wc: Fr) -> Vec<Fr> {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => fr_ops::lincomb3::<kernel::Fma>(a, b, c, wa, wb, wc),
        _ => fr_ops::lincomb3::<kernel::Int>(a, b, c, wa, wb, wc),
    }
}

/// Replaces each nonzero `v[i]` with `coeff / v[i]`, leaving zeros as zero.
/// Computes `val[i] = row[i] * col[i] * val[i]` in place.
pub fn fr_mul_row_col_val(row: &[Fr], col: &[Fr], val: &mut [Fr]) {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => fr_ops::mul_row_col_val::<kernel::Fma>(row, col, val),
        _ => fr_ops::mul_row_col_val::<kernel::Int>(row, col, val),
    }
}

pub fn fr_batch_inversion_and_mul(v: &mut [Fr], coeff: Fr) {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => fr_ops::batch_inversion_and_mul::<kernel::Fma>(v, coeff),
        _ => fr_ops::batch_inversion_and_mul::<kernel::Int>(v, coeff),
    }
}

/// Whether `a >= b`.
pub(crate) fn geq(a: &[u64; 6], b: &[u64; 6]) -> bool {
    for i in (0..6).rev() {
        if a[i] != b[i] {
            return a[i] > b[i];
        }
    }
    true
}

/// Subtracts the modulus until the value is below it. Meant for values of a few p.
pub(crate) fn reduce(mut w: [u64; 7]) -> [u64; 6] {
    while w[6] != 0 || geq(w[..6].try_into().unwrap(), &P64) {
        let mut borrow = 0i128;
        for i in 0..7 {
            let v = w[i] as i128 - if i < 6 { P64[i] as i128 } else { 0 } + borrow;
            w[i] = v as u64;
            borrow = v >> 64;
        }
    }
    w[..6].try_into().unwrap()
}
