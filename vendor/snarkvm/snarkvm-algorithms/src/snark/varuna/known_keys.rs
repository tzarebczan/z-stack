// Copyright (c) 2026 the z-stack contributors.
// SPDX-License-Identifier: Apache-2.0

//! Verifying keys by circuit ID. The ID hashes the matrices, and the commitments in a verifying key depend only on
//! them, so setting up a circuit whose key is already known can skip a dozen large multi-scalar multiplications.
//!
//! The keys are taken on trust. A wrong one cannot forge anything: the prover hashes it into the transcript, and the
//! resulting proof does not verify against the right key.

use crate::snark::varuna::{CircuitId, CircuitVerifyingKey};
use snarkvm_curves::PairingEngine;
use snarkvm_utilities::{FromBytes, ToBytes};

use std::{
    collections::HashMap,
    sync::{LazyLock, RwLock},
};

static KEYS: LazyLock<RwLock<HashMap<[u8; 32], Vec<u8>>>> = LazyLock::new(Default::default);

/// Remembers `key` for the next set-up of its circuit.
pub fn insert<E: PairingEngine>(key: &CircuitVerifyingKey<E>) {
    let bytes = key.to_bytes_le().expect("a verifying key serializes");
    KEYS.write().unwrap().insert(key.id.0, bytes);
}

/// The verifying key of the circuit `id`, if it is known.
pub fn get<E: PairingEngine>(id: &CircuitId) -> Option<CircuitVerifyingKey<E>> {
    let keys = KEYS.read().unwrap();
    CircuitVerifyingKey::read_le(keys.get(&id.0)?.as_slice()).ok()
}
