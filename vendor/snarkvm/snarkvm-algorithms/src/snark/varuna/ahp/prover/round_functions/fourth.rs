// Copyright (c) 2019-2026 Provable Inc.
// This file is part of the snarkVM library.

// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at:

// http://www.apache.org/licenses/LICENSE-2.0

// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

use crate::{
    fft::{
        DensePolynomial,
        EvaluationDomain,
        Evaluations as EvaluationsOnDomain,
        domain::{FFTPrecomputation, IFFTPrecomputation},
    },
    polycommit::sonic_pc::{LabeledPolynomial, PolynomialInfo, PolynomialLabel},
    snark::varuna::{
        SNARKMode,
        ahp::{AHPError, AHPForR1CS, CircuitId, indexer::CircuitInfo, verifier},
        matrices::MatrixEvals,
        prover,
        witness_label,
    },
};
use snarkvm_fields::{PrimeField, batch_inversion_and_mul};
use snarkvm_utilities::timing_span;

use anyhow::Result;
use core::convert::TryInto;
use itertools::Itertools;
use rand::Rng;
use rayon::prelude::*;
use std::{borrow::Cow, collections::BTreeMap};

type Sum<F> = F;
type Lhs<F> = DensePolynomial<F>;
type Apoly<F> = LabeledPolynomial<F>;
type Bpoly<F> = LabeledPolynomial<F>;
type Gpoly<F> = LabeledPolynomial<F>;

impl<F: PrimeField, SM: SNARKMode> AHPForR1CS<F, SM> {
    /// Output the number of oracles sent by the prover in the fourth round.
    pub const fn num_fourth_round_oracles(circuits: usize) -> usize {
        circuits * 3
    }

    /// Output the degree bounds of oracles in the fourth round.
    pub fn fourth_round_polynomial_info<'a>(
        circuits: impl Iterator<Item = (CircuitId, &'a CircuitInfo)>,
    ) -> BTreeMap<PolynomialLabel, PolynomialInfo> {
        circuits
            .flat_map(|(circuit_id, info)| {
                let non_zero_a_size = EvaluationDomain::<F>::compute_size_of_domain(info.num_non_zero_a).unwrap();
                let non_zero_b_size = EvaluationDomain::<F>::compute_size_of_domain(info.num_non_zero_b).unwrap();
                let non_zero_c_size = EvaluationDomain::<F>::compute_size_of_domain(info.num_non_zero_c).unwrap();
                [
                    PolynomialInfo::new(witness_label(circuit_id, "g_a", 0), Some(non_zero_a_size - 2), None),
                    PolynomialInfo::new(witness_label(circuit_id, "g_b", 0), Some(non_zero_b_size - 2), None),
                    PolynomialInfo::new(witness_label(circuit_id, "g_c", 0), Some(non_zero_c_size - 2), None),
                ]
                .into_iter()
                .map(|info| (info.label().into(), info))
            })
            .collect()
    }

