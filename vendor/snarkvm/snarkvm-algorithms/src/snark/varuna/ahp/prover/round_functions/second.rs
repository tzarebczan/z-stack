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

use std::{borrow::Cow, collections::BTreeMap};

use crate::{
    fft::{DensePolynomial, EvaluationDomain, Evaluations as EvaluationsOnDomain},
    polycommit::sonic_pc::{LabeledPolynomial, PolynomialInfo, PolynomialLabel},
    snark::varuna::{
        Circuit,
        CircuitId,
        SNARKMode,
        ahp::{AHPForR1CS, verifier},
        prover,
        witness_label,
    },
};
use anyhow::{Result, ensure};
use rand::Rng;
use snarkvm_fields::PrimeField;
use snarkvm_utilities::{cfg_into_iter, cfg_iter, cfg_reduce, timing_span};

use rayon::prelude::*;

impl<F: PrimeField, SM: SNARKMode> AHPForR1CS<F, SM> {
    /// Output the number of oracles sent by the prover in the second round.
    pub const fn num_second_round_oracles() -> usize {
        1
    }

    /// Output the degree bounds of oracles in the second round.
    pub fn second_round_polynomial_info() -> BTreeMap<PolynomialLabel, PolynomialInfo> {
        [PolynomialInfo::new("h_0".into(), None, None)].into_iter().map(|info| (info.label().into(), info)).collect()
    }

