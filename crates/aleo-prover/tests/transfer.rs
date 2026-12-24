//! Proves the fixture natively. Needs the setup files that `scripts/fetch-aleo-setup.mjs` caches, and skips without them.

use aleo_prover::{Ledger, N, Prover};
use snarkvm_console::{account::PrivateKey, network::prelude::*, program::StatePath};
use snarkvm_synthesizer_process::Authorization;
use std::{path::PathBuf, time::Instant};

fn setup_directory() -> PathBuf {
    std::env::var_os("ALEO_SETUP_DIR")
        .map(Into::into)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("setup"))
}

#[test]
fn proves_a_sponsored_private_transfer() {
    let mut prover = Prover::new().unwrap();
    for file in prover.missing_setup_files().unwrap() {
        let Ok(bytes) = std::fs::read(setup_directory().join(&file.name)) else {
            eprintln!("skipped: no {}", file.name);
            return;
        };
        prover.add_setup_file(&file.name, &bytes).unwrap();
    }
    assert!(prover.missing_setup_files().unwrap().is_empty());

    let fixture: serde_json::Value = serde_json::from_str(include_str!("fixtures/transfer.json")).unwrap();
    let text = |value: &serde_json::Value| value.as_str().unwrap().to_string();
    for program in fixture["programs"].as_array().unwrap() {
        prover.add_program(&text(&program["source"]), program["edition"].as_u64().unwrap() as u16).unwrap();
    }
    let authorization = Authorization::<N>::from_str(&text(&fixture["authorization"])).unwrap();
    let paths = fixture["paths"].as_array().unwrap().iter().map(|p| StatePath::from_str(&text(p)).unwrap()).collect();
    let ledger = Ledger { height: fixture["height"].as_u64().unwrap() as u32, state_root: None, paths };

    let rng = &mut TestRng::default();
    // A fee for another transaction is refused before anything is proven.
    let other = Authorization::<N>::from_str(&text(&fixture["otherFee"])).unwrap();
    assert!(prover.prove(authorization.replicate(), Some(other), &ledger, rng).is_err());

    let quote = prover.quote(&authorization, ledger.height).unwrap();
    assert_eq!(quote.commitments.len(), 1);
    let (id, microcredits) = (quote.execution_id, quote.microcredits);
    let key = PrivateKey::<N>::new(rng).unwrap().to_string();
    let fee = aleo_fee_signer::authorize(&key, &id, microcredits, rng).unwrap();
    let fee = Authorization::<N>::from_str(&fee).unwrap();
    eprintln!("the fee is {microcredits} microcredits");

    for _ in 0..2 {
        let start = Instant::now();
        let transaction = prover.prove(authorization.replicate(), Some(fee.replicate()), &ledger, rng).unwrap();
        eprintln!("proved {} in {:?}", transaction.id(), start.elapsed());
        let fee = transaction.fee_transition().unwrap();
        assert_eq!(fee.deployment_or_execution_id().unwrap().to_string(), id);
        assert_eq!(*fee.base_amount().unwrap(), microcredits);
        assert_eq!(fee.payer().unwrap().to_string(), aleo_fee_signer::address(&key).unwrap());
    }
}
