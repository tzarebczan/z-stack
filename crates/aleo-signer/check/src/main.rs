//! Signs a public and a private USDCx transfer with `aleo-signer`, then proves and verifies both with `aleo-prover`
//! against a made-up ledger. Nothing is sent, and the accounts are test vectors.
//!
//!   node scripts/fetch-aleo-setup.mjs <directory>
//!   cargo run --release --manifest-path crates/aleo-signer/check/Cargo.toml -- <directory>

use aleo_prover::{Ledger, MAX_EXPONENT, N, Prover};
use anyhow::{Context, Result, ensure};
use snarkvm_console::{
    network::prelude::*,
    program::{Plaintext, Record, state_path::test_helpers::sample_global_state_path},
    types::{Field, Scalar},
};
use snarkvm_synthesizer_process::Authorization;
use std::{path::PathBuf, time::Instant};

const USDCX: &str = "usdcx_stablecoin.aleo";

fn main() -> Result<()> {
    let setup = PathBuf::from(std::env::args().nth(1).context("usage: aleo-signer-check <setup directory>")?);
    let accounts: serde_json::Value = serde_json::from_str(include_str!("../../tests/fixtures/accounts.json"))?;
    let programs: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../tests/fixtures/programs.json"))?;
    let text = |value: &serde_json::Value| value.as_str().unwrap().to_string();
    let rng = &mut TestRng::default();

    let signer = aleo_signer::Signer::new()?;
    let mut prover = Prover::new()?;
    for file in prover.missing_setup_files(MAX_EXPONENT)? {
        prover.add_setup_file(&file.name, &std::fs::read(setup.join(&file.name))?)?;
    }
    for program in &programs {
        let (source, edition) = (text(&program["source"]), program["edition"].as_u64().unwrap() as u16);
        signer.add_program(&source, edition)?;
        prover.add_program(&source, edition)?;
    }

    let seed = text(&accounts["account"]["seed"]);
    let seed =
        (0..seed.len()).step_by(2).map(|i| u8::from_str_radix(&seed[i..i + 2], 16)).collect::<Result<Vec<_>, _>>()?;
    let aleo_signer::Account { private_key: key, address, .. } = aleo_signer::account(&seed)?;
    let to = text(&accounts["edge"][2]["address"]);
    let nonce = N::g_scalar_multiply(&Scalar::<N>::rand(rng));
    let record = Record::<N, Plaintext<N>>::from_str(&format!(
        "{{ owner: {address}.private, amount: 5000000u128.private, _nonce: {nonce}.public, _version: 1u8.public }}"
    ))?;
    let calls = [
        ("transfer_public", vec![to.clone(), "1000000u128".into()]),
        (
            "transfer_private",
            vec![to, "1000000u128".into(), record.to_string(), text(&accounts["freezeList"]["proof"])],
        ),
    ];
    let height = accounts["height"].as_u64().unwrap() as u32;
    for (function, inputs) in calls {
        // It reaches a prover as text.
        let call = signer.authorize(&key, USDCX, function, &inputs, rng)?.to_string();
        let call = Authorization::<N>::from_str(&call)?;
        let signed: Vec<_> = call.transitions().keys().copied().collect();
        let quote = prover.quote(&call, height)?;
        let commitments = quote.commitments.iter().map(|c| Field::<N>::from_str(c)).collect::<Result<Vec<_>>>()?;
        let paths =
            commitments.into_iter().map(|c| sample_global_state_path(Some(c), rng)).collect::<Result<Vec<_>>>()?;
        let state_root = paths.is_empty().then(|| Field::<N>::one().into());
        let fee = [format!("{}u64", quote.microcredits), "0u64".into(), quote.execution_id.clone()];
        let fee = signer.authorize(&key, "credits.aleo", "fee_public", &fee, rng)?;
        let started = Instant::now();
        // Verifies both proofs before it returns.
        let transaction = prover.prove(call, Some(fee), &Ledger { height, state_root, paths }, rng)?;
        // So a wallet can look its payment up by these, whatever became of the answer.
        let proven: Vec<_> = transaction.execution().context("no execution")?.transitions().map(|t| *t.id()).collect();
        ensure!(proven == signed, "the proven transitions are not the signed ones");
        let fee = transaction.fee_transition().context("no fee")?;
        ensure!(fee.payer().context("no payer")?.to_string() == address, "another account pays");
        println!("{function}: proven and verified in {:?}, fee {} microcredits", started.elapsed(), quote.microcredits);
    }
    Ok(())
}
