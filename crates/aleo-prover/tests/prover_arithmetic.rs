//! Compare the accelerated native paths with direct evaluation and known group sums.
use snarkvm_algorithms::{fft::EvaluationDomain, msm::VariableBase};
use snarkvm_console::network::prelude::*;
use snarkvm_curves::bls12_377::{Fr, G1Affine, G1Projective};

#[test]
fn shared_transform_layers_match_direct_evaluation() {
    // Cross the parallel bit-reversal threshold and revisit smaller domains after larger ones.
    for log in [10, 15, 11, 14, 10] {
        let n = 1usize << log;
        let domain = EvaluationDomain::<Fr>::new(n).unwrap();
        let coeffs: Vec<_> = (0..n).map(|i| Fr::from((i * i + 1) as u64)).collect();
        let values = domain.fft(&coeffs);
        for i in [0, 1, n / 3, n - 1] {
            let x = domain.group_gen.pow([i as u64]);
            let expected = coeffs.iter().rev().fold(Fr::zero(), |sum, c| sum * x + c);
            assert_eq!(values[i], expected);
        }
        assert_eq!(domain.ifft(&values), coeffs);
    }
}

#[test]
fn weighted_buckets_match_full_points() {
    let g = G1Affine::prime_subgroup_generator().to_projective();
    let mut point = g;
    let mut scalar = Fr::from(7u64);
    let mut sum = Fr::zero();
    let mut scalars = Vec::new();
    let mut points = Vec::new();
    // Enough buckets to split a sparse level among workers, including an odd tail.
    for i in 1..=32769 {
        scalar = scalar.square() + Fr::one();
        let s = match i % 5 {
            0 => Fr::zero(),
            1 => -Fr::one(),
            _ => scalar,
        };
        points.push(point);
        point += g;
        scalars.push(s.to_bigint());
        sum += s * Fr::from(i as u64);
    }
    let bases = G1Projective::batch_normalization_into_affine(points);
    assert_eq!(VariableBase::msm(&bases, &scalars).to_affine(), (g * sum).to_affine());

    // Equal x coordinates require the projective fallback.
    let repeated = vec![bases[0]; 257];
    let ones = vec![Fr::one().to_bigint(); 257];
    assert_eq!(VariableBase::msm(&repeated, &ones).to_affine(), (g * Fr::from(257u64)).to_affine());
    let zeros = vec![Fr::zero().to_bigint(); 257];
    assert_eq!(VariableBase::msm(&repeated, &zeros), G1Projective::zero());
}
