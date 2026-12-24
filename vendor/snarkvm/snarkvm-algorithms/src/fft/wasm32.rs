//! [z-stack] The vectorized transforms of `aleo-accel`.

use core::any::TypeId;
use snarkvm_curves::bls12_377::Fr;
use snarkvm_fields::{FftField, Field};

/// Whether transforms of `len` values of type `T` are vectorized.
///
/// Those keep values in their natural order throughout. What the host path calls "out of order" is only ever an order
/// that its forward transform produces and its inverse expects, so there it means the natural order as well.
pub(super) fn is_vectorized<T: 'static, F: 'static>(len: usize) -> bool {
    len >= aleo_accel::MIN_TRANSFORM && TypeId::of::<T>() == TypeId::of::<Fr>() && TypeId::of::<F>() == TypeId::of::<Fr>()
}

/// The forward transform, or the inverse, which multiplies its results by a factor. The one that undoes the forward
/// transform is the inverse of the size.
pub(super) fn transform<T: 'static, F: FftField>(values: &mut [T], root: F, inverse: Option<F>) {
    aleo_accel::transform(scalars(values), scalar(root), inverse.map(scalar));
}

/// Multiplies element `i` by `factor * base^i`.
pub(super) fn scale_by_powers<T: 'static, F: FftField>(values: &mut [T], base: F, factor: F) {
    aleo_accel::scale_by_powers(scalars(values), scalar(base), scalar(factor));
}

fn scalars<T: 'static>(values: &mut [T]) -> &mut [Fr] {
    assert_eq!(TypeId::of::<T>(), TypeId::of::<Fr>());
    // SAFETY: `T` is `Fr`.
    unsafe { core::slice::from_raw_parts_mut(values.as_mut_ptr().cast(), values.len()) }
}

fn scalar<F: Field>(value: F) -> Fr {
    assert_eq!(TypeId::of::<F>(), TypeId::of::<Fr>());
    // SAFETY: `F` is `Fr`.
    unsafe { core::mem::transmute_copy(&value) }
}
