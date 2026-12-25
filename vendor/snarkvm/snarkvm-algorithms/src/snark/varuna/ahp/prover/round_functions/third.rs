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
        Evaluations,
        domain::{FFTPrecomputation, IFFTPrecomputation},
    },
    polycommit::sonic_pc::{LabeledPolynomial, PolynomialInfo, PolynomialLabel},
    snark::varuna::{
        AHPError,
        SNARKMode,
        VarunaVersion,
        ahp::{
            AHPForR1CS,
            indexer::{Circuit, CircuitId},
            verifier,
        },
        matrices::MatrixOnDomain,
        prover::{self, MatrixSums, ThirdMessage},
        selectors::apply_randomized_selector,
        verifier::select_third_round_challenges,
    },
};
use snarkvm_fields::PrimeField;
use snarkvm_utilities::{ExecutionPool, cfg_iter_mut, timing_span};

use anyhow::{Result, ensure};
use itertools::Itertools;
use rand::Rng;
use std::{borrow::Cow, collections::BTreeMap};

use rayon::prelude::*;

struct LinevalInstance<F: PrimeField> {
    h_1_i: DensePolynomial<F>,
    xg_1_i: DensePolynomial<F>,
    sum: F,
}

impl<F: PrimeField, SM: SNARKMode> AHPForR1CS<F, SM> {
    /// Output the number of oracles sent by the prover in the third round.
    pub const fn num_third_round_oracles() -> usize {
        2
    }

    /// Output the degree bounds of oracles in the first round.
    pub fn third_round_polynomial_info(variable_domain_size: usize) -> BTreeMap<PolynomialLabel, PolynomialInfo> {
        [
            PolynomialInfo::new("g_1".into(), Some(variable_domain_size - 2), Self::zk_bound()),
            PolynomialInfo::new("h_1".into(), None, None),
        ]
        .into_iter()
        .map(|info| (info.label().into(), info))
        .collect()
    }

