//! Compares every kernel with snarkVM's own arithmetic. `check.mjs` calls the exports, which trap on a wrong result.
#![cfg(target_arch = "wasm32")]

use aleo_accel::Choice;
use snarkvm_curves::{
    AffineCurve, ProjectiveCurve,
    bls12_377::{Fr, G1Affine, G1Projective},
};
use snarkvm_fields::{FftField, Field, One, PrimeField, Zero};
use std::cell::RefCell;

/// Selects the integer kernel (0) or the floating-point one (1). Returns 0 if this engine lacks it.
#[unsafe(no_mangle)]
pub extern "C" fn choose(kernel: u32) -> u32 {
    aleo_accel::choose(if kernel == 0 { Choice::Int } else { Choice::Fma }) as u32
}

/// Arbitrary but fixed field elements, with the special ones up front.
fn elements(count: usize, seed: u64) -> Vec<Fr> {
    let mut value = Fr::from(seed).pow([0x1234_5678_9abc]);
    let special = [Fr::zero(), Fr::one(), -Fr::one(), Fr::one().double(), -Fr::one().double()];
    let next = || {
        value = value.square() + Fr::one();
        value
    };
    special.into_iter().chain(std::iter::repeat_with(next)).take(count).collect()
}

fn evaluate(coefficients: &[Fr], at: Fr) -> Fr {
    coefficients.iter().rev().fold(Fr::zero(), |sum, c| sum * at + c)
}

/// Checks transforms of size `2^log`.
#[unsafe(no_mangle)]
pub extern "C" fn check_transform(log: u32) {
    let n = 1usize << log;
    let root = Fr::get_root_of_unity(n).unwrap();
    for all_equal in [false, true] {
        let input = if all_equal { vec![-Fr::one(); n] } else { elements(n, 7) };
        let mut values = input.clone();
        assert!(aleo_accel::transform(&mut values, root, None));
        // Every output for small sizes, a sample of the large ones.
        let step = (n / 256).max(1) | 1;
        for i in (0..n).step_by(step).chain([n - 1]) {
            assert_eq!(values[i], evaluate(&input, root.pow([i as u64])), "output {i} of {n}");
        }
        assert!(aleo_accel::transform(&mut values, root, Some(Fr::from(n as u64).inverse().unwrap())));
        assert!(values == input, "the inverse of size {n} does not undo the transform");
    }
}

/// Checks scaling by powers for an odd length.
#[unsafe(no_mangle)]
pub extern "C" fn check_powers() {
    let input = elements(5001, 9);
    let (base, factor) = (Fr::from(22u64), Fr::from(5u64).inverse().unwrap());
    let mut scaled = input.clone();
    aleo_accel::scale_by_powers(&mut scaled, base, factor);
    let mut power = factor;
    for (scaled, input) in scaled.iter().zip(&input) {
        assert_eq!(*scaled, power * input);
        power *= base;
    }
}

