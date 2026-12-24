use aleo_fee_signer::{address, authorize, inspect};
use serde_json::{Value, json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../tests/fixtures/transfer.json")).unwrap()
}

/// The transitions of the fixture's transfer.
fn transitions() -> Value {
    let authorization: Value = serde_json::from_str(fixture()["authorization"].as_str().unwrap()).unwrap();
    authorization["transitions"].clone()
}

#[test]
fn names_the_execution_and_its_calls() {
    let inspection = inspect(&transitions().to_string()).unwrap();
    assert_eq!(inspection.calls.len(), 1);
    assert_eq!(inspection.calls[0].program, "usdcx_like.aleo");
    assert_eq!(inspection.calls[0].function, "transfer_private");
    assert_eq!(inspection.calls[0].inputs, ["private", "private", "record", "private"]);
    assert_eq!(inspection.calls[0].outputs, ["record", "record", "record", "future"]);

    // The fixture's fee names the same execution.
    let fee: Value = serde_json::from_str(fixture()["fee"].as_str().unwrap()).unwrap();
    assert!(fee["transitions"][0].to_string().contains(&inspection.execution_id));
}

#[test]
fn refuses_transitions_that_claim_another_function() {
    for (field, value) in [("program", "usdcx_stablecoin.aleo"), ("function", "transfer_public")] {
        let mut transitions = transitions();
        transitions[0][field] = json!(value);
        // The ID does not commit to these names, so this is not caught while parsing.
        let error = inspect(&transitions.to_string()).unwrap_err().to_string();
        assert!(error.starts_with("A transition is not a call of"), "{error}");
    }
    let mut transitions = transitions();
    transitions[0]["tcm"] = json!("1field");
    assert!(inspect(&transitions.to_string()).is_err());
    assert!(inspect("[]").is_err());
}

#[test]
fn keeps_the_key_out_of_errors() {
    let rng = &mut rand::rng();
    let key = "APrivateKey1zkpNotAKey";
    let error = format!("{:?}", authorize(key, "1field", 1, rng).unwrap_err());
    assert!(!error.contains(key), "{error}");
    assert!(address(key).is_err());
}

#[test]
fn refuses_a_fee_for_nothing() {
    let rng = &mut rand::rng();
    let key =
        snarkvm_console::account::PrivateKey::<snarkvm_console::network::MainnetV0>::new(rng).unwrap().to_string();
    assert!(authorize(&key, "0field", 1, rng).is_err());
    assert!(authorize(&key, "1field", 0, rng).is_err());
    assert!(authorize(&key, "1field", 1, rng).is_ok());
}