    /// Output the third round message and the next state.
    pub fn prover_third_round<'a, R: Rng>(
        verifier_first_message: &verifier::FirstMessage<F>,
        verifier_second_message: &verifier::SecondMessage<F>,
        verifier_prepare_third_message: &Option<verifier::PrepareThirdMessage<F>>,
        mut state: prover::State<'a, F, SM>,
        _r: &mut R,
        varuna_version: VarunaVersion,
    ) -> Result<(Option<prover::ThirdMessage<F>>, prover::ThirdOracles<F>, prover::State<'a, F, SM>), AHPError> {
        let _round_time = timing_span!("AHP::Prover::ThirdRound").entered();

        let zk_bound = Self::zk_bound();

        let max_variable_domain = state.max_variable_domain;

        // Choose challenges based on the proof system version.
        let (alpha, third_round_batch_combiners, eta_a, eta_b, eta_c) = select_third_round_challenges(
            verifier_first_message,
            verifier_second_message,
            verifier_prepare_third_message.as_ref(),
            varuna_version,
        )
        .map_err(AHPError::AnyhowError)?;

        let (h_1, x_g_1_sum, msg) = if matches!(varuna_version, VarunaVersion::V2 | VarunaVersion::V3)
            && state.circuit_specific_states.values().all(|s| s.m_at_alpha_evals.is_some())
        {
            Self::calculate_lineval_sumcheck_witness_deferred(
                &mut state,
                &third_round_batch_combiners,
                &eta_a,
                &eta_b,
                &eta_c,
            )?
        } else {
            // [z-stack] Later versions computed what these are for in the round before.
            let assignments = match varuna_version {
                VarunaVersion::V1 => Self::calculate_assignments(&mut state)?,
                VarunaVersion::V2 | VarunaVersion::V3 => {
                    state.circuit_specific_states.keys().map(|circuit| (circuit.id, vec![])).collect()
                }
            };
            for cs in state.circuit_specific_states.values_mut() {
                cs.z_evals = None;
            }
            let matrices = Self::matrices(&state); // [z-stack]

            Self::calculate_lineval_sumcheck_witness(
                &mut state,
                &third_round_batch_combiners,
                assignments,
                matrices,
                &alpha,
                &eta_a,
                &eta_b,
                &eta_c,
                varuna_version,
            )?
        };

        #[cfg(debug_assertions)]
        {
            let mut sumcheck_lhs = h_1.mul_by_vanishing_poly(max_variable_domain);
            sumcheck_lhs += &x_g_1_sum;
            debug_assert!(
                sumcheck_lhs.evaluate_over_domain_by_ref(max_variable_domain).evaluations.into_iter().sum::<F>()
                    == msg.sum(&third_round_batch_combiners, eta_a, eta_b, eta_c)
            );
        }

        // Send the assigned matrix sums to the verifier only in VarunaVersion::V1.
        let msg = match varuna_version {
            VarunaVersion::V1 => Some(msg),
            VarunaVersion::V2 | VarunaVersion::V3 => None,
        };

        let g_1 = DensePolynomial::from_coefficients_slice(x_g_1_sum.coeffs.get(1..).unwrap_or_default()); // [z-stack] It can be zero.

        drop(x_g_1_sum); // Be assured we don't use x_g_1_sum anymore

        assert!(g_1.degree() <= max_variable_domain.size() - 2);
        assert!(h_1.degree() <= 2 * max_variable_domain.size() + 2 * zk_bound.unwrap_or(0) - 2);

        let oracles = prover::ThirdOracles {
            g_1: LabeledPolynomial::new("g_1", g_1, max_variable_domain.size() - 2, zk_bound),
            h_1: LabeledPolynomial::new("h_1", h_1, None, None),
        };
        assert!(oracles.matches_info(&Self::third_round_polynomial_info(state.max_variable_domain.size())));

        Ok((msg, oracles, state))
    }

    /// [z-stack] Combines the three matrices by `eta_{a,b,c}` and all instances of each circuit by their
    /// `instance_combiners` before multiplying, then computes the quotient `h_1` and remainder `xg_1` with size-`n`
    /// transforms instead of three size-`2n` products per instance.
    fn calculate_lineval_sumcheck_witness_deferred(
        state: &mut prover::State<F, SM>,
        third_round_batch_combiners: &BTreeMap<CircuitId, verifier::BatchCombiners<F>>,
        eta_a: &F,
        eta_b: &F,
        eta_c: &F,
    ) -> Result<(DensePolynomial<F>, DensePolynomial<F>, ThirdMessage<F>)> {
        let max_variable_domain = state.max_variable_domain;
        let first_round_oracles = state.first_round_oracles.as_ref().unwrap();

        ensure!(
            state.circuit_specific_states.len() == third_round_batch_combiners.len(),
            "[calculate Lineval Sumcheck Witness] Expected {} circuit specific states, but {} were provided.",
            third_round_batch_combiners.len(),
            state.circuit_specific_states.len()
        );

        let mut sums = Vec::with_capacity(state.circuit_specific_states.len());
        let mut h_1_sum = DensePolynomial::zero();
        let mut xg_1_sum = DensePolynomial::zero();

        for ((circuit, circuit_specific_state), batch_combiner) in
            state.circuit_specific_states.iter_mut().zip_eq(third_round_batch_combiners.values())
        {
            let variable_domain = circuit_specific_state.variable_domain;
            let input_domain = circuit_specific_state.input_domain;
            let [m_a, m_b, m_c] = circuit_specific_state
                .m_at_alpha_evals
                .take()
                .ok_or_else(|| anyhow::anyhow!("Expected m_at_alpha_evals"))?;
            let z_evals_list = circuit_specific_state
                .z_evals
                .take()
                .ok_or_else(|| anyhow::anyhow!("Expected z_evals"))?;
            sums.push(circuit_specific_state.prepared_matrix_sums.take().unwrap_or_default());

            let multiplier = if variable_domain.size == max_variable_domain.size {
                batch_combiner.circuit_combiner
            } else {
                batch_combiner.circuit_combiner
                    * variable_domain.size_as_field_element
                    * max_variable_domain.size_inv
            };
            let (wa, wb, wc) = (multiplier * eta_a, multiplier * eta_b, multiplier * eta_c);

            // Combine M_a, M_b, M_c on variable_domain into one vector of evaluations.
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            let mut m_comb_evals: Vec<F> = if crate::fft::wasm32::is_fr::<F>() && m_a.len() >= 64 {
                crate::fft::wasm32::lincomb3(&m_a, &m_b, &m_c, wa, wb, wc)
            } else {
                m_a.par_iter().zip_eq(&m_b).zip_eq(&m_c).map(|((&a, &b), &c)| wa * a + wb * b + wc * c).collect()
            };
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            let mut m_comb_evals: Vec<F> = m_a
                .par_iter()
                .zip_eq(&m_b)
                .zip_eq(&m_c)
                .map(|((&a, &b), &c)| wa * a + wb * b + wc * c)
                .collect();
            drop((m_a, m_b, m_c));

            // Combine instances on variable_domain (evaluation form) and in coefficient form.
            let instance_combiners = &batch_combiner.instance_combiners;
            let mut z_evals_iter = z_evals_list.into_iter().zip_eq(instance_combiners);
            let (mut z_comb_evals, first_ic) =
                z_evals_iter.next().ok_or_else(|| anyhow::anyhow!("Expected at least one instance"))?;
            if !first_ic.is_one() {
                z_comb_evals.par_chunks_mut(1024).for_each(|c| c.iter_mut().for_each(|v| *v *= *first_ic));
            }
            for (z_evals_j, &ic) in z_evals_iter {
                if ic.is_one() {
                    z_comb_evals
                        .par_chunks_mut(1024)
                        .zip_eq(z_evals_j.par_chunks(1024))
                        .for_each(|(acc, src)| acc.iter_mut().zip(src).for_each(|(a, b)| *a += b));
                } else if !ic.is_zero() {
                    z_comb_evals
                        .par_chunks_mut(1024)
                        .zip_eq(z_evals_j.par_chunks(1024))
                        .for_each(|(acc, src)| acc.iter_mut().zip(src).for_each(|(a, b)| *a += ic * b));
                }
            }

            let w_polys = &first_round_oracles.batches[&circuit.id];
            let x_polys = &circuit_specific_state.x_polys;
            let mut z_comb_poly = DensePolynomial::zero();
            for ((w_poly, x_poly), &ic) in w_polys.iter().zip_eq(x_polys).zip_eq(instance_combiners) {
                let mut z_j = w_poly.0.polynomial().as_dense().unwrap().mul_by_vanishing_poly(input_domain);
                z_j += x_poly;
                if ic.is_one() {
                    z_comb_poly += &z_j;
                } else if !ic.is_zero() {
                    z_comb_poly += (ic, &z_j);
                }
            }

            // Write M_comb * Z_comb = L + X^n * H = H * (X^n - 1) + (L + H).
            // Its remainder modulo X^n - 1 is L + H, whose evaluations on C_i are M_comb(h) * Z_comb(h).
            let mut xg_evals = z_comb_evals;
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            if crate::fft::wasm32::is_vectorized::<F, F>(variable_domain.size()) {
                let inv_c = crate::fft::wasm32::mul_assign_unscaled(&mut xg_evals, &m_comb_evals);
                crate::fft::wasm32::transform_coset(
                    &mut xg_evals,
                    variable_domain.group_gen,
                    None,
                    Some((variable_domain.size_inv * inv_c, None)),
                );
            } else {
                xg_evals
                    .par_chunks_mut(1024)
                    .zip_eq(m_comb_evals.par_chunks(1024))
                    .for_each(|(z, m)| z.iter_mut().zip(m).for_each(|(a, b)| *a *= b));
                variable_domain.in_order_ifft_in_place_with_pc(&mut xg_evals, &circuit.ifft_precomputation);
            }
            #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
            {
                xg_evals
                    .par_chunks_mut(1024)
                    .zip_eq(m_comb_evals.par_chunks(1024))
                    .for_each(|(z, m)| z.iter_mut().zip(m).for_each(|(a, b)| *a *= b));
                variable_domain.in_order_ifft_in_place_with_pc(&mut xg_evals, &circuit.ifft_precomputation);
            }
            let xg_1_i = DensePolynomial::from_coefficients_vec(xg_evals);

            // Compute H = (M_comb * Z_comb - (L + H)) / (X^n - 1) via size-n coset transforms.
            variable_domain.in_order_ifft_in_place_with_pc(&mut m_comb_evals, &circuit.ifft_precomputation);
            let m_comb_poly = DensePolynomial::from_coefficients_vec(m_comb_evals);
            let h_1_i = variable_domain.divide_product_by_vanishing_poly(
                Cow::Owned(m_comb_poly),
                Cow::Owned(z_comb_poly),
                &xg_1_i,
                F::one(),
                &circuit.fft_precomputation,
                &circuit.ifft_precomputation,
            )?;

            let updated_xg_1_i = if variable_domain.size == max_variable_domain.size {
                xg_1_i
            } else {
                let m = variable_domain.size();
                let n = max_variable_domain.size();
                ensure!(
                    m > 0 && m <= n && n.is_multiple_of(m),
                    "[Returning remainder witness] Source domain {m} does not divide target domain {n}"
                );
                ensure!(
                    xg_1_i.coeffs.len() <= m,
                    "[Returning remainder witness] Remainder has {} coefficients, expected at most {m}",
                    xg_1_i.coeffs.len()
                );
                let mut coeffs = vec![F::zero(); n];
                for block in coeffs.chunks_exact_mut(m) {
                    block[..xg_1_i.coeffs.len()].copy_from_slice(&xg_1_i.coeffs);
                }
                DensePolynomial::from_coefficients_vec(coeffs)
            };

            h_1_sum += &h_1_i;
            xg_1_sum += &updated_xg_1_i;
        }

        let mask_poly = first_round_oracles.mask_poly.as_ref();
        assert_eq!(SM::ZK, mask_poly.is_some());
        assert_eq!(!SM::ZK, mask_poly.is_none());
        let mask_poly = &mask_poly.map_or(DensePolynomial::zero(), |p| p.polynomial().into_dense());
        let (mut h_1_mask, mut xg_1_mask) = mask_poly.divide_by_vanishing_poly(max_variable_domain).unwrap();
        h_1_sum += &core::mem::take(&mut h_1_mask);
        xg_1_sum += &core::mem::take(&mut xg_1_mask);

        Ok((h_1_sum, xg_1_sum, ThirdMessage { sums }))
    }

    #[allow(clippy::too_many_arguments)]
    fn calculate_lineval_sumcheck_witness(
        state: &mut prover::State<F, SM>,
        third_round_batch_combiners: &BTreeMap<CircuitId, verifier::BatchCombiners<F>>,
        assignments: BTreeMap<CircuitId, Vec<DensePolynomial<F>>>,
        matrices: BTreeMap<CircuitId, BTreeMap<&'static str, MatrixOnDomain<'_, F>>>,
        alpha: &F,
        eta_a: &F,
        eta_b: &F,
        eta_c: &F,
        varuna_version: VarunaVersion,
    ) -> Result<(DensePolynomial<F>, DensePolynomial<F>, ThirdMessage<F>)> {
        let num_instances = third_round_batch_combiners.values().map(|c| c.instance_combiners.len()).collect_vec();
        let total_instances = num_instances.iter().sum::<usize>();
        let max_variable_domain = &state.max_variable_domain;
        let matrix_labels = ["a", "b", "c"];
        let matrix_combiners = [*eta_a, *eta_b, *eta_c];

        // Compute lineval sumcheck witnesses
        let mut job_pool = ExecutionPool::with_capacity(total_instances * 3);
        // Iterate for each circuit in the batch.
        ensure!(
            state.circuit_specific_states.len() == third_round_batch_combiners.len(),
            "[calculate Lineval Sumcheck Witness] Expected {} circuit specific states, but {} were provided.",
            third_round_batch_combiners.len(),
            state.circuit_specific_states.len()
        );
        ensure!(
            state.circuit_specific_states.len() == assignments.len(),
            "[calculate Lineval Sumcheck Witness] Expected {} assignments, but {} were provided.",
            assignments.len(),
            state.circuit_specific_states.len()
        );
        ensure!(
            state.circuit_specific_states.len() == matrices.len(),
            "[calculate Lineval Sumcheck Witness] Expected {} matrices, but {} were provided.",
            matrices.len(),
            state.circuit_specific_states.len()
        );
        for ((((circuit, circuit_specific_state), batch_combiner), assignments_i), matrices_i) in state
            .circuit_specific_states
            .iter_mut()
            .zip_eq(third_round_batch_combiners.values())
            .zip_eq(assignments.values())
            .zip_eq(matrices.values())
        {
            let circuit_combiner = batch_combiner.circuit_combiner;
            let instance_combiners = &batch_combiner.instance_combiners;
            let constraint_domain = &circuit_specific_state.constraint_domain;
            let variable_domain = &circuit_specific_state.variable_domain;
            let fft_precomputation = &circuit.fft_precomputation;
            let ifft_precomputation = &circuit.ifft_precomputation;

            // Iterate for each instance in the batch.
            for (instance, instance_combiner) in instance_combiners.iter().enumerate() {
                let assignment = assignments_i.get(instance);
                // Destructure the optional z_m_at_alpha_polys to a vector of optional
                // DensePolynomials.
                let z_m_at_alpha_for_circuit = match &mut circuit_specific_state.z_m_at_alpha_polys {
                    Some(z_m_at_alpha) => {
                        ensure!(z_m_at_alpha.len() > 0);
                        let Some([z_a_at_alpha, z_b_at_alpha, z_c_at_alpha]) = z_m_at_alpha.pop_front() else {
                            anyhow::bail!("Expected z_m_at_alpha_polys to contain sufficient elements.")
                        };
                        [Some(z_a_at_alpha), Some(z_b_at_alpha), Some(z_c_at_alpha)]
                    }
                    None => [None, None, None],
                };
                // Iterate for each R1CS matrix corresponding to the circuit and instance.
                for (label, matrix_combiner, z_m_at_alpha) in
                    itertools::izip!(matrix_labels, matrix_combiners, z_m_at_alpha_for_circuit)
                {
                    let matrix = &matrices_i[label];
                    let combiner = circuit_combiner * instance_combiner * matrix_combiner;
                    job_pool.add_job(move || match varuna_version {
                        VarunaVersion::V1 => {
                            let l_at_alpha = constraint_domain.evaluate_all_lagrange_coefficients(*alpha);
                            let assignment = assignment.ok_or_else(|| anyhow::anyhow!("Expected an assignment"))?;
                            let z_m_at_alpha = Self::calculate_lineval_sumcheck_instance_witness(
                                label,
                                Self::extend_matrix_at_alpha(
                                    Self::matrix_at_alpha(&l_at_alpha, variable_domain, matrix)?,
                                    variable_domain,
                                    fft_precomputation,
                                    ifft_precomputation,
                                )?,
                                variable_domain,
                                ifft_precomputation,
                                &Self::assignment_evals(assignment, variable_domain, fft_precomputation)?,
                            )?;
                            Self::calculate_lineval_sumcheck_instance_witness_polys(
                                label,
                                variable_domain,
                                max_variable_domain,
                                combiner,
                                Some(z_m_at_alpha),
                            )
                        }
                        VarunaVersion::V2 | VarunaVersion::V3 => {
                            Self::calculate_lineval_sumcheck_instance_witness_polys(
                                label,
                                variable_domain,
                                max_variable_domain,
                                combiner,
                                z_m_at_alpha,
                            )
                        }
                    });
                }
            }
        }

        let mut sums = num_instances.iter().map(|n| Vec::with_capacity(*n)).collect_vec();
        let mut h_1_sum = DensePolynomial::zero();
        let mut xg_1_sum = DensePolynomial::zero();
        let mut circuit_index = 0;
        let mut instances_seen = 0;
        for (i, (lineval_a, lineval_b, lineval_c)) in
            job_pool.execute_all().into_iter().collect::<Result<Vec<_>>>()?.into_iter().tuples().enumerate()
        {
            h_1_sum += &lineval_a.h_1_i;
            h_1_sum += &lineval_b.h_1_i;
            h_1_sum += &lineval_c.h_1_i;
            xg_1_sum += &lineval_a.xg_1_i;
            xg_1_sum += &lineval_b.xg_1_i;
            xg_1_sum += &lineval_c.xg_1_i;
            sums[circuit_index].push(MatrixSums { sum_a: lineval_a.sum, sum_b: lineval_b.sum, sum_c: lineval_c.sum });
            if 1 + i - instances_seen == num_instances[circuit_index] {
                instances_seen += num_instances[circuit_index];
                circuit_index += 1;
            }
        }

        let mask_poly = state.first_round_oracles.as_ref().unwrap().mask_poly.as_ref();
        assert_eq!(SM::ZK, mask_poly.is_some());
        assert_eq!(!SM::ZK, mask_poly.is_none());
        let mask_poly = &mask_poly.map_or(DensePolynomial::zero(), |p| p.polynomial().into_dense());
        let (mut h_1_mask, mut xg_1_mask) = mask_poly.divide_by_vanishing_poly(*max_variable_domain).unwrap();
        h_1_sum += &core::mem::take(&mut h_1_mask);
        xg_1_sum += &core::mem::take(&mut xg_1_mask);

        let msg = ThirdMessage { sums };

        Ok((h_1_sum, xg_1_sum, msg))
    }

    pub(in crate::snark::varuna) fn calculate_assignments(
        state: &mut prover::State<F, SM>,
    ) -> Result<BTreeMap<CircuitId, Vec<DensePolynomial<F>>>> {
        let assignments_time = timing_span!("Calculate assignments").entered();
        let assignments: BTreeMap<_, _> = state
            .circuit_specific_states
            .iter()
            .zip_eq(state.first_round_oracles.as_ref().unwrap().batches.values())
            .map(|((circuit, circuit_specific_state), w_polys)| {
                let x_polys = &circuit_specific_state.x_polys;
                let input_domain = &circuit_specific_state.input_domain;
                let assignments_i: Vec<_> = w_polys
                    .iter()
                    .zip_eq(x_polys)
                    .enumerate()
                    .map(|(j, (w_poly, x_poly))| {
                        let z_time = timing_span!("Compute z poly", circuit = %circuit.id, index = j).entered();

                        let mut assignment =
                            w_poly.0.polynomial().as_dense().unwrap().mul_by_vanishing_poly(*input_domain);
                        // [z-stack] Upstream adds the coefficients up to the length of the first, which is 0 without a witness.
                        assignment += x_poly;
                        drop(z_time);
                        // j may not be used if the timer feature is disabled.
                        #[allow(unused_variables)]
                        let _ = j;
                        // return the assignment
                        assignment
                    })
                    .collect();
                (circuit.id, assignments_i)
            })
            .collect();
        drop(assignments_time);
        Ok(assignments)
    }

    /// [z-stack] The matrices of each circuit by label, with the domain of its public inputs. Upstream transposes them.
    pub(in crate::snark::varuna) fn matrices<'a>(
        state: &prover::State<'a, F, SM>,
    ) -> BTreeMap<CircuitId, BTreeMap<&'static str, MatrixOnDomain<'a, F>>> {
        let matrices = |(circuit, state): (&&'a Circuit<F, SM>, &prover::CircuitSpecificState<F>)| {
            let circuit: &'a Circuit<F, SM> = circuit;
            let of = |matrix| MatrixOnDomain { matrix, input_domain: state.input_domain };
            (circuit.id, BTreeMap::from([("a", of(&circuit.a)), ("b", of(&circuit.b)), ("c", of(&circuit.c))]))
        };
        state.circuit_specific_states.iter().map(matrices).collect()
    }

    /// [z-stack] The domain for products of two polynomials over the variable domain.
    fn product_domain(variable_domain: &EvaluationDomain<F>) -> Result<EvaluationDomain<F>> {
        EvaluationDomain::new(2 * variable_domain.size()).ok_or_else(|| anyhow::anyhow!("The circuit is too large"))
    }

    /// [z-stack] The assignment over the domain for products, which upstream computes again for each matrix.
    pub(in crate::snark::varuna) fn assignment_evals(
        assignment: &DensePolynomial<F>,
        variable_domain: &EvaluationDomain<F>,
        fft_precomputation: &FFTPrecomputation<F>,
    ) -> Result<Vec<F>> {
        ensure!(assignment.coeffs.len() <= variable_domain.size(), "The assignment exceeds its domain");
        let domain = Self::product_domain(variable_domain)?;
        let mut evals = Vec::with_capacity(domain.size());
        evals.extend_from_slice(&assignment.coeffs);
        evals.resize(domain.size(), F::zero());
        domain.out_order_fft_in_place_with_pc(&mut evals, fft_precomputation);
        Ok(evals)
    }

    /// [z-stack] The first half of what upstream has in one function with the next, so that matrices can be done together.
    pub(in crate::snark::varuna) fn matrix_at_alpha(
        l_at_alpha: &[F],
        variable_domain: &EvaluationDomain<F>,
        matrix: &MatrixOnDomain<'_, F>,
    ) -> Result<Vec<F>> {
        // Let C = variable_domain
        // Let R = constraint_domain
        // Let K = non_zero_domain
        // Let L^S_t(X) = Lagrange polynomial evaluating to 1 on S when any X∈S==t

        // Compute for each c∈C: M(α,c) = \sum_{κ∈K} val(κ)·L^R_row(κ)(α)·L^C_col(κ)(c)
        // [z-stack] We do this by scattering the sparse matrix M, where upstream iterates over its transpose
        // Instead of calculating L^C_col(κ)(c), we add val(k)*L^R_row(α) where we know
        // L^C_col(k)(X) will be 1
        let _m_at_alpha_evals_time = timing_span!("Compute m_at_alpha_evals").entered();
        let mut m_at_alpha_evals = vec![F::zero(); variable_domain.size()];
        for (row, l_at_alpha) in matrix.matrix.iter().zip(l_at_alpha) {
            for (val, column) in row {
                let term = if val.is_one() { *l_at_alpha } else { *val * l_at_alpha };
                m_at_alpha_evals[variable_domain.reindex_by_subdomain(&matrix.input_domain, *column)?] += term;
            }
        }
        Ok(m_at_alpha_evals)
    }

    /// [z-stack] What [`Self::matrix_at_alpha`] returns, over the domain for products.
    pub(in crate::snark::varuna) fn extend_matrix_at_alpha(
        m_at_alpha_evals: Vec<F>,
        variable_domain: &EvaluationDomain<F>,
        fft_precomputation: &FFTPrecomputation<F>,
        ifft_precomputation: &IFFTPrecomputation<F>,
    ) -> Result<Vec<F>> {
        let domain = Self::product_domain(variable_domain)?;
        let mut evals = Evaluations::from_vec_and_domain(m_at_alpha_evals, *variable_domain)
            .interpolate_with_pc(ifft_precomputation)
            .coeffs;
        evals.resize(domain.size(), F::zero());
        domain.out_order_fft_in_place_with_pc(&mut evals, fft_precomputation);
        Ok(evals)
    }

    /// [z-stack] Takes what [`Self::extend_matrix_at_alpha`] and [`Self::assignment_evals`] return.
    pub(in crate::snark::varuna) fn calculate_lineval_sumcheck_instance_witness(
        matrix_label: &str,
        mut product: Vec<F>,
        variable_domain: &EvaluationDomain<F>,
        ifft_precomputation: &IFFTPrecomputation<F>,
        assignment_evals: &[F],
    ) -> Result<DensePolynomial<F>> {
        let _z_m_at_alpha_time = timing_span!("Compute z_m_at_alpha", matrix = %matrix_label).entered();
        let domain = Self::product_domain(variable_domain)?;
        cfg_iter_mut!(product, 1_000).zip_eq(assignment_evals).for_each(|(a, b)| *a *= b);
        domain.out_order_ifft_in_place_with_pc(&mut product, ifft_precomputation);
        Ok(DensePolynomial::from_coefficients_vec(product))
    }

    fn calculate_lineval_sumcheck_instance_witness_polys(
        matrix_label: &str,
        variable_domain: &EvaluationDomain<F>,
        max_variable_domain: &EvaluationDomain<F>,
        combiner: F,
        z_m_at_alpha: Option<DensePolynomial<F>>,
    ) -> Result<LinevalInstance<F>> {
        let mut z_m_at_alpha = z_m_at_alpha.ok_or(anyhow::anyhow!(format!("Expected z_{matrix_label}_at_alpha")))?;
        // sum_{h in H} f(h) = n*(c_0 + c_n) for deg(p) < 2n, where c_0 and c_n are the
        // coeffs of f at degree 0 and n, resp. and in [0, 2n-2] only k=0 and
        // k=n are multiples of n. Avoids an O(n log n) FFT.
        let n = variable_domain.size_as_field_element;
        let c_0 = z_m_at_alpha.coeffs.first().copied().unwrap_or_default();
        let c_n = z_m_at_alpha.coeffs.get(variable_domain.size()).copied().unwrap_or_default();
        let sum = n * (c_0 + c_n);

        let (h_1_i, xg_1_i) =
            apply_randomized_selector(&mut z_m_at_alpha, combiner, max_variable_domain, variable_domain, true)?;
        let xg_1_i = xg_1_i.ok_or(anyhow::anyhow!("Expected remainder when applying selector."))?;

        Ok(LinevalInstance { h_1_i, xg_1_i, sum })
    }
}