    /// Output the second round message and the next state.
    pub fn prover_second_round<'a, R: Rng>(
        verifier_message: &verifier::FirstMessage<F>,
        mut state: prover::State<'a, F, SM>,
        _r: &mut R,
    ) -> Result<(prover::SecondOracles<F>, prover::State<'a, F, SM>)> {
        let _round_time = timing_span!("AHP::Prover::SecondRound").entered();

        let zk_bound = Self::zk_bound();

        let max_constraint_domain = state.max_constraint_domain;

        let verifier::FirstMessage { first_round_batch_combiners, .. } = verifier_message;

        let h_0 = Self::calculate_rowcheck_witness(&mut state, first_round_batch_combiners)?;

        assert!(h_0.degree() <= 2 * max_constraint_domain.size() + 2 * zk_bound.unwrap_or(0) - 2);

        let oracles = prover::SecondOracles { h_0: LabeledPolynomial::new("h_0", h_0, None, None) };
        assert!(oracles.matches_info(&Self::second_round_polynomial_info()));

        Ok((oracles, state))
    }

    fn calculate_rowcheck_witness(
        state: &mut prover::State<F, SM>,
        batch_combiners: &BTreeMap<CircuitId, verifier::BatchCombiners<F>>,
    ) -> Result<DensePolynomial<F>> {
        let max_constraint_domain = state.max_constraint_domain;

        // [z-stack] Evaluate (z_a, z_b, z_c) on demand from `z_evals` inside each rowcheck job.
        // In low-memory mode, stream each instance directly into `h_sum` and drop it immediately
        // instead of holding all N quotient polynomials (16-32 MiB each) simultaneously.
        let compute_instance = |circuit: &Circuit<F, SM>,
                                constraint_domain: EvaluationDomain<F>,
                                num_public_variables: usize,
                                ratio: usize,
                                j: usize,
                                instance_combiner: F,
                                circuit_combiner: F,
                                z_evals: &[F]|
         -> Result<DensePolynomial<F>> {
            let num_private = circuit.index_info.num_public_and_private_variables - num_public_variables;
            let mut public_vars = Vec::with_capacity(num_public_variables);
            let mut private_vars = Vec::with_capacity(num_private);
            let ratio_mask = ratio - 1;
            debug_assert!(ratio.is_power_of_two());
            for (k, &v) in z_evals.iter().enumerate() {
                if (k & ratio_mask) == 0 {
                    public_vars.push(v);
                } else if private_vars.len() < num_private {
                    private_vars.push(v);
                }
            }
            let eval_matrix = |matrix: &[Vec<(F, usize)>]| -> Vec<F> {
                cfg_iter!(matrix)
                    .map(|row| inner_product(&public_vars, &private_vars, row, num_public_variables))
                    .collect()
            };
            let z_a = eval_matrix(&circuit.a);
            let z_b = eval_matrix(&circuit.b);
            let z_c = eval_matrix(&circuit.c);
            drop(public_vars);
            drop(private_vars);

            // The quotient below assumes that the assignment satisfies every row.
            let satisfied = cfg_iter!(z_a).zip_eq(&z_b).zip_eq(&z_c).all(|((a, b), c)| *a * b == *c);
            ensure!(satisfied, "The assignment does not satisfy the circuit's constraints");

            let za_label = witness_label(circuit.id, "z_a", j);
            let zb_label = witness_label(circuit.id, "z_b", j);
            let zc_label = witness_label(circuit.id, "z_c", j);
            let z_a = Self::calculate_z_m(za_label, z_a, constraint_domain, circuit);
            let z_b = Self::calculate_z_m(zb_label, z_b, constraint_domain, circuit);
            let z_c = Self::calculate_z_m(zc_label, z_c, constraint_domain, circuit);
            // Dividing `(v_H / v_H_i) * (H_i.size() / H.size())` by `v_H` leaves
            // `H_i.size() / H.size()` on the quotient over `v_H_i`.
            let scale = instance_combiner
                * circuit_combiner
                * constraint_domain.size_as_field_element
                * max_constraint_domain.size_inv;
            constraint_domain.divide_product_by_vanishing_poly(
                Cow::Owned(z_a),
                Cow::Owned(z_b),
                &z_c,
                scale,
                &circuit.fft_precomputation,
                &circuit.ifft_precomputation,
            )
        };

        if crate::is_low_memory() {
            let mut h_sum = DensePolynomial::zero();
            for (circuit, circuit_specific_state) in state.circuit_specific_states.iter() {
                let z_evals_list = circuit_specific_state.z_evals.as_ref().unwrap();
                let circuit_combiner = batch_combiners[&circuit.id].circuit_combiner;
                let instance_combiners = &batch_combiners[&circuit.id].instance_combiners;
                let constraint_domain = circuit_specific_state.constraint_domain;
                let num_public_variables = circuit_specific_state.input_domain.size();
                let ratio = circuit_specific_state.variable_domain.size() / num_public_variables;

                for (j, (&instance_combiner, z_evals)) in itertools::zip_eq(instance_combiners, z_evals_list).enumerate() {
                    let poly = compute_instance(
                        circuit,
                        constraint_domain,
                        num_public_variables,
                        ratio,
                        j,
                        instance_combiner,
                        circuit_combiner,
                        z_evals,
                    )?;
                    h_sum += &poly;
                }
            }
            return Ok(h_sum);
        }

        let mut job_pool = crate::LargeJobs::with_capacity(state.total_instances); // [z-stack]
        for (circuit, circuit_specific_state) in state.circuit_specific_states.iter() {
            let z_evals_list = circuit_specific_state.z_evals.as_ref().unwrap();
            let circuit_combiner = batch_combiners[&circuit.id].circuit_combiner;
            let instance_combiners = &batch_combiners[&circuit.id].instance_combiners;
            let constraint_domain = circuit_specific_state.constraint_domain;
            let num_public_variables = circuit_specific_state.input_domain.size();
            let ratio = circuit_specific_state.variable_domain.size() / num_public_variables;

            for (j, (&instance_combiner, z_evals)) in itertools::zip_eq(instance_combiners, z_evals_list).enumerate() {
                job_pool.add_job(move || {
                    compute_instance(
                        circuit,
                        constraint_domain,
                        num_public_variables,
                        ratio,
                        j,
                        instance_combiner,
                        circuit_combiner,
                        z_evals,
                    )
                });
            }
        }

        let _h_sum_time = timing_span!("AHP::Prover::SecondRound h_sum").entered();
        let h_sum: DensePolynomial<F> =
            cfg_reduce!(cfg_into_iter!(job_pool.execute_all()), || Ok(DensePolynomial::zero()), |a, b| {
                a.and_then(|a| {
                    b.map(|mut b| {
                        b += &a;
                        b
                    })
                })
            })?;
        Ok(h_sum)
    }

    fn calculate_z_m(
        label: impl ToString,
        evaluations: Vec<F>,
        constraint_domain: EvaluationDomain<F>,
        circuit: &Circuit<F, SM>,
    ) -> DensePolynomial<F> {
        let label = label.to_string();
        let poly_time = timing_span!("Computing polynomial", %label).entered();

        let evals = EvaluationsOnDomain::from_vec_and_domain(evaluations, constraint_domain);
        // [z-stack] Only the debug round-trip needs the original evaluations.
        #[cfg(debug_assertions)]
        let original = evals.evaluations.clone();
        let poly = evals.interpolate_with_pc(&circuit.ifft_precomputation);

        #[cfg(debug_assertions)]
        debug_assert!(
            poly.evaluate_over_domain_by_ref(constraint_domain)
                .evaluations
                .into_iter()
                .zip(&original)
                .all(|(z, e)| *e == z),
            "Label: {label}\n1: {:#?}\n2: {:#?}",
            poly.evaluate_over_domain_by_ref(constraint_domain).evaluations,
            &original,
        );

        drop(poly_time);

        poly
    }
}

/// [z-stack] Sparse matrix row inner product against public & private variables.
#[inline]
fn inner_product<F: PrimeField>(
    public_variables: &[F],
    private_variables: &[F],
    row: &[(F, usize)],
    num_public_variables: usize,
) -> F {
    let mut result = F::zero();
    for &(ref coefficient, i) in row {
        let variable = match i < num_public_variables {
            true => public_variables[i],
            false => private_variables[i - num_public_variables],
        };
        result += if coefficient.is_one() { variable } else { variable * coefficient };
    }
    result
}
