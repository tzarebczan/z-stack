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
    fft::DensePolynomial,
    snark::varuna::{
        AHPError,
        SNARKMode,
        ahp::{AHPForR1CS, indexer::CircuitId, verifier},
        matrices::MatrixOnDomain,
        prover::{self, MatrixSums, ThirdMessage},
    },
};
use snarkvm_fields::PrimeField;
use snarkvm_utilities::{cfg_into_iter, timing_span};

use anyhow::Result;
use itertools::Itertools;
use rand::Rng;
use std::collections::{BTreeMap, VecDeque};

use rayon::prelude::*;

struct LinevalPrepInstance<F: PrimeField> {
    z_m_at_alpha: DensePolynomial<F>,
    sum: F,
}

impl<F: PrimeField, SM: SNARKMode> AHPForR1CS<F, SM> {
    /// [z-stack] Same transcript message as [`Self::prover_prepare_third_round`], without computing the three
    /// size-`2n` products `M_m(alpha, X) * z(X)` before `eta_{a,b,c}` are known. Instead, each sum over `C_i` is
    /// computed directly as the dot product of evaluations on `C_i`, and `M_m(alpha, .)` is combined in round 3.
    pub(crate) fn prover_prepare_third_round_deferred<'a, R: Rng>(
        verifier_message: &verifier::FirstMessage<F>,
        verifier_second_message: &verifier::SecondMessage<F>,
        mut state: prover::State<'a, F, SM>,
        _r: &mut R,
    ) -> Result<(prover::ThirdMessage<F>, prover::State<'a, F, SM>), AHPError> {
        let _round_time = timing_span!("AHP::Prover::PrepareThirdRound").entered();

        let verifier::FirstMessage { first_round_batch_combiners } = verifier_message;
        let verifier::SecondMessage { alpha, eta_b, eta_c } = verifier_second_message;

        if eta_b.is_some() || eta_c.is_some() {
            return Err(AHPError::AnyhowError(anyhow::anyhow!(
                "Did not expect eta_b,c in SecondMessage in VarunaVersion::V2 or greater"
            )));
        }

        let matrices = Self::matrices(&state);
        let matrix_labels = ["a", "b", "c"];
        let mut sums = Vec::with_capacity(state.circuit_specific_states.len());
        let mut computed = Vec::with_capacity(state.circuit_specific_states.len());

        for (((&circuit, circuit_specific_state), batch_combiner), matrices_i) in state
            .circuit_specific_states
            .iter()
            .zip_eq(first_round_batch_combiners.values())
            .zip_eq(matrices.values())
        {
            crate::interrupt::check(); // Nothing else in this round does.
            let lagrange_time = timing_span!("Lagrange coefficients at alpha").entered();
            let l_at_alpha = circuit_specific_state.constraint_domain.evaluate_all_lagrange_coefficients(*alpha);
            drop(lagrange_time);

            let variable_domain = &circuit_specific_state.variable_domain;
            let [m_a, m_b, m_c]: [Vec<F>; 3] = cfg_into_iter!(matrix_labels)
                .map(|label| Self::matrix_at_alpha(&l_at_alpha, variable_domain, &matrices_i[label]))
                .collect::<Result<Vec<_>>>()?
                .try_into()
                .unwrap();

            let z_evals = circuit_specific_state
                .z_evals
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("Expected z_evals from first round"))?;
            if z_evals.len() != batch_combiner.instance_combiners.len() {
                return Err(AHPError::AnyhowError(anyhow::anyhow!(
                    "Expected {} z_evals, got {}",
                    batch_combiner.instance_combiners.len(),
                    z_evals.len()
                )));
            }

            let dot = |m: &[F], z: &[F]| -> F {
                m.par_chunks(1024)
                    .zip_eq(z.par_chunks(1024))
                    .map(|(mc, zc)| mc.iter().zip(zc).map(|(&a, &b)| a * b).sum::<F>())
                    .sum()
            };
            let circuit_sums: Vec<MatrixSums<F>> = z_evals
                .iter()
                .map(|z| MatrixSums { sum_a: dot(&m_a, z), sum_b: dot(&m_b, z), sum_c: dot(&m_c, z) })
                .collect();
            sums.push(circuit_sums.clone());
            computed.push((circuit, [m_a, m_b, m_c], circuit_sums));
        }

        for (circuit, m_evals, circuit_sums) in computed {
            let cs = state.circuit_specific_states.get_mut(circuit).unwrap();
            cs.m_at_alpha_evals = Some(m_evals);
            cs.prepared_matrix_sums = Some(circuit_sums);
        }

        Ok((ThirdMessage { sums }, state))
    }

    /// Output the preparation third round message and the next state.
    pub fn prover_prepare_third_round<'a, R: Rng>(
        verifier_message: &verifier::FirstMessage<F>,
        verifier_second_message: &verifier::SecondMessage<F>,
        mut state: prover::State<'a, F, SM>,
        _r: &mut R,
    ) -> Result<(prover::ThirdMessage<F>, prover::State<'a, F, SM>), AHPError> {
        let _round_time = timing_span!("AHP::Prover::PrepareThirdRound").entered();

        let verifier::FirstMessage { first_round_batch_combiners } = verifier_message;
        let verifier::SecondMessage { alpha, eta_b, eta_c } = verifier_second_message;

        if eta_b.is_some() || eta_c.is_some() {
            return Err(AHPError::AnyhowError(anyhow::anyhow!(
                "Did not expect eta_b,c in SecondMessage in VarunaVersion::V2 or greater"
            )));
        }

        let assignments = Self::calculate_assignments(&mut state)?;
        let matrices = Self::matrices(&state); // [z-stack]

        let msg = Self::calculate_prep_lineval_sumcheck_witness(
            &mut state,
            first_round_batch_combiners,
            assignments,
            matrices,
            alpha,
        )?;

        Ok((msg, state))
    }

    fn calculate_prep_lineval_sumcheck_witness(
        state: &mut prover::State<F, SM>,
        first_round_batch_combiners: &BTreeMap<CircuitId, verifier::BatchCombiners<F>>,
        assignments: BTreeMap<CircuitId, Vec<DensePolynomial<F>>>,
        matrices: BTreeMap<CircuitId, BTreeMap<&'static str, MatrixOnDomain<'_, F>>>,
        alpha: &F,
    ) -> Result<ThirdMessage<F>> {
        let num_instances = first_round_batch_combiners.values().map(|c| c.instance_combiners.len()).collect_vec();
        let matrix_labels = ["a", "b", "c"];

        // Borrowed, not cloned. Each precomputation holds a root-of-unity table sized
        // by the circuit's largest multiplicative domain, so cloning copies
        // megabytes per circuit per proof to produce a byte-identical result --
        // the tables are circuit data, fixed for the life of the process.
        let fft_precomputations = state
            .circuit_specific_states
            .keys()
            .map(|circuit| (&circuit.fft_precomputation, &circuit.ifft_precomputation))
            .collect_vec();

        // Compute lineval sumcheck witnesses
        let mut job_pool = crate::LargeJobs::with_capacity(num_instances.len()); // [z-stack]
        // Iterate for each circuit in the batch.
        anyhow::ensure!(
            state.circuit_specific_states.len() == fft_precomputations.len(),
            "[calculate Prep Lineval Sumcheck Witness] Expected {} circuit specific states, but {} were provided.",
            fft_precomputations.len(),
            state.circuit_specific_states.len()
        );
        anyhow::ensure!(
            state.circuit_specific_states.len() == assignments.len(),
            "[calculate Prep Lineval Sumcheck Witness] Expected {} assignments, but {} were provided.",
            assignments.len(),
            state.circuit_specific_states.len()
        );
        anyhow::ensure!(
            state.circuit_specific_states.len() == matrices.len(),
            "[calculate Prep Lineval Sumcheck Witness] Expected {} matrices, but {} were provided.",
            matrices.len(),
            state.circuit_specific_states.len()
        );
        for ((((&circuit, circuit_specific_state), precomp), assignments_i), matrices_i) in state
            .circuit_specific_states
            .iter()
            .zip_eq(fft_precomputations.iter())
            .zip_eq(assignments.values())
            .zip_eq(matrices.values())
        {
            // One Lagrange vector per circuit rather than one per matrix: it depends only
            // on the constraint domain and alpha, both of which are fixed
            // across the jobs below.
            let lagrange_time = timing_span!("Lagrange coefficients at alpha").entered();
            let l_at_alpha = circuit_specific_state.constraint_domain.evaluate_all_lagrange_coefficients(*alpha);
            drop(lagrange_time);

            // [z-stack] One job for the circuit, since all of its instances share its matrices at alpha.
            job_pool.add_job(move || {
                let variable_domain = &circuit_specific_state.variable_domain;
                let at_alpha: Vec<_> = cfg_into_iter!(matrix_labels)
                    .map(|label| Self::matrix_at_alpha(&l_at_alpha, variable_domain, &matrices_i[label]))
                    .collect::<Result<_>>()?;
                let assignment_evals = assignments_i
                    .iter()
                    .map(|assignment| Self::assignment_evals(assignment, variable_domain, precomp.0))
                    .collect::<Result<Vec<_>>>()?;
                let mut instances: Vec<_> = assignments_i.iter().map(|_| Vec::with_capacity(3)).collect();
                for (label, m_at_alpha) in matrix_labels.into_iter().zip_eq(at_alpha) {
                    let m_at_alpha =
                        Self::extend_matrix_at_alpha(m_at_alpha, variable_domain, precomp.0, precomp.1)?;
                    // The last instance takes it over instead of copying it.
                    let copies = itertools::repeat_n(m_at_alpha, assignments_i.len());
                    for ((instance, evals), m_at_alpha) in instances.iter_mut().zip(&assignment_evals).zip(copies) {
                        let z_m_at_alpha = Self::calculate_lineval_sumcheck_instance_witness(
                            label,
                            m_at_alpha,
                            variable_domain,
                            precomp.1,
                            evals,
                        )?;
                        // sum_{h in H} f(h) = n*(c_0 + c_n) for deg(p) < 2n, where c_0 and c_n are the
                        // coeffs of f at degree 0 and n, resp. and in [0, 2n-2]
                        // only k=0 and k=n are multiples of n. Avoids an O(n log n) FFT.
                        let n = variable_domain.size_as_field_element;
                        let c_0 = z_m_at_alpha.coeffs.first().copied().unwrap_or_default();
                        let c_n = z_m_at_alpha.coeffs.get(variable_domain.size()).copied().unwrap_or_default();
                        let sum = n * (c_0 + c_n);
                        instance.push((circuit, LinevalPrepInstance { z_m_at_alpha, sum }));
                    }
                }
                Ok(instances.into_iter().flatten().collect::<Vec<_>>())
            });
        }

        let mut sums = num_instances.iter().map(|n| Vec::with_capacity(*n)).collect_vec();
        let mut circuit_index = 0;
        let mut instances_seen = 0;
        for (i, ((circuit_a, lineval_a), (circuit_b, lineval_b), (circuit_c, lineval_c))) in
            job_pool.execute_all().into_iter().collect::<Result<Vec<_>>>()?.into_iter().flatten().tuples().enumerate()
        {
            // Sanity check that we're collecting data from the same circuits.
            assert_eq!(circuit_a, circuit_b);
            assert_eq!(circuit_a, circuit_c);
            sums[circuit_index].push(MatrixSums { sum_a: lineval_a.sum, sum_b: lineval_b.sum, sum_c: lineval_c.sum });
            if 1 + i - instances_seen == num_instances[circuit_index] {
                instances_seen += num_instances[circuit_index];
                circuit_index += 1;
            }

            // Store the z_m_at_alpha polynomials for use in the next round.
            match &mut state.circuit_specific_states.get_mut(circuit_a).unwrap().z_m_at_alpha_polys {
                None => {
                    let mut z_m_at_alpha_polys = VecDeque::new();
                    z_m_at_alpha_polys.push_back([
                        lineval_a.z_m_at_alpha,
                        lineval_b.z_m_at_alpha,
                        lineval_c.z_m_at_alpha,
                    ]);
                    state.circuit_specific_states.get_mut(circuit_a).unwrap().z_m_at_alpha_polys =
                        Some(z_m_at_alpha_polys);
                }
                Some(z_m_at_alpha_polys) => {
                    z_m_at_alpha_polys.push_back([
                        lineval_a.z_m_at_alpha,
                        lineval_b.z_m_at_alpha,
                        lineval_c.z_m_at_alpha,
                    ]);
                }
            }
        }

        let msg = ThirdMessage { sums };

        Ok(msg)
    }
}
