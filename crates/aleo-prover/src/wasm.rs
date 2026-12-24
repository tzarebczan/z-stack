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

// The glue code exports what this module merely contains.
#[cfg(feature = "multicore")]
#[allow(unused_imports)]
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

/// Scalars for measurements, the same every time.
fn random_scalars(count: usize) -> Vec<BigInteger256> {
    let mut word = 0x9e37_79b9_7f4a_7c15u64;
    let mut next = || {
        word ^= word << 13;
        word ^= word >> 7;
        word ^= word << 17;
        word
    };
    (0..count).map(|_| BigInteger256([next(), next(), next(), next() >> 12])).collect()
}

/// Points of the sum that decides whether to use a GPU, a small one for a proof.
#[cfg(target_feature = "atomics")]
const GPU_TRIAL: usize = 1 << 16;

/// Times both field kernels on this machine and keeps the faster one. Returns its name.
#[wasm_bindgen]
pub fn calibrate() -> String {
    const TERMS: usize = 1 << 12;
    if !aleo_accel::fused() {
        aleo_accel::choose(Choice::Int);
        return format!("{:?}", Choice::Int);
    }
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
    let scalars = random_scalars(TERMS);
    let time = |kernel| {
        aleo_accel::choose(kernel);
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

/// Where `gpu.worker.ts` finds its requests, in this module's memory.
#[cfg(target_feature = "atomics")]
#[wasm_bindgen(js_name = gpuControl)]
pub fn gpu_control() -> usize {
    aleo_accel::gpu::control() as usize
}

#[wasm_bindgen]
pub struct AleoProver(Prover);

#[wasm_bindgen]
impl AleoProver {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsError> {
        Prover::new().map(Self).map_err(js)
    }

    /// The setup files still to add for circuits up to a size, in order, as JSON: `[{ name, size, checksum }]`.
    #[wasm_bindgen(js_name = missingSetupFiles)]
    pub fn missing_setup_files(&self, exponent: u32) -> Result<String, JsError> {
        let files: Vec<SetupFile> = self.0.missing_setup_files(exponent).map_err(js)?;
        Ok(serde_json::to_string(&files)?)
    }

    #[wasm_bindgen(js_name = addSetupFile)]
    pub fn add_setup_file(&self, name: &str, bytes: &[u8]) -> Result<(), JsError> {
        #[cfg(target_feature = "atomics")]
        aleo_accel::gpu::forget_points();
        aleo_accel::msm::forget_bases();
        self.0.add_setup_file(name, bytes).map_err(js)
    }

    /// Uses the GPU from here on if it is right and makes sums faster, or, with `always`, if it is right. Returns whether
    /// it does. Its worker has to be ready, and the setup complete.
    #[cfg(target_feature = "atomics")]
    #[wasm_bindgen(js_name = tryGpu)]
    pub fn try_gpu(&self, always: bool) -> Result<bool, JsError> {
        let bases = self.0.setup_points(GPU_TRIAL).map_err(js)?;
        let scalars = random_scalars(GPU_TRIAL);
        let time = || {
            let start = js_sys::Date::now();
            let sum = aleo_accel::msm_g1(&bases, &scalars);
            (sum, js_sys::Date::now() - start)
        };
        aleo_accel::gpu::disable();
        let (expected, _) = time();
        let (_, alone) = time();
        // All of it, which checks the GPU and compiles its shader for real, then the share that its speed suggests.
        aleo_accel::gpu::enable(1.0, always);
        for _ in 0..2 {
            let before = aleo_accel::gpu::windows();
            // If the GPU could not do it, the threads did.
            if time().0 != expected || aleo_accel::gpu::windows() == before {
                aleo_accel::gpu::disable();
                return Ok(false);
            }
        }
        let share = alone / (alone + aleo_accel::gpu::last_ms());
        if !always && share < 0.1 {
            aleo_accel::gpu::disable();
            return Ok(false);
        }
        aleo_accel::gpu::enable(share, always);
        let together = (0..3).map(|_| time().1).fold(f64::INFINITY, f64::min);
        if !always && together > 0.9 * alone {
            aleo_accel::gpu::disable();
        }
        // They were a copy.
        aleo_accel::gpu::forget_points();
        aleo_accel::msm::forget_bases();
        Ok(aleo_accel::gpu::enabled())
    }

    /// Whether the GPU is still in use. It is not after a failure.
    #[cfg(target_feature = "atomics")]
    #[wasm_bindgen(js_name = gpuEnabled)]
    pub fn gpu_enabled(&self) -> bool {
        aleo_accel::gpu::enabled()
    }

    /// How many windows of sums the GPU has done so far.
    #[cfg(target_feature = "atomics")]
    #[wasm_bindgen(js_name = gpuWindows)]
    pub fn gpu_windows(&self) -> usize {
        aleo_accel::gpu::windows()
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

    /// Builds the proving keys of a function and those it calls. Proving does so too, but this can happen earlier.
    pub fn prepare(&self, program: &str, function: &str) -> Result<(), JsError> {
        self.0.prepare(program, function, &mut rand::rng()).map_err(js)
    }

    /// Builds the proving key for spending records.
    #[wasm_bindgen(js_name = prepareInclusion)]
    pub fn prepare_inclusion(&mut self) -> Result<(), JsError> {
        self.0.prepare_inclusion().map_err(js)
    }

    /// Signs a call without proving it, and returns the authorization as JSON. The program has to be added first.
    pub fn authorize(
        &self,
        private_key: &str,
        program: &str,
        function: &str,
        inputs: Vec<String>,
    ) -> Result<String, JsError> {
        let authorization = self.0.authorize(private_key, program, function, &inputs, &mut rand::rng()).map_err(js)?;
        Ok(authorization.to_string())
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
            #[cfg(target_feature = "atomics")]
            if aleo_accel::gpu::enabled() {
                let before = aleo_accel::gpu::windows();
                // Proving uses up an authorization, which clones share.
                let copies = (authorization.replicate(), fee.as_ref().map(|fee| fee.replicate()));
                match self.0.prove(copies.0, copies.1, &ledger, &mut rand::rng()) {
                    Ok(transaction) => return Ok(transaction.to_string()),
                    // Proofs are verified, so a wrong sum ends here. The threads get it right.
                    Err(_) if aleo_accel::gpu::windows() > before => {
                        aleo_accel::gpu::disable();
                        aleo_accel::gpu::discard(before);
                    }
                    Err(error) => return Err(error),
                }
            }
            Ok(self.0.prove(authorization, fee, &ledger, &mut rand::rng())?.to_string())
        };
        let transaction = run();
        // Tens of megabytes that only help within a proof.
        aleo_accel::msm::forget_bases();
        transaction.map_err(js)
    }
}
