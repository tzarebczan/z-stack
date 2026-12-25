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

/// Below this many terms the scalar code keeps up.
const MIN_TERMS: usize = 256;

/// The sum of `scalars[i] * bases[i]`, or `None` if the sum is small or a base is the identity, which the kernels
/// cannot hold. Scalars are plain integers below 2^253, like all of the scalar field.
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

/// Multiplies element `i` of `x` by `factor * base^i`.
pub fn scale_by_powers(x: &mut [Fr], base: Fr, factor: Fr) {
    match choice() {
        #[cfg(target_feature = "relaxed-simd")]
        Choice::Fma => ntt::scale_by_powers::<kernel::Fma>(x, base, factor),
        _ => ntt::scale_by_powers::<kernel::Int>(x, base, factor),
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
