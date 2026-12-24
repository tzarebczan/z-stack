//! `fixtures/accounts.json` holds what @provablehq/sdk 0.13.2 returned for the public BIP-39 test phrase and three
//! made-up seeds, with hashes in place of the keys. `fixtures/programs.json` holds the programs as deployed on mainnet.

use aleo_signer::{Account, N, Signer, account, decrypt_record};
use sha2::{Digest as _, Sha256};
use snarkvm_console::{
    network::prelude::*,
    program::{Plaintext, Record},
    types::Scalar,
};
use snarkvm_synthesizer_process::Authorization;
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    time::Instant,
};

const USDCX: &str = "usdcx_stablecoin.aleo";

fn accounts() -> serde_json::Value {
    serde_json::from_str(include_str!("fixtures/accounts.json")).unwrap()
}

fn text(value: &serde_json::Value) -> String {
    value.as_str().unwrap().to_string()
}

fn bytes(hex: &str) -> Vec<u8> {
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

fn sha256(text: &str) -> String {
    Sha256::digest(text).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The account of an entry in `accounts.json`.
fn derive(entry: &serde_json::Value) -> Account {
    account(&bytes(entry["seed"].as_str().unwrap())).unwrap()
}

fn signer() -> Signer {
    let signer = Signer::new().unwrap();
    let programs: Vec<serde_json::Value> = serde_json::from_str(include_str!("fixtures/programs.json")).unwrap();
    for program in &programs {
        signer.add_program(&text(&program["source"]), program["edition"].as_u64().unwrap() as u16).unwrap();
    }
    signer
}

/// A record that `address` could have received, encrypted and in plain.
fn token(address: &str, amount: u64, rng: &mut TestRng) -> (String, String) {
    let randomizer = Scalar::<N>::rand(rng);
    let nonce = N::g_scalar_multiply(&randomizer);
    let plain = format!(
        "{{ owner: {address}.private, amount: {amount}u128.private, _nonce: {nonce}.public, _version: 1u8.public }}"
    );
    let record = Record::<N, Plaintext<N>>::from_str(&plain).unwrap();
    (record.encrypt(randomizer).unwrap().to_string(), record.to_string())
}

#[test]
fn derives_the_accounts_the_sdk_does() {
    let fixture = accounts();
    let edge = fixture["edge"].as_array().unwrap();
    for wanted in std::iter::once(&fixture["account"]).chain(edge) {
        let got = derive(wanted);
        assert_eq!(sha256(&got.private_key), text(&wanted["privateKeySha256"]));
        assert_eq!(sha256(&got.view_key), text(&wanted["viewKeySha256"]));
        assert_eq!(got.address, text(&wanted["address"]));
    }
    assert!(account(&[0; 31]).is_err());
}

#[test]
fn opens_only_its_own_records() {
    let fixture = accounts();
    let rng = &mut TestRng::default();
    let (own, other) = (derive(&fixture["account"]), derive(&fixture["edge"][0]));
    let (encrypted, plain) = token(&own.address, 5_000_000, rng);
    assert_eq!(decrypt_record(&encrypted, &own.view_key).unwrap(), Some(plain));
    assert_eq!(decrypt_record(&encrypted, &other.view_key).unwrap(), None);
    // One changed character fails the checksum.
    let end = if encrypted.ends_with('q') { "p" } else { "q" };
    let damaged = format!("{}{end}", &encrypted[..encrypted.len() - 1]);
    assert!(decrypt_record(&damaged, &own.view_key).is_err());

    // No part of a key gets into an error.
    let key = &own.view_key;
    let error = decrypt_record(&encrypted, &key[..key.len() - 1]).unwrap_err();
    assert_eq!(format!("{error:#}"), "The view key is malformed");
}

#[test]
fn signs_usdcx_transfers() {
    let fixture = accounts();
    let rng = &mut TestRng::default();
    let started = Instant::now();
    let signer = signer();
    eprintln!("programs: {:?}", started.elapsed());
    let (own, to) = (derive(&fixture["account"]), text(&fixture["edge"][2]["address"]));
    let (key, address) = (own.private_key, own.address);
    let (_, record) = token(&address, 5_000_000, rng);
    let proof = text(&fixture["freezeList"]["proof"]);

    let calls = [
        ("transfer_public", vec![to.clone(), "1000000u128".into()]),
        ("transfer_private", vec![to, "1000000u128".into(), record.clone(), proof]),
    ];
    for (function, inputs) in &calls {
        let started = Instant::now();
        let signed = signer.authorize(&key, USDCX, function, inputs, rng).unwrap();
        eprintln!("{function}: {:?}", started.elapsed());
        let json = signed.to_string();
        assert!(!json.contains(&key));
        // Reading it back checks every transition against its ID.
        let read = Authorization::<N>::from_str(&json).unwrap();
        assert_eq!(read, signed);
        let request = read.peek_next().unwrap();
        assert_eq!(request.signer().to_string(), address);
        assert_eq!(
            (request.program_id().to_string(), request.function_name().to_string()),
            (USDCX.into(), function.to_string())
        );
        assert_eq!(request.inputs().len(), inputs.len());
    }

    // More than the record holds: the program fails, which snarkVM turns into a panic.
    let mut inputs = calls[1].1.clone();
    inputs[1] = "5000001u128".into();
    let attempt = AssertUnwindSafe(|| signer.authorize(&key, USDCX, "transfer_private", &inputs, rng));
    assert!(catch_unwind(attempt).is_err());

    // Someone else's record.
    let other = derive(&fixture["edge"][0]).private_key;
    assert!(signer.authorize(&other, USDCX, "transfer_private", &calls[1].1, rng).is_err());

    let error = signer.authorize(&key[..key.len() - 1], USDCX, "transfer_public", &calls[0].1, rng).unwrap_err();
    assert_eq!(format!("{error:#}"), "The private key is malformed");
}

/// The private transfer pays the recipient and returns the rest, which only their view keys open.
#[test]
fn a_private_transfer_splits_the_record() {
    let fixture = accounts();
    let rng = &mut TestRng::default();
    let signer = signer();
    let (own, to) = (derive(&fixture["account"]), derive(&fixture["edge"][2]));
    let (_, record) = token(&own.address, 5_000_000, rng);
    let inputs = [to.address.clone(), "1000000u128".into(), record, text(&fixture["freezeList"]["proof"])];
    let signed = signer.authorize(&own.private_key, USDCX, "transfer_private", &inputs, rng).unwrap();
    let transitions = signed.transitions();
    let amounts = |account: &Account| -> Vec<String> {
        let records = transitions.values().flat_map(|t| t.records()).map(|(_, record)| record.to_string());
        records
            .filter_map(|record| decrypt_record(&record, &account.view_key).unwrap())
            .filter_map(|plain| plain.split("amount: ").nth(1).map(|rest| rest.split('u').next().unwrap().to_string()))
            .collect()
    };
    assert_eq!(amounts(&to), ["1000000"]);
    assert_eq!(amounts(&own), ["4000000"]);
}
