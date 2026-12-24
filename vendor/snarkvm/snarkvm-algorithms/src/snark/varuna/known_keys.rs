// Copyright (c) 2026 the z-stack contributors.
// SPDX-License-Identifier: Apache-2.0

//! Verifying keys by circuit ID. The ID hashes the matrices, and the commitments in a verifying key depend only on
//! them, so setting up a circuit whose key is already known can skip a dozen large multi-scalar multiplications.
//!
//! The keys are taken on trust. A wrong one cannot forge anything: the prover hashes it into the transcript, and the
//! resulting proof does not verify against the right key.

use crate::snark::varuna::{CircuitId, CircuitVerifyingKey};
use anyhow::{Result, ensure};
use snarkvm_curves::PairingEngine;
use snarkvm_utilities::{FromBytes, ToBytes};

use std::{
    collections::HashMap,
    sync::{LazyLock, RwLock},
};

static KEYS: LazyLock<RwLock<HashMap<[u8; 32], Vec<u8>>>> = LazyLock::new(Default::default);

/// Commitments in a verifying key: four for each of the three matrices.
const COMMITMENTS: usize = 12;

/// Remembers `key` for the next set-up of its circuit, unless another key for that circuit is known.
pub fn insert<E: PairingEngine>(key: &CircuitVerifyingKey<E>) -> Result<()> {
    ensure!(key.circuit_commitments.len() == COMMITMENTS, "A verifying key has {COMMITMENTS} commitments");
    let bytes = key.to_bytes_le()?;
    let mut keys = KEYS.write().unwrap();
    let known = keys.entry(key.id.0).or_insert_with(|| bytes.clone());
    ensure!(*known == bytes, "Another verifying key is known for this circuit");
    Ok(())
}

/// Whether [`get`] has a key for the circuit `id`.
#[cfg(any(target_arch = "wasm32", feature = "low-memory"))]
pub(super) fn contains(id: &CircuitId) -> bool {
    KEYS.read().unwrap().contains_key(&id.0)
}

/// The verifying key of the circuit `id`, if it is known.
pub fn get<E: PairingEngine>(id: &CircuitId) -> Option<CircuitVerifyingKey<E>> {
    let keys = KEYS.read().unwrap();
    CircuitVerifyingKey::read_le(keys.get(&id.0)?.as_slice()).ok()
}