    /// Output the fourth round message and the next state.
    pub fn prover_fourth_round<'a, R: Rng>(
        second_message: &verifier::SecondMessage<F>,
        third_message: &verifier::ThirdMessage<F>,
        mut state: prover::State<'a, F, SM>,
        _r: &mut R,
    ) -> Result<(prover::FourthMessage<F>, prover::FourthOracles<F>, prover::State<'a, F, SM>), AHPError> {
        let _round_time = timing_span!("AHP::Prover::FourthRound").entered();

        let verifier::SecondMessage { alpha, .. } = second_message;
        let verifier::ThirdMessage { beta } = third_message;

        let mut pool = crate::LargeJobs::with_capacity(3 * state.circuit_specific_states.len()); // [z-stack]

        let max_non_zero_domain_size = state.max_non_zero_domain;
        let matrix_labels = ["a", "b", "c"];
        for (&circuit, state_i) in state.circuit_specific_states.iter() {
            let v_R_i_at_alpha = state_i.constraint_domain.evaluate_vanishing_polynomial(*alpha);
            let v_C_i_at_beta = state_i.variable_domain.evaluate_vanishing_polynomial(*beta);
            let v_R_i_alpha_v_C_i_beta = v_R_i_at_alpha * v_C_i_at_beta;
            let k_domains = [state_i.non_zero_a_domain, state_i.non_zero_b_domain, state_i.non_zero_c_domain];
            let ariths = [&circuit.a_arith, &circuit.b_arith, &circuit.c_arith];
            let id = circuit.id;
            // [z-stack] Compute row/column domain element tables once per circuit instead of three times.
            let shared_domains = if ariths.iter().any(|a| a.row.evaluations.is_empty()) {
                Some(std::sync::Arc::new((
                    crate::snark::varuna::matrices::domain_elements_in_parallel(&state_i.constraint_domain),
                    crate::snark::varuna::matrices::domain_elements_in_parallel(&state_i.variable_domain),
                )))
            } else {
                None
            };

            for (matrix, (matrix_label, non_zero_domain, arith)) in
                itertools::izip!(matrix_labels, k_domains, ariths).enumerate()
            {
                let shared_domains = shared_domains.clone();
                pool.add_job(move || {
                    // [z-stack] Evaluations that the circuit does not hold live as long as their job and are owned
                    // so `row_col_val` can be transformed in place without an 8 MB clone per matrix.
                    let arith = if arith.row.evaluations.is_empty() {
                        let (rows, columns) = shared_domains.as_deref().unwrap();
                        match circuit.compute_matrix_evals_with_domains(matrix, rows, columns) {
                            Ok(evals) => Cow::Owned(evals),
                            Err(error) => return (circuit, Err(error)),
                        }
                    } else {
                        Cow::Borrowed(arith)
                    };
                    let result = Self::calculate_matrix_sumcheck_witness(
                        matrix_label,
                        id,
                        state_i.constraint_domain,
                        state_i.variable_domain,
                        non_zero_domain,
                        arith,
                        *alpha,
                        *beta,
                        v_R_i_alpha_v_C_i_beta,
                        max_non_zero_domain_size,
                        &circuit.fft_precomputation,
                        &circuit.ifft_precomputation,
                    );
                    (circuit, result)
                });
            }
        }

        let mut sums = Vec::with_capacity(state.circuit_specific_states.len());
        let mut gs = BTreeMap::new();
        for ((circuit_a, results_a), (circuit_b, results_b), (circuit_c, results_c)) in
            pool.execute_all().into_iter().tuples()
        {
            assert_eq!(circuit_a, circuit_b);
            assert_eq!(circuit_a, circuit_c);
            let (sum_a, lhs_a, g_a, a_poly_a, b_poly_a) = results_a?;
            let (sum_b, lhs_b, g_b, a_poly_b, b_poly_b) = results_b?;
            let (sum_c, lhs_c, g_c, a_poly_c, b_poly_c) = results_c?;
            let matrix_sum = prover::message::MatrixSums { sum_a, sum_b, sum_c };
            sums.push(matrix_sum);
            let cs = state.circuit_specific_states.get_mut(circuit_a).unwrap();
            cs.lhs_polynomials = Some([lhs_a, lhs_b, lhs_c]);
            if let (Some(a), Some(b), Some(c)) = (a_poly_a, a_poly_b, a_poly_c) {
                cs.a_polys = Some([a, b, c]);
            }
            if let (Some(a), Some(b), Some(c)) = (b_poly_a, b_poly_b, b_poly_c) {
                cs.b_polys = Some([a, b, c]);
            }
            let matrix_gs = prover::MatrixGs { g_a, g_b, g_c };
            gs.insert(circuit_a.id, matrix_gs);
        }

        let msg = prover::FourthMessage { sums };
        let oracles = prover::FourthOracles { gs };

        assert!(oracles.matches_info(&Self::fourth_round_polynomial_info(
            state.circuit_specific_states.keys().map(|c| (c.id, &c.index_info))
        )));

        Ok((msg, oracles, state))
    }

    #[allow(clippy::too_many_arguments)]
    fn calculate_matrix_sumcheck_witness(
        label: &str,
        id: CircuitId,
        constraint_domain: EvaluationDomain<F>,
        variable_domain: EvaluationDomain<F>,
        non_zero_domain: EvaluationDomain<F>,
        arithmetization: Cow<'_, MatrixEvals<F>>,
        alpha: F,
        beta: F,
        v_R_i_alpha_v_C_i_beta: F,
        max_non_zero_domain: EvaluationDomain<F>,
        fft_precomputation: &FFTPrecomputation<F>,
        ifft_precomputation: &IFFTPrecomputation<F>,
    ) -> Result<(Sum<F>, Lhs<F>, Gpoly<F>, Option<Apoly<F>>, Option<Bpoly<F>>)> {
        let R_size_C_size = constraint_domain.size_as_field_element * variable_domain.size_as_field_element;
        let matrix_sumcheck_constants = v_R_i_alpha_v_C_i_beta * constraint_domain.size_inv * variable_domain.size_inv;

        // [z-stack] Vectorized Fr ops + fused scaled IFFTs + early drop of `row`/`col` (-32 MB transient) +
        // in-place `row_col_val` IFFT (saves 48 MB cloning).
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        let (a_poly, b_poly, f) = if crate::fft::wasm32::is_vectorized::<F, F>(non_zero_domain.size()) {
            let (mut cross_products, cp_inv_c) = crate::fft::wasm32::cross_products_unscaled(
                alpha,
                beta,
                &arithmetization.row.evaluations,
                &arithmetization.col.evaluations,
            );
            // Drop `row` and `col` immediately before allocating `b_poly`, `f`, and `lhs`.
            let row_col_val: Cow<'_, [F]> = match arithmetization {
                Cow::Owned(evals) => Cow::Owned(evals.row_col_val.evaluations),
                Cow::Borrowed(evals) => Cow::Borrowed(&evals.row_col_val.evaluations),
            };
            let b_poly = {
                let _b_poly_time = timing_span!("Computing b poly", %label).entered();
                let mut coeffs = cross_products.clone();
                crate::fft::wasm32::transform_coset(
                    &mut coeffs,
                    non_zero_domain.group_gen,
                    None,
                    Some((non_zero_domain.size_inv * R_size_C_size * cp_inv_c, None)),
                );
                DensePolynomial::from_coefficients_vec(coeffs)
            };
            let inv_c2 = {
                let _f_evals_time = timing_span!("Computing f evals on K", %label).entered();
                let coeff = matrix_sumcheck_constants * cp_inv_c.inverse().unwrap();
                crate::fft::wasm32::batch_inversion_and_mul(&mut cross_products, coeff);
                crate::fft::wasm32::mul_assign_unscaled(&mut cross_products, &row_col_val)
            };
            let f = {
                let _f_poly_time = timing_span!("Computing f poly", %label).entered();
                crate::fft::wasm32::transform_coset(
                    &mut cross_products,
                    non_zero_domain.group_gen,
                    None,
                    Some((non_zero_domain.size_inv * inv_c2, None)),
                );
                DensePolynomial::from_coefficients_vec(cross_products)
            };
            let a_poly = {
                let _a_poly_time = timing_span!("Computing a poly", %label).entered();
                let mut coeffs = row_col_val.into_owned();
                crate::fft::wasm32::transform_coset(
                    &mut coeffs,
                    non_zero_domain.group_gen,
                    None,
                    Some((non_zero_domain.size_inv * v_R_i_alpha_v_C_i_beta, None)),
                );
                DensePolynomial::from_coefficients_vec(coeffs)
            };
            (a_poly, b_poly, f)
        } else {
            let (row_on_K, col_on_K, row_col_val) =
                (&arithmetization.row, &arithmetization.col, &arithmetization.row_col_val);
            let cross_products: Vec<F> = row_on_K
                .evaluations
                .par_iter()
                .zip_eq(&col_on_K.evaluations)
                .map(|(&r, &c)| (alpha - r) * (beta - c))
                .collect();

            let mut job_pool = snarkvm_utilities::ExecutionPool::with_capacity(2);
            job_pool.add_job(|| {
                let a_poly_time = timing_span!("Computing a poly", %label).entered();
                let a_poly = {
                    let evals = row_col_val.evaluations.par_iter().map(|v| v_R_i_alpha_v_C_i_beta * v).collect();
                    EvaluationsOnDomain::from_vec_and_domain(evals, non_zero_domain)
                        .interpolate_with_pc(ifft_precomputation)
                };
                drop(a_poly_time);
                a_poly
            });

            job_pool.add_job(|| {
                let b_poly_time = timing_span!("Computing b poly", %label).entered();
                let b_poly = {
                    let evals: Vec<F> = cross_products.par_iter().map(|&cp| R_size_C_size * cp).collect();
                    EvaluationsOnDomain::from_vec_and_domain(evals, non_zero_domain)
                        .interpolate_with_pc(ifft_precomputation)
                };
                drop(b_poly_time);
                b_poly
            });
            let [a_poly, b_poly]: [_; 2] = job_pool.execute_all().try_into().unwrap();

            let f_evals_time = timing_span!("Computing f evals on K", %label).entered();
            let mut inverses = cross_products;
            batch_inversion_and_mul(&mut inverses, &matrix_sumcheck_constants);
            inverses.par_iter_mut().zip_eq(&row_col_val.evaluations).for_each(|(inv, v)| *inv *= v);
            let f_evals_on_K = inverses;
            drop(f_evals_time);

            let f_poly_time = timing_span!("Computing f poly", %label).entered();
            let f = EvaluationsOnDomain::from_vec_and_domain(f_evals_on_K, non_zero_domain)
                .interpolate_with_pc(ifft_precomputation);
            drop(f_poly_time);
            (a_poly, b_poly, f)
        };

        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        let (a_poly, b_poly, f) = {
            let (row_on_K, col_on_K, row_col_val) =
                (&arithmetization.row, &arithmetization.col, &arithmetization.row_col_val);
            // Precompute (alpha - row[i]) * (beta - col[i]) once and reuse for both b_poly
            // evals and f inverses, saving K redundant field multiplications per
            // matrix.
            let cross_products: Vec<F> = row_on_K
                .evaluations
                .par_iter()
                .zip_eq(&col_on_K.evaluations)
                .map(|(&r, &c)| (alpha - r) * (beta - c))
                .collect();

            let mut job_pool = snarkvm_utilities::ExecutionPool::with_capacity(2);
            job_pool.add_job(|| {
                let a_poly_time = timing_span!("Computing a poly", %label).entered();
                let a_poly = {
                    let evals = row_col_val.evaluations.par_iter().map(|v| v_R_i_alpha_v_C_i_beta * v).collect();
                    EvaluationsOnDomain::from_vec_and_domain(evals, non_zero_domain)
                        .interpolate_with_pc(ifft_precomputation)
                };
                drop(a_poly_time);
                a_poly
            });

            job_pool.add_job(|| {
                let b_poly_time = timing_span!("Computing b poly", %label).entered();
                let b_poly = {
                    let evals: Vec<F> = cross_products.par_iter().map(|&cp| R_size_C_size * cp).collect();
                    EvaluationsOnDomain::from_vec_and_domain(evals, non_zero_domain)
                        .interpolate_with_pc(ifft_precomputation)
                };
                drop(b_poly_time);
                b_poly
            });
            let [a_poly, b_poly]: [_; 2] = job_pool.execute_all().try_into().unwrap();

            let f_evals_time = timing_span!("Computing f evals on K", %label).entered();
            let mut inverses = cross_products;
            batch_inversion_and_mul(&mut inverses, &matrix_sumcheck_constants);
            inverses.par_iter_mut().zip_eq(&row_col_val.evaluations).for_each(|(inv, v)| *inv *= v);
            let f_evals_on_K = inverses;
            drop(f_evals_time);

            let f_poly_time = timing_span!("Computing f poly", %label).entered();
            let f = EvaluationsOnDomain::from_vec_and_domain(f_evals_on_K, non_zero_domain)
                .interpolate_with_pc(ifft_precomputation);
            drop(f_poly_time);
            (a_poly, b_poly, f)
        };
        let g = DensePolynomial::from_coefficients_slice(&f.coeffs[1..]);
        let f_at_zero = f.coeffs[0];
        // `b * f = a` on the domain for any `alpha` and `beta`: where
        // `(alpha - row) * (beta - col)` is zero, batch inversion leaves `f` zero, and
        // `v_R_i(alpha) * v_C_i(beta)` is zero, so `a` is zero too. `lhs` is
        // `(a - b * f) / v_K_i * (K_i.size() / K.size())`. The scale is negated
        // because the helper returns the quotient of `b * f - a`. The combiners are
        // applied in the fifth round.
        // [z-stack] On wasm32/low-memory, consume `b_poly` in place and drop `a_poly`/`b_poly` immediately;
        // `varuna::prove_batch` reconstructs their single combined `matrix_sumcheck_ab` polynomial at opening
        // time after `FifthRound` drops `lhs_polynomials`, saving ~144 MiB of peak linear memory.
        #[cfg(any(target_arch = "wasm32", feature = "low-memory"))]
        let (lhs, a_poly_opt, b_poly_opt) = {
            let lhs = non_zero_domain.divide_product_by_vanishing_poly(
                Cow::Owned(b_poly),
                Cow::Owned(f),
                &a_poly,
                -(non_zero_domain.size_as_field_element * max_non_zero_domain.size_inv),
                fft_precomputation,
                ifft_precomputation,
            )?;
            (lhs, None, None)
        };
        #[cfg(not(any(target_arch = "wasm32", feature = "low-memory")))]
        let (lhs, a_poly_opt, b_poly_opt) = {
            let lhs = non_zero_domain.divide_product_by_vanishing_poly(
                Cow::Borrowed(&b_poly),
                Cow::Owned(f),
                &a_poly,
                -(non_zero_domain.size_as_field_element * max_non_zero_domain.size_inv),
                fft_precomputation,
                ifft_precomputation,
            )?;
            let a_poly = LabeledPolynomial::new(format!("circuit_{id}_a_poly_{label}"), a_poly, None, None);
            let b_poly = LabeledPolynomial::new(format!("circuit_{id}_b_poly_{label}"), b_poly, None, None);
            (lhs, Some(a_poly), Some(b_poly))
        };

        let g_label = format!("g_{label}");
        let g = LabeledPolynomial::new(witness_label(id, &g_label, 0), g, Some(non_zero_domain.size() - 2), None);

        assert!(lhs.degree() <= non_zero_domain.size() - 2);
        assert!(g.degree() <= non_zero_domain.size() - 2);
        Ok((f_at_zero, lhs, g, a_poly_opt, b_poly_opt))
    }
}
