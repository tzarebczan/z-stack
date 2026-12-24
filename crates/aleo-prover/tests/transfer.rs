//! Proves the fixture natively. Needs the setup files that `scripts/fetch-aleo-setup.mjs` caches, and skips without them.

use aleo_prover::{Ledger, MAX_EXPONENT, N, Prover, SetupFile};
use snarkvm_console::{account::PrivateKey, network::prelude::*, program::StatePath};
use snarkvm_synthesizer_process::Authorization;
use std::{path::PathBuf, time::Instant};

fn setup_directory() -> PathBuf {
    std::env::var_os("ALEO_SETUP_DIR")
        .map(Into::into)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("setup"))
}

/// Continuous integration fetches the files, so there it is an error that they are missing.
fn add_setup(prover: &Prover, files: Vec<SetupFile>) -> bool {
    for file in files {
        let Ok(bytes) = std::fs::read(setup_directory().join(&file.name)) else {
            assert!(std::env::var_os("CI").is_none(), "no {}", file.name);
            eprintln!("skipped: no {}", file.name);
            return false;
        };
        prover.add_setup_file(&file.name, &bytes).unwrap();
    }
    true
}

/// The browser relies on these before the prover has loaded.
#[test]
fn published_sizes_are_right() {
    let prover = Prover::new().unwrap();
    let listed: Vec<serde_json::Value> = serde_json::from_str(include_str!("../setup-files.json")).unwrap();
    for exponent in 0..=MAX_EXPONENT {
        let wanted: Vec<_> = listed.iter().filter(|f| f["exponent"].as_u64().unwrap() <= exponent as u64).collect();
        let missing = prover.missing_setup_files(exponent).unwrap();
        assert_eq!(wanted.len(), missing.len(), "exponent {exponent}");
        for (wanted, missing) in wanted.into_iter().zip(missing) {
            assert_eq!(wanted["name"], missing.name);
            assert_eq!(wanted["size"], missing.size);
        }
    }

    let pins = include_str!("../../../packages/aleo/src/usdcx-programs.ts");
    let pins = &pins[pins.find("= {").unwrap() + 2..pins.rfind(';').unwrap()];
    let pins: serde_json::Value = serde_json::from_str(pins).unwrap();
    let functions = pins["usdcx_stablecoin.aleo"]["functions"].as_object().unwrap();
    assert_eq!(functions.len(), 5);
    for (name, function) in functions {
        let exponent = Prover::setup_exponent(function["verifyingKey"].as_str().unwrap()).unwrap();
        assert_eq!(function["setupExponent"], exponent, "{name}");
    }
    // `FEE_EXPONENT` and `INCLUSION_EXPONENT` in packages/aleo/src/local.ts.
    assert_eq!(Prover::builtin_setup_exponents().unwrap(), [16, 19]);
}

#[test]
fn proves_a_sponsored_private_transfer() {
    let mut prover = Prover::new().unwrap();
    if !add_setup(&prover, prover.missing_setup_files(MAX_EXPONENT).unwrap()) {
        return;
    }
    assert!(prover.missing_setup_files(MAX_EXPONENT).unwrap().is_empty());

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

    let start = Instant::now();
    prover.prepare_inclusion().unwrap();
    prover.prepare("credits.aleo", "fee_public", rng).unwrap();
    let request = authorization.peek_next().unwrap();
    prover.prepare(&request.program_id().to_string(), &request.function_name().to_string(), rng).unwrap();
    eprintln!("prepared in {:?}", start.elapsed());
    for transition in authorization.transitions().values() {
        let (program, function) = (transition.program_id().to_string(), transition.function_name().to_string());
        assert_eq!(prover.verifying_key(&program, &function).unwrap(), text(&fixture["verifyingKeys"][&function]));
    }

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

/// As for a transfer whose sender pays the fee.
#[test]
fn proves_what_it_signed() {
    let mut prover = Prover::new().unwrap();
    if !add_setup(&prover, prover.missing_setup_files(16).unwrap()) {
        return;
    }
    let program = "program signed_test.aleo;
function double:
    input r0 as u64.private;
    add r0 r0 into r1;
    output r1 as u64.private;
constructor:
    assert.eq true true;
";
    prover.add_program(program, 1).unwrap();

    let rng = &mut TestRng::default();
    let key = PrivateKey::<N>::new(rng).unwrap().to_string();
    let call = prover.authorize(&key, "signed_test.aleo", "double", &["5u64".into()], rng).unwrap();
    let height = 22_000_000;
    let quote = prover.quote(&call, height).unwrap();
    let inputs = [format!("{}u64", quote.microcredits), "0u64".into(), quote.execution_id.clone()];
    let fee = prover.authorize(&key, "credits.aleo", "fee_public", &inputs, rng).unwrap();
    // They reach the prover as text.
    let [call, fee] = [call, fee].map(|signed| Authorization::from_str(&signed.to_string()).unwrap());
    let state_root = Some(<N as Network>::StateRoot::default());
    let ledger = Ledger { height, state_root, paths: vec![] };
    let transaction = prover.prove(call, Some(fee), &ledger, rng).unwrap();
    let fee = transaction.fee_transition().unwrap();
    assert_eq!(fee.deployment_or_execution_id().unwrap().to_string(), quote.execution_id);
    assert_eq!(*fee.base_amount().unwrap(), quote.microcredits);
    assert_eq!(fee.payer().unwrap().to_string(), aleo_fee_signer::address(&key).unwrap());

    // No part of a key gets into an error.
    let wrong = &key[..key.len() - 1];
    let error = prover.authorize(wrong, "signed_test.aleo", "double", &["5u64".into()], rng).unwrap_err();
    assert_eq!(format!("{error:#}"), "The private key is malformed");
}