/// Checks fused coset transforms and vectorized Fr bulk operations against snarkVM.
#[unsafe(no_mangle)]
pub extern "C" fn check_fr_ops() {
    let n = 1usize << 11;
    let root = Fr::get_root_of_unity(n).unwrap();
    let coset = Fr::get_root_of_unity(2 * n).unwrap();
    let coset_inv = coset.inverse().unwrap();
    let n_inv = Fr::from(n as u64).inverse().unwrap();
    let scale = Fr::from(17u64);

    // 1. Fused forward coset FFT vs scale_by_powers + transform
    let input = elements(n, 13);
    let mut fused = input.clone();
    let mut reference = input.clone();
    aleo_accel::scale_by_powers(&mut reference, coset, Fr::one());
    assert!(aleo_accel::transform(&mut reference, root, None));
    assert!(aleo_accel::transform_coset(&mut fused, root, Some(coset), None));
    assert_eq!(fused, reference, "fused forward coset FFT mismatch");

    // 2. Fused inverse coset IFFT vs transform + scale_by_powers
    let mut inv_fused = fused.clone();
    let mut inv_ref = reference.clone();
    assert!(aleo_accel::transform(&mut inv_ref, root, Some(n_inv)));
    aleo_accel::scale_by_powers(&mut inv_ref, coset_inv, scale);
    assert!(aleo_accel::transform_coset(&mut inv_fused, root, None, Some((n_inv * scale, Some(coset_inv)))));
    assert_eq!(inv_fused, inv_ref, "fused inverse coset IFFT mismatch");

    // 2b. Zero-bit-reversal coset_product_ifft for BOTH even and odd log sizes (2^10 and 2^11, plus 2^12 > BLOCK!)
    for log in [10usize, 11, 12, 13] {
        let m = 1usize << log;
        let r = Fr::get_root_of_unity(m).unwrap();
        let g = Fr::get_root_of_unity(2 * m).unwrap();
        let g_inv = g.inverse().unwrap();
        let m_inv = Fr::from(m as u64).inverse().unwrap();
        let a_in = elements(m, 51 + log as u64);
        let b_in = elements(m, 61 + log as u64);

        // Reference: coset FFT a, coset FFT b, pointwise mul, coset IFFT
        let mut a_ref = a_in.clone();
        let mut b_ref = b_in.clone();
        aleo_accel::scale_by_powers(&mut a_ref, g, Fr::one());
        aleo_accel::transform(&mut a_ref, r, None);
        aleo_accel::scale_by_powers(&mut b_ref, g, Fr::one());
        aleo_accel::transform(&mut b_ref, r, None);
        for (x, y) in a_ref.iter_mut().zip(&b_ref) {
            *x *= *y;
        }
        aleo_accel::transform(&mut a_ref, r, Some(m_inv));
        aleo_accel::scale_by_powers(&mut a_ref, g_inv, scale);

        let mut a_fast = a_in.clone();
        assert!(aleo_accel::coset_product_ifft(&mut a_fast, &b_in, r, g, g_inv, m_inv * scale));
        assert_eq!(a_fast, a_ref, "coset_product_ifft mismatch for log={log}");
    }

    // 3. fr_mul_assign_unscaled (odd length)
    let a0 = elements(1027, 19);
    let b0 = elements(1027, 23);
    let mut a = a0.clone();
    let inv_c = aleo_accel::fr_mul_assign_unscaled(&mut a, &b0);
    for i in 0..a.len() {
        assert_eq!(a[i] * inv_c, a0[i] * b0[i], "fr_mul_assign_unscaled mismatch at {i}");
    }

    // 4. fr_cross_products_unscaled (odd length)
    let (alpha, beta) = (Fr::from(1234567u64), Fr::from(89101112u64));
    let (cp, inv_c) = aleo_accel::fr_cross_products_unscaled(alpha, beta, &a0, &b0);
    for i in 0..cp.len() {
        assert_eq!(cp[i] * inv_c, (alpha - a0[i]) * (beta - b0[i]), "fr_cross_products mismatch at {i}");
    }

    // 5. fr_sub_scaled (c shorter than h, odd lengths)
    let mut h = elements(1029, 29);
    let h_orig = h.clone();
    let c = elements(513, 31);
    aleo_accel::fr_sub_scaled(&mut h, &c, scale);
    for i in 0..h.len() {
        let exp = c.get(i).copied().unwrap_or_default() * scale - h_orig[i];
        assert_eq!(h[i], exp, "fr_sub_scaled mismatch at {i}");
    }

    // 6. fr_lincomb3 (odd length)
    let c0 = elements(1027, 37);
    let (wa, wb, wc) = (Fr::from(3u64), Fr::from(7u64), Fr::from(11u64));
    let lc = aleo_accel::fr_lincomb3(&a0, &b0, &c0, wa, wb, wc);
    for i in 0..lc.len() {
        assert_eq!(lc[i], wa * a0[i] + wb * b0[i] + wc * c0[i], "fr_lincomb3 mismatch at {i}");
    }

    // 7. fr_batch_inversion_and_mul (all nonzero + with zeros, odd length)
    let coeff = Fr::from(424242u64);
    for with_zero in [false, true] {
        let mut v = elements(1539, 41);
        for x in &mut v {
            if x.is_zero() {
                *x = Fr::from(7u64);
            }
        }
        if with_zero {
            v[17] = Fr::zero();
            v[1025] = Fr::zero();
        }
        let mut expected = v.clone();
        snarkvm_fields::batch_inversion_and_mul(&mut expected, &coeff);
        aleo_accel::fr_batch_inversion_and_mul(&mut v, coeff);
        assert_eq!(v, expected, "fr_batch_inversion_and_mul mismatch (with_zero={with_zero})");
    }
}

