//! Proves the fixture through the messages that an app passes on. Needs the setup files, like `tests/transfer.rs`.

use aleo_prover_native::Engine;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    thread::{available_parallelism, sleep, spawn},
    time::{Duration, Instant},
};

fn setup_directory() -> PathBuf {
    std::env::var_os("ALEO_SETUP_DIR")
        .map(Into::into)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../setup"))
}

fn engine(setup: &Path) -> Engine {
    Engine::new(setup.into(), available_parallelism().unwrap().get()).unwrap()
}

fn answer(engine: &Engine, call: &Value) -> Value {
    serde_json::from_str(&engine.call(&call.to_string())).unwrap()
}

fn result(engine: &Engine, call: Value) -> Value {
    let answer = answer(engine, &call);
    answer.get("result").unwrap_or_else(|| panic!("{} failed: {answer}", call["call"])).clone()
}

/// Loads the setup and the fixture's programs. `None` without the files, except in continuous integration.
fn load(engine: &Engine, fixture: &Value) -> Option<()> {
    result(engine, json!({ "call": "start" }));
    let missing = json!({ "call": "missing", "setupExponent": 19 });
    for file in result(engine, missing.clone()).as_array().unwrap() {
        let name = file["name"].as_str().unwrap();
        if !setup_directory().join(name).exists() {
            assert!(std::env::var_os("CI").is_none(), "no {name}");
            eprintln!("skipped: no {name}");
            return None;
        }
        result(engine, json!({ "call": "add", "name": name }));
    }
    assert_eq!(result(engine, missing), json!([]));
    let keys: Vec<_> = fixture["verifyingKeys"].as_object().unwrap().values().collect();
    result(engine, json!({ "call": "load", "programs": fixture["programs"], "verifyingKeys": keys }));
    Some(())
}

/// The call that proves the fixture's transfer and its fee.
fn proof_call(engine: &Engine, fixture: &Value) -> Value {
    let (authorization, height) = (&fixture["authorization"], &fixture["height"]);
    let quote = result(engine, json!({ "call": "quote", "authorization": authorization, "height": height }));
    assert_eq!(quote["commitments"].as_array().unwrap().len(), 1);
    assert!(quote["microcredits"].as_u64().unwrap() > 0);
    json!({
        "call": "prove",
        "request": {
            "authorization": authorization,
            "fee": fixture["fee"],
            "height": height,
            "statePaths": fixture["paths"],
        },
    })
}

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/transfer.json")).unwrap()
}

#[test]
fn proves_a_transfer() {
    let (engine, fixture) = (engine(&setup_directory()), fixture());
    if load(&engine, &fixture).is_none() {
        return;
    }
    let call = proof_call(&engine, &fixture);
    for _ in 0..2 {
        let start = Instant::now();
        let transaction = result(&engine, call.clone());
        eprintln!("proved in {:?}", start.elapsed());
        let transaction: Value = serde_json::from_str(transaction.as_str().unwrap()).unwrap();
        assert!(transaction["id"].as_str().unwrap().starts_with("at1"));
        assert!(transaction["fee"]["proof"].is_string());
    }
}

#[test]
fn an_interrupted_proof_ends_soon() {
    let (engine, fixture) = (Arc::new(engine(&setup_directory())), fixture());
    if load(&engine, &fixture).is_none() {
        return;
    }
    let call = proof_call(&engine, &fixture);
    let proving = spawn({
        let engine = engine.clone();
        move || answer(&engine, &call)
    });
    sleep(Duration::from_secs(3));
    assert!(!proving.is_finished());
    let start = Instant::now();
    engine.interrupt();
    let answer = proving.join().unwrap();
    assert_eq!(answer, json!({ "error": "The proof was cancelled", "fatal": true }));
    let took = start.elapsed();
    eprintln!("interrupted in {took:?}");
    assert!(took < Duration::from_secs(20));
    assert_eq!(self::answer(&engine, &json!({ "call": "start" })), answer);

    // One that is still in use is not affected.
    let other = self::engine(&setup_directory());
    result(&other, json!({ "call": "start" }));
}

#[test]
fn refuses_what_it_cannot_use() {
    let setup = std::env::temp_dir().join(format!("aleo-prover-{}", std::process::id()));
    fs::create_dir_all(&setup).unwrap();
    let engine = engine(&setup);
    let error = |call: Value| {
        let answer = answer(&engine, &call);
        assert_eq!(answer["fatal"], false, "{answer}");
        answer["error"].as_str().unwrap().to_string()
    };
    assert_eq!(error(json!({ "call": "missing", "setupExponent": 16 })), "The prover has not started");
    assert_eq!(result(&engine, json!({ "call": "start" }))["threads"], engine.threads());
    assert!(error(json!({ "call": "sing" })).starts_with("Malformed call"));
    assert!(error(json!({ "call": "quote", "authorization": "{}", "height": 1 })).contains("malformed"));
    assert_eq!(error(json!({ "call": "prepare", "circuit": "exclusion" })), "No circuit is called exclusion");

    let files = result(&engine, json!({ "call": "missing", "setupExponent": 16 }));
    let name = files[0]["name"].as_str().unwrap();
    for outside in ["../secret", "..", "/etc/passwd", ""] {
        error(json!({ "call": "add", "name": outside }));
    }
    assert!(error(json!({ "call": "add", "name": name })).starts_with("Cannot read"));
    // A file that is not what its name says is not kept, so that it is downloaded again.
    fs::write(setup.join(name), b"not a setup file").unwrap();
    error(json!({ "call": "add", "name": name }));
    assert!(!setup.join(name).exists());
    fs::remove_dir_all(&setup).unwrap();
}
