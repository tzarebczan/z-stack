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
    fft::EvaluationDomain,
    snark::varuna::{SNARKMode, ahp::AHPForR1CS},
};
use anyhow::{Result, anyhow};
use snarkvm_fields::PrimeField;
use snarkvm_utilities::{ToBytes, serialize::*};
use std::io;

/// Information about the circuit, including the field of definition, the number
/// of variables, the number of constraints, and the maximum number of non-zero
/// entries in any of the constraint matrices.
#[derive(Copy, Clone, Debug, PartialEq, Eq, CanonicalSerialize, CanonicalDeserialize)]
pub struct CircuitInfo {
    /// The number of public inputs after padding.
    // This includes the constant 1
    pub num_public_inputs: usize,
    /// The number of public and private variables in the constraint system.
    /// Note: This does *NOT* include the number of constants in the constraint
    /// system.
    // This includes the padded instance (constant 1 and public variables) as
    // well as the witness, but is not itself padded.
    pub num_public_and_private_variables: usize,
    /// The number of constraints.
    pub num_constraints: usize,
    /// The number of non-zero entries in the A matrix.
    pub num_non_zero_a: usize,
    /// The number of non-zero entries in the B matrix.
    pub num_non_zero_b: usize,
    /// The number of non-zero entries in the C matrix.
    pub num_non_zero_c: usize,
}

impl CircuitInfo {
    /// The maximum degree of polynomial required to represent this index in the
    /// AHP.
    pub fn max_degree<F: PrimeField, SM: SNARKMode>(&self) -> Result<usize> {
        let max_non_zero = self.num_non_zero_a.max(self.num_non_zero_b).max(self.num_non_zero_c);
        AHPForR1CS::<F, SM>::max_degree(self.num_constraints, self.num_public_and_private_variables, max_non_zero)
    }
}

impl CircuitInfo {
    /// [z-stack] The highest degree of a polynomial that the prover commits to: the quotients of the two lineval
    /// sumchecks, which `max_degree` counts before their division, the mask, and the non-zero polynomials.
    pub fn max_committed_degree<F: PrimeField, SM: SNARKMode>(&self) -> Result<usize> {
        let size = |n| EvaluationDomain::<F>::compute_size_of_domain(n).ok_or_else(|| anyhow!("The domain is too large"));
        let max_non_zero = self.num_non_zero_a.max(self.num_non_zero_b).max(self.num_non_zero_c);
        let rows = size(self.num_constraints)?.max(size(self.num_public_and_private_variables)?);
        let zk_bound = AHPForR1CS::<F, SM>::zk_bound().unwrap_or(0);
        Ok((rows + 2 * zk_bound + 2).max(size(max_non_zero)? - 1).min(self.max_degree::<F, SM>()?))
    }
}

impl ToBytes for CircuitInfo {
    fn write_le<W: Write>(&self, mut w: W) -> Result<(), io::Error> {
        (self.num_public_inputs as u64).write_le(&mut w)?;
        (self.num_public_and_private_variables as u64).write_le(&mut w)?;
        (self.num_constraints as u64).write_le(&mut w)?;
        (self.num_non_zero_a as u64).write_le(&mut w)?;
        (self.num_non_zero_b as u64).write_le(&mut w)?;
        (self.num_non_zero_c as u64).write_le(&mut w)
    }
}
