//! [z-stack] The vectorized transforms and scalar-field operations of `aleo-accel`.

use core::any::TypeId;
use snarkvm_curves::bls12_377::Fr;
use snarkvm_fields::{FftField, Field};

/// Whether `F` is BLS12-377's scalar field `Fr`.
pub(crate) fn is_fr<F: 'static>() -> bool {
    TypeId::of::<F>() == TypeId::of::<Fr>()
}

/// Whether transforms of `len` values of type `T` are vectorized.
///
/// Those keep values in their natural order throughout. What the host path calls "out of order" is only ever an order
/// that its forward transform produces and its inverse expects, so there it means the natural order as well.
pub(crate) fn is_vectorized<T: 'static, F: 'static>(len: usize) -> bool {
    len >= aleo_accel::MIN_TRANSFORM && TypeId::of::<T>() == TypeId::of::<Fr>() && TypeId::of::<F>() == TypeId::of::<Fr>()
}

/// The forward transform, or the inverse, which multiplies its results by a factor. The one that undoes the forward
/// transform is the inverse of the size.
pub(crate) fn transform<T: 'static, F: FftField>(values: &mut [T], root: F, inverse: Option<F>) {
    aleo_accel::transform(scalars_mut(values), scalar(root), inverse.map(scalar));
}

/// Fused coset transform: optionally scales inputs by `coset_in^k` before FFT, or outputs by `scale * coset_out^k`
/// during IFFT.
pub(crate) fn transform_coset<T: 'static, F: FftField>(
    values: &mut [T],
    root: F,
    coset_in: Option<F>,
    inverse: Option<(F, Option<F>)>,
) {
    aleo_accel::transform_coset(
        scalars_mut(values),
        scalar(root),
        coset_in.map(scalar),
        inverse.map(|(s, c)| (scalar(s), c.map(scalar))),
    );
}

/// Zero-bit-reversal fused coset polynomial product + inverse coset transform into `a`.
pub(crate) fn coset_product_ifft<F: FftField>(
    a: &mut [F],
    b: &[F],
    root: F,
    coset: F,
    coset_inv: F,
    scale: F,
) {
    aleo_accel::coset_product_ifft(
        scalars_mut(a),
        scalars(b),
        scalar(root),
        scalar(coset),
        scalar(coset_inv),
        scalar(scale),
    );
}

/// Multiplies element `i` by `factor * base^i`.
pub(crate) fn scale_by_powers<T: 'static, F: FftField>(values: &mut [T], base: F, factor: F) {
    aleo_accel::scale_by_powers(scalars_mut(values), scalar(base), scalar(factor));
}

/// Multiplies `a[i]` by `b[i] * c` in place and returns `1 / c` to fold into a subsequent IFFT scale.
pub(crate) fn mul_assign_unscaled<F: Field>(a: &mut [F], b: &[F]) -> F {
    from_scalar(aleo_accel::fr_mul_assign_unscaled(scalars_mut(a), scalars(b)))
}

/// Computes `out[i] = (alpha - row[i]) * (beta - col[i]) * c` and returns `(out, 1 / c)`.
pub(crate) fn cross_products_unscaled<F: Field>(alpha: F, beta: F, row: &[F], col: &[F]) -> (Vec<F>, F) {
    let (out, inv_c) = aleo_accel::fr_cross_products_unscaled(scalar(alpha), scalar(beta), scalars(row), scalars(col));
    // SAFETY: `F` is `Fr`, same size and alignment.
    let out = unsafe {
        let mut out = core::mem::ManuallyDrop::new(out);
        Vec::from_raw_parts(out.as_mut_ptr().cast::<F>(), out.len(), out.capacity())
    };
    (out, from_scalar(inv_c))
}

/// Computes `h[i] = c.get(i).unwrap_or(0) * scale - h[i]` in place.
pub(crate) fn sub_scaled<F: Field>(h: &mut [F], c: &[F], scale: F) {
    aleo_accel::fr_sub_scaled(scalars_mut(h), scalars(c), scalar(scale));
}

/// Computes `out[i] = wa * a[i] + wb * b[i] + wc * c[i]`.
pub(crate) fn lincomb3<F: Field>(a: &[F], b: &[F], c: &[F], wa: F, wb: F, wc: F) -> Vec<F> {
    let out = aleo_accel::fr_lincomb3(scalars(a), scalars(b), scalars(c), scalar(wa), scalar(wb), scalar(wc));
    // SAFETY: `F` is `Fr`, same size and alignment.
    unsafe {
        let mut out = core::mem::ManuallyDrop::new(out);
        Vec::from_raw_parts(out.as_mut_ptr().cast::<F>(), out.len(), out.capacity())
    }
}

/// Replaces each nonzero `v[i]` with `coeff / v[i]`, leaving zeros as zero.
/// Computes `val[i] = row[i] * col[i] * val[i]` in place using SIMD `Fr` arithmetic.
pub(crate) fn mul_row_col_val<F: Field>(row: &[F], col: &[F], val: &mut [F]) {
    aleo_accel::fr_mul_row_col_val(scalars(row), scalars(col), scalars_mut(val));
}

pub(crate) fn batch_inversion_and_mul<F: Field>(v: &mut [F], coeff: F) {
    aleo_accel::fr_batch_inversion_and_mul(scalars_mut(v), scalar(coeff));
}

fn scalars<T: 'static>(values: &[T]) -> &[Fr] {
    assert_eq!(TypeId::of::<T>(), TypeId::of::<Fr>());
    // SAFETY: `T` is `Fr`.
    unsafe { core::slice::from_raw_parts(values.as_ptr().cast(), values.len()) }
}

fn scalars_mut<T: 'static>(values: &mut [T]) -> &mut [Fr] {
    assert_eq!(TypeId::of::<T>(), TypeId::of::<Fr>());
    // SAFETY: `T` is `Fr`.
    unsafe { core::slice::from_raw_parts_mut(values.as_mut_ptr().cast(), values.len()) }
}

fn scalar<F: Field>(value: F) -> Fr {
    assert_eq!(TypeId::of::<F>(), TypeId::of::<Fr>());
    // SAFETY: `F` is `Fr`.
    unsafe { core::mem::transmute_copy(&value) }
}

fn from_scalar<F: Field>(value: Fr) -> F {
    assert_eq!(TypeId::of::<F>(), TypeId::of::<Fr>());
    // SAFETY: `F` is `Fr`.
    unsafe { core::mem::transmute_copy(&value) }
}