/// Checks a multi-scalar multiplication over multiples of the generator. Kind 0 has distinct bases and full-size
/// scalars; kind 1 mostly 0, 1 and -1; in kind 2 all bases are equal, so that every addition is a doubling.
#[unsafe(no_mangle)]
pub extern "C" fn check_msm(count: u32, kind: u32) {
    let (bases, scalars, expected) = msm_case(count as usize, kind);
    for low in [true, false] {
        aleo_accel::msm::set_low_memory(low);
        let sum = aleo_accel::msm_g1(&bases, &scalars).expect("too few terms");
        assert_eq!(sum.to_affine(), expected);
    }
}

type Case = (Vec<G1Affine>, Vec<<Fr as PrimeField>::BigInteger>, G1Affine);

fn msm_case(count: usize, kind: u32) -> Case {
    let generator = G1Affine::prime_subgroup_generator().to_projective();
    let logs = match kind {
        2 => vec![Fr::from(99u64); count],
        _ => {
            // Sums of earlier ones, which is much cheaper than multiplying each.
            let mut logs = elements(count.min(512) + 5, 3)[5..].to_vec();
            while logs.len() < count {
                logs.push(logs[logs.len() - 512] + logs[logs.len() - 411]);
            }
            logs
        }
    };
    let mut points: Vec<G1Projective> = logs.iter().take(512).map(|log| generator * *log).collect();
    while points.len() < count {
        let mut point = points[points.len() - 512];
        point += if kind == 2 { G1Projective::zero() } else { points[points.len() - 411] };
        points.push(point);
    }
    let scalars: Vec<_> = elements(count + 5, 11)[5..]
        .iter()
        .enumerate()
        .map(|(i, scalar)| match (kind, i % 5) {
            (1, 0 | 1) => Fr::zero(),
            (1, 2) => Fr::one(),
            (1, 3) => -Fr::one(),
            _ => *scalar,
        })
        .collect();
    let sum: Fr = logs.iter().zip(&scalars).map(|(log, scalar)| *log * scalar).sum();
    (
        G1Projective::batch_normalization_into_affine(points),
        scalars.iter().map(|scalar| scalar.to_bigint()).collect(),
        (generator * sum).to_affine(),
    )
}

/// Points in the setup shipped to browsers never include the identity, but the function accepts any point.
#[unsafe(no_mangle)]
pub extern "C" fn check_identity() {
    for index in [6, 7, 300] {
        let (mut bases, scalars, _) = msm_case(301, 0);
        bases[index] = G1Affine::zero();
        assert!(aleo_accel::msm_g1(&bases, &scalars).is_none());
    }
}

thread_local! {
    static CASE: RefCell<Option<Case>> = const { RefCell::new(None) };
    static VALUES: RefCell<Vec<Fr>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn prepare_times(log: u32) {
    CASE.set(Some(msm_case(1 << log, 0)));
    VALUES.set(elements(1 << log, 5));
}

#[unsafe(no_mangle)]
pub extern "C" fn time_msm() {
    CASE.with_borrow(|case| {
        let (bases, scalars, _) = case.as_ref().unwrap();
        std::hint::black_box(aleo_accel::msm_g1(bases, scalars));
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn time_transform() {
    VALUES.with_borrow_mut(|values| {
        let root = Fr::get_root_of_unity(values.len()).unwrap();
        aleo_accel::transform(values, root, None);
    });
}
