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

/// Checks a multi-scalar multiplication over multiples of the generator. Kind 0 has distinct bases and full-size
/// scalars; kind 1 mostly 0, 1 and -1; in kind 2 all bases are equal, so that every addition is a doubling.
#[unsafe(no_mangle)]
pub extern "C" fn check_msm(count: u32, kind: u32) {
    let (bases, scalars, expected) = msm_case(count as usize, kind);
    let sum = aleo_accel::msm_g1(&bases, &scalars).expect("too few terms");
    assert_eq!(sum.to_affine(), expected);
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
    let (mut bases, scalars, _) = msm_case(300, 0);
    bases[7] = G1Affine::zero();
    assert!(aleo_accel::msm_g1(&bases, &scalars).is_none());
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
