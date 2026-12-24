//! JavaScript bindings. Everything here blocks, so it runs in a worker.

use crate::{Ledger, N, Prover, SetupFile};
use aleo_accel::Choice;
use anyhow::{Context, Result};
use snarkvm_console::{network::prelude::*, program::StatePath};
use snarkvm_curves::{AffineCurve, bls12_377::G1Affine};
use snarkvm_synthesizer_process::Authorization;
use snarkvm_utilities::BigInteger256;
use std::{hint::black_box, str::FromStr};
use wasm_bindgen::prelude::*;

#[cfg(feature = "multicore")]
pub use wasm_bindgen_rayon::init_thread_pool;

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
    #[cfg(feature = "trace")]
    crate::trace::install();
}

fn js(error: anyhow::Error) -> JsError {
    JsError::new(&format!("{error:#}"))
}

/// Times both field kernels on this machine and keeps the faster one. Returns its name.
#[wasm_bindgen]
pub fn calibrate() -> String {
    const TERMS: usize = 1 << 12;
    let bases = vec![G1Affine::prime_subgroup_generator(); 1];
    let bases: Vec<_> = {
        // Distinct points, so that no sum takes the slow path meant for repeated ones.
        use snarkvm_curves::ProjectiveCurve;
        let mut point = bases[0].to_projective();
        let mut step = point;
        let points = (0..TERMS)
            .map(|_| {
                step.double_in_place();
                point += step;
                point
            })
            .collect();
        ProjectiveCurve::batch_normalization_into_affine(points)
    };
    let mut word = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = || {
        word ^= word << 13;
        word ^= word >> 7;
        word ^= word << 17;
        word
    };
    let scalars: Vec<_> = (0..TERMS).map(|_| BigInteger256([next(), next(), next(), next() >> 12])).collect();
    let time = |kernel| {
        if !aleo_accel::choose(kernel) {
            return f64::INFINITY;
        }
        // The first run of each also compiles it.
        (0..3)
            .map(|_| {
                let start = js_sys::Date::now();
                for _ in 0..4 {
                    black_box(aleo_accel::msm_g1(&bases, &scalars));
                }
                js_sys::Date::now() - start
            })
            .fold(f64::INFINITY, f64::min)
    };
    let best = if time(Choice::Fma) < time(Choice::Int) { Choice::Fma } else { Choice::Int };
    aleo_accel::choose(best);
    format!("{best:?}")
}

#[wasm_bindgen]
pub struct AleoProver(Prover);

#[wasm_bindgen]
impl AleoProver {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsError> {
        Prover::new().map(Self).map_err(js)
    }

    /// The setup files to add, in order, as JSON: `[{ name, size, checksum }]`.
    #[wasm_bindgen(js_name = missingSetupFiles)]
    pub fn missing_setup_files(&self) -> Result<String, JsError> {
        let files: Vec<SetupFile> = self.0.missing_setup_files().map_err(js)?;
        Ok(serde_json::to_string(&files)?)
    }

    #[wasm_bindgen(js_name = addSetupFile)]
    pub fn add_setup_file(&self, name: &str, bytes: &[u8]) -> Result<(), JsError> {
        self.0.add_setup_file(name, bytes).map_err(js)
    }

    #[wasm_bindgen(js_name = addVerifyingKey)]
    pub fn add_verifying_key(&self, key: &str) -> Result<(), JsError> {
        self.0.add_verifying_key(key).map_err(js)
    }

    #[wasm_bindgen(js_name = verifyingKey)]
    pub fn verifying_key(&self, program: &str, function: &str) -> Result<String, JsError> {
        self.0.verifying_key(program, function).map_err(js)
    }

    #[wasm_bindgen(js_name = addProgram)]
    pub fn add_program(&self, source: &str, edition: u16) -> Result<(), JsError> {
        self.0.add_program(source, edition).map_err(js)
    }

    pub fn prepare(&self, program: &str, function: &str) -> Result<(), JsError> {
        self.0.prepare(program, function, &mut rand::rng()).map_err(js)
    }

    /// What an authorization needs, as JSON: `{ executionId, microcredits, commitments }`.
    pub fn quote(&self, authorization: &str, height: u32) -> Result<String, JsError> {
        let run = || -> Result<String> {
            let authorization =
                Authorization::<N>::from_str(authorization).context("The authorization is malformed")?;
            Ok(serde_json::to_string(&self.0.quote(&authorization, height)?)?)
        };
        run().map_err(js)
    }

    /// Proves an authorization and its fee, and returns the transaction as JSON. `paths` holds the state paths of the
    /// spent records, and `state_root` is used only when there are none.
    pub fn prove(
        &mut self,
        authorization: &str,
        fee: Option<String>,
        height: u32,
        state_root: Option<String>,
        paths: Vec<String>,
    ) -> Result<String, JsError> {
        let run = || -> Result<String> {
            let authorization =
                Authorization::<N>::from_str(authorization).context("The authorization is malformed")?;
            let fee = fee.map(|fee| Authorization::<N>::from_str(&fee)).transpose().context("The fee is malformed")?;
            let state_root = state_root
                .map(|root| <N as Network>::StateRoot::from_str(&root).ok().context("The state root is malformed"))
                .transpose()?;
            let paths = paths.iter().map(|path| StatePath::<N>::from_str(path)).collect::<Result<_>>()?;
            let ledger = Ledger { height, state_root, paths };
            Ok(self.0.prove(authorization, fee, &ledger, &mut rand::rng())?.to_string())
        };
        run().map_err(js)
    }
}
