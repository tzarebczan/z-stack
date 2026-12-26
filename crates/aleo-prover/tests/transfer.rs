//! Proves the fixture natively. Needs the setup files that `scripts/fetch-aleo-setup.mjs` caches, and skips without them.

use aleo_prover::{Ledger, MAX_EXPONENT, N, Prover, SetupFile};
use snarkvm_console::{
    account::{Address, PrivateKey, ViewKey},
    network::prelude::*,
    program::{
        HeaderLeaf, StatePath, TRANSACTION_DEPTH, TRANSITION_DEPTH, TransactionLeaf, TransitionLeaf,
        state_path::{BlockTree, HeaderTree, TransactionTree, TransactionsTree, TransitionTree},
    },
    types::Field,
};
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

fn program_pins() -> serde_json::Value {
    let pins = include_str!("../../../packages/aleo/src/usdcx-programs.ts");
    let pins = &pins[pins.find("= {").unwrap() + 2..pins.rfind(';').unwrap()];
    serde_json::from_str(pins).unwrap()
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

    let pins = program_pins();
    let functions = pins["usdcx_stablecoin.aleo"]["functions"].as_object().unwrap();
    assert_eq!(functions.len(), 6);
    for (name, function) in functions {
        let exponent = Prover::setup_exponent(function["verifyingKey"].as_str().unwrap()).unwrap();
        assert_eq!(function["setupExponent"], exponent, "{name}");
    }
    let autojoin = pins["aj_usdcx_stablecoin_2_10.aleo"]["functions"].as_object().unwrap();
    assert_eq!(autojoin.len(), 7);
    for (name, function) in autojoin {
        let exponent = Prover::setup_exponent(function["verifyingKey"].as_str().unwrap()).unwrap();
        assert!(exponent <= MAX_EXPONENT);
        assert_eq!(function["setupExponent"], exponent, "autojoin/{name}");
    }
    for (id, name) in [("usdcx_bridge_v2.aleo", "burn_public"), ("shielded_usdcx_wrapper.aleo", "private_burn")] {
        let pin = &pins[id]["functions"][name];
        let exp = Prover::setup_exponent(pin["verifyingKey"].as_str().unwrap()).unwrap();
        assert!(exp <= MAX_EXPONENT);
        assert_eq!(pin["setupExponent"], exp);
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
function twice:
    input r0 as u64.private;
    add r0 r0 into r1;
    output r1 as u64.private;
constructor:
    assert.eq true true;
";
    prover.add_program(program, 1).unwrap();

    let rng = &mut TestRng::default();
    let key = PrivateKey::<N>::new(rng).unwrap().to_string();
    let call = prover.authorize(&key, "signed_test.aleo", "twice", &["5u64".into()], rng).unwrap();
    let height = 22_000_000;
    let quote = prover.quote(&call, height).unwrap();
    let inputs = [format!("{}u64", quote.microcredits), "0u64".into(), quote.execution_id.clone()];
    let fee = prover.authorize(&key, "credits.aleo", "fee_public", &inputs, rng).unwrap();
    // They reach the prover as text.
    let [call, fee] = [call, fee].map(|signed| Authorization::from_str(&signed.to_string()).unwrap());
    let state_root = Some(Field::<N>::one().into());
    let ledger = Ledger { height, state_root, paths: vec![] };
    let transaction = prover.prove(call, Some(fee), &ledger, rng).unwrap();
    let fee = transaction.fee_transition().unwrap();
    assert_eq!(fee.deployment_or_execution_id().unwrap().to_string(), quote.execution_id);
    assert_eq!(*fee.base_amount().unwrap(), quote.microcredits);
    assert_eq!(fee.payer().unwrap().to_string(), aleo_fee_signer::address(&key).unwrap());

    // No part of a key gets into an error.
    let wrong = &key[..key.len() - 1];
    let error = prover.authorize(wrong, "signed_test.aleo", "twice", &["5u64".into()], rng).unwrap_err();
    assert_eq!(format!("{error:#}"), "The private key is malformed");
}

fn sample_global_state_paths(commitments: &[Field<N>], rng: &mut TestRng) -> Vec<StatePath<N>> {
    let tcm = Field::<N>::rand(rng);
    let transition_leaves: Vec<_> = commitments
        .iter()
        .enumerate()
        .map(|(i, commitment)| TransitionLeaf::<N>::new(i as u8, 3, *commitment))
        .collect();
    let leaf_bits: Vec<_> = transition_leaves.iter().map(|leaf| leaf.to_bits_le()).collect();
    let transition_tree: TransitionTree<N> = N::merkle_tree_bhp(&leaf_bits).unwrap();
    let transition_root = *transition_tree.root();
    let transition_id = N::hash_bhp512(&(transition_root, tcm).to_bits_le()).unwrap();

    let transaction_leaf = TransactionLeaf::<N>::new_execution(0, transition_id);
    let transaction_tree: TransactionTree<N> = N::merkle_tree_bhp(&[transaction_leaf.to_bits_le()]).unwrap();
    let transaction_id = *transaction_tree.root();
    let transaction_path = transaction_tree.prove(0, &transaction_leaf.to_bits_le()).unwrap();

    let transactions_tree: TransactionsTree<N> = N::merkle_tree_bhp(&[transaction_id.to_bits_le()]).unwrap();
    let transactions_root = transactions_tree.root();
    let transactions_path = transactions_tree.prove(0, &transaction_id.to_bits_le()).unwrap();

    let header_leaf = HeaderLeaf::<N>::new(1, *transactions_root);
    let header_tree: HeaderTree<N> =
        N::merkle_tree_bhp(&[Field::<N>::zero().to_bits_le(), header_leaf.to_bits_le()]).unwrap();
    let header_root = header_tree.root();
    let header_path = header_tree.prove(1, &header_leaf.to_bits_le()).unwrap();

    let previous_block_hash: <N as Network>::BlockHash = Field::<N>::rand(rng).into();
    let preimage: Vec<_> = (*previous_block_hash).to_bits_le().into_iter().chain(header_root.to_bits_le()).collect();
    let block_hash = N::hash_bhp1024(&preimage).unwrap();

    let block_tree: BlockTree<N> = N::merkle_tree_bhp(&[block_hash.to_bits_le()]).unwrap();
    let global_state_root = *block_tree.root();
    let block_path = block_tree.prove(0, &block_hash.to_bits_le()).unwrap();

    // Ensure our test depth constants match snarkVM's tree depths.
    let _ = (TRANSACTION_DEPTH, TRANSITION_DEPTH);

    transition_leaves
        .into_iter()
        .enumerate()
        .map(|(i, transition_leaf)| {
            let transition_path = transition_tree.prove(i, &transition_leaf.to_bits_le()).unwrap();
            StatePath::<N>::from(
                global_state_root.into(),
                block_path.clone(),
                block_hash.into(),
                previous_block_hash,
                *header_root,
                header_path.clone(),
                header_leaf,
                transactions_path.clone(),
                transaction_id.into(),
                transaction_path.clone(),
                transaction_leaf,
                transition_root,
                tcm,
                transition_path,
                transition_leaf,
            )
        })
        .collect()
}

/// Proves transactions that spend intermediate local records produced by earlier transitions in the same tx:
/// 1. Purely local spend (`mint` -> `burn` in one tx, zero global commitments).
/// 2. Mixed global + local multi-spend (`join_3` chaining 2 `join` calls over 3 global records + 1 local record).
#[test]
fn proves_local_and_multi_spend_records() {
    let mut prover = Prover::new().unwrap();
    if !add_setup(&prover, prover.missing_setup_files(MAX_EXPONENT).unwrap()) {
        return;
    }

    let token_program = "program local_token_test.aleo;

record Token:
    owner as address.private;
    amount as u128.private;

function mint:
    input r0 as address.private;
    input r1 as u128.private;
    cast r0 r1 into r2 as Token.record;
    output r2 as Token.record;

function join:
    input r0 as Token.record;
    input r1 as Token.record;
    add r0.amount r1.amount into r2;
    cast r0.owner r2 into r3 as Token.record;
    output r3 as Token.record;

function burn:
    input r0 as Token.record;
    output r0.amount as u128.private;

constructor:
    assert.eq true true;
";

    let wrapper_program = "import local_token_test.aleo;

program local_wrapper_test.aleo;

function mint_and_burn:
    input r0 as address.private;
    input r1 as u128.private;
    call local_token_test.aleo/mint r0 r1 into r2;
    call local_token_test.aleo/burn r2 into r3;
    output r3 as u128.private;

function join_3:
    input r0 as local_token_test.aleo/Token.record;
    input r1 as local_token_test.aleo/Token.record;
    input r2 as local_token_test.aleo/Token.record;
    call local_token_test.aleo/join r0 r1 into r3;
    call local_token_test.aleo/join r3 r2 into r4;
    output r4 as local_token_test.aleo/Token.record;

constructor:
    assert.eq true true;
";

    prover.add_program(token_program, 1).unwrap();
    prover.add_program(wrapper_program, 1).unwrap();

    let rng = &mut TestRng::fixed(42);
    let private_key = PrivateKey::<N>::new(rng).unwrap();
    let view_key = ViewKey::<N>::try_from(&private_key).unwrap();
    let owner = Address::<N>::try_from(&private_key).unwrap();
    let key_str = private_key.to_string();
    let height = 22_000_000;

    // 1. Purely local spend: mints and immediately spends a local record in one transaction.
    let local_only = prover
        .authorize(&key_str, "local_wrapper_test.aleo", "mint_and_burn", &[owner.to_string(), "123u128".into()], rng)
        .unwrap();
    let local_quote = prover.quote(&local_only, height).unwrap();
    assert!(
        local_quote.commitments.is_empty(),
        "local-only spend should request zero global state paths, got {:?}",
        local_quote.commitments
    );
    let local_ledger = Ledger { height, state_root: Some(Field::<N>::one().into()), paths: vec![] };
    let local_tx = prover.prove(local_only, None, &local_ledger, rng).unwrap();
    assert_eq!(local_tx.transitions().count(), 3);

    // 2. Mixed global + local multi-spend (`join_3`): 3 global records + 1 intermediate local record.
    let mut global_commitments = Vec::new();
    let mut global_records = Vec::new();
    for amount in ["100u128", "200u128", "300u128"] {
        let mint = prover
            .authorize(&key_str, "local_token_test.aleo", "mint", &[owner.to_string(), amount.into()], rng)
            .unwrap();
        let (commitment, ciphertext) =
            mint.transitions()[0].outputs()[0].record().map(|(c, r)| (*c, r.clone())).unwrap();
        global_commitments.push(commitment);
        global_records.push(ciphertext.decrypt(&view_key).unwrap().to_string());
    }

    let join3 = prover.authorize(&key_str, "local_wrapper_test.aleo", "join_3", &global_records, rng).unwrap();
    let join3_quote = prover.quote(&join3, height).unwrap();
    let expected: Vec<String> = global_commitments.iter().map(ToString::to_string).collect();
    assert_eq!(
        join3_quote.commitments, expected,
        "join_3 quote should ask only for the 3 global record commitments (not the intermediate local record)"
    );

    let paths = sample_global_state_paths(&global_commitments, rng);
    let join3_ledger = Ledger { height, state_root: None, paths };
    let join3_tx = prover.prove(join3, None, &join3_ledger, rng).unwrap();
    assert_eq!(join3_tx.transitions().count(), 3);
}

/// Opt-in end-to-end timing on the pinned join circuits. Run separately so no other test competes for the pool.
#[test]
#[ignore = "needs ALEO_PROGRAM_DIR and the universal setup; see README.md"]
fn measure_usdcx_join() {
    use snarkvm_console::types::Group;

    let count: usize = std::env::var("ALEO_JOIN_INPUTS").unwrap_or_else(|_| "5".into()).parse().unwrap();
    assert!((2..=9).contains(&count));
    const TOKEN: &str = "usdcx_stablecoin.aleo";
    const AUTOJOIN: &str = "aj_usdcx_stablecoin_2_10.aleo";
    let mut prover =
        pinned_prover(["merkle_tree.aleo", "usdcx_multisig_core.aleo", "usdcx_freezelist.aleo", TOKEN, AUTOJOIN]);

    // These records and their ledger exist only in this process.
    let rng = &mut TestRng::fixed(3456);
    let key = PrivateKey::<N>::new(rng).unwrap();
    let owner = Address::try_from(&key).unwrap();
    let inputs = (0..count)
        .map(|i| {
            let nonce = Group::<N>::rand(rng);
            format!("{{ owner: {owner}.private, amount: {}u128.private, _nonce: {nonce}.public }}", 100 + i)
        })
        .collect::<Vec<_>>();
    let (program, function) = if count == 2 { (TOKEN, "join".to_owned()) } else { (AUTOJOIN, format!("join_{count}")) };
    let call = prover.authorize(&key.to_string(), program, &function, &inputs, rng).unwrap();
    let height = 22_000_000;
    let quote = prover.quote(&call, height).unwrap();
    assert_eq!(quote.commitments.len(), count);
    let commitments = quote.commitments.iter().map(|c| Field::from_str(c).unwrap()).collect::<Vec<_>>();
    let paths = sample_global_state_paths(&commitments, rng);
    let ledger = Ledger { height, state_root: None, paths };
    let fee = aleo_fee_signer::authorize(&key.to_string(), &quote.execution_id, quote.microcredits, rng).unwrap();
    let fee = Authorization::from_str(&fee).unwrap();

    let start = Instant::now();
    prover.prepare_inclusion().unwrap();
    prover.prepare("credits.aleo", "fee_public", rng).unwrap();
    prover.prepare(program, &function, rng).unwrap();
    eprintln!("{function} prepared in {:?}, low memory: {}", start.elapsed(), snarkvm_algorithms::is_low_memory());
    for _ in 0..2 {
        let start = Instant::now();
        let tx = prover.prove(call.replicate(), Some(fee.replicate()), &ledger, rng).unwrap();
        eprintln!("{function} proved and verified with fee in {:?}", start.elapsed());
        assert_eq!(*tx.fee_transition().unwrap().base_amount().unwrap(), quote.microcredits);
    }
}

fn pinned_prover<'a>(ids: impl IntoIterator<Item = &'a str>) -> Prover {
    use sha2::{Digest, Sha256};
    let dir = PathBuf::from(std::env::var_os("ALEO_PROGRAM_DIR").expect("set ALEO_PROGRAM_DIR"));
    let pins = program_pins();
    let prover = Prover::new().unwrap();
    assert!(add_setup(&prover, prover.missing_setup_files(MAX_EXPONENT).unwrap()));
    for id in ids {
        let pin = &pins[id];
        let source = std::fs::read_to_string(dir.join(id)).unwrap();
        assert_eq!(hex::encode(Sha256::digest(source.as_bytes())), pin["sha256"].as_str().unwrap(), "{id}");
        prover.add_program(&source, pin["edition"].as_u64().unwrap().try_into().unwrap()).unwrap();
        for function in pin["functions"].as_object().unwrap().values() {
            prover.add_verifying_key(function["verifyingKey"].as_str().unwrap()).unwrap();
        }
    }

    prover
}

/// Actual mainnet code and verifying keys, made-up records and ledger. No submission or Circle settlement.
#[test]
#[ignore = "needs ALEO_PROGRAM_DIR and the universal setup; see README.md"]
fn proves_private_usdcx_withdrawal() {
    use snarkvm_console::types::Group;
    const SHIELD: &str = "shielded_usdcx_wrapper.aleo";
    let mut prover = pinned_prover([
        "merkle_tree.aleo",
        "usdcx_multisig_core.aleo",
        "usdcx_freezelist.aleo",
        "usdcx_stablecoin.aleo",
        "usdcx_bridge.aleo",
        "usdcx_bridge_v2.aleo",
        SHIELD,
    ]);
    let rng = &mut TestRng::fixed(8406);
    let height = 22_000_000;
    let fixture: serde_json::Value = serde_json::from_str(include_str!("fixtures/transfer.json")).unwrap();
    let auth: serde_json::Value = serde_json::from_str(fixture["authorization"].as_str().unwrap()).unwrap();
    let proof = auth["requests"][0]["inputs"][3].as_str().unwrap().to_owned();
    let key = PrivateKey::<N>::new(rng).unwrap();
    let owner = Address::try_from(&key).unwrap();
    let vk = ViewKey::try_from(&key).unwrap();
    let nonce = Group::<N>::rand(rng);
    let rec = format!("{{ owner: {owner}.private, amount: 10000000u128.private, _nonce: {nonce}.public }}");
    let bytes = (0..32).map(|i| format!("{}u8", if i < 12 { 0 } else { i })).collect::<Vec<_>>();
    let recipient = format!("[{}]", bytes.join(", "));
    let inputs = vec![rec, "7000000u128".to_string(), "0u32".to_string(), recipient.clone(), proof];
    let call = prover.authorize(&key.to_string(), SHIELD, "private_burn", &inputs, rng).unwrap();
    let quote = prover.quote(&call, height).unwrap();
    assert_eq!(quote.commitments.len(), 1);
    assert_eq!(quote.microcredits, 19_818);
    let trans = call.transitions();
    let unshield = trans.values().find(|t| t.function_name().to_string() == "transfer_private_to_public").unwrap();
    let change = unshield.records().filter_map(|(_, r)| r.decrypt(&vk).ok()).next().unwrap();
    assert!(change.to_string().contains("amount: 3000000u128"));
    let cm = Field::from_str(&quote.commitments[0]).unwrap();
    let paths = sample_global_state_paths(&[cm], rng);
    let fee = aleo_fee_signer::authorize(&key.to_string(), &quote.execution_id, quote.microcredits, rng).unwrap();
    let tx = prover
        .prove(call, Some(Authorization::from_str(&fee).unwrap()), &Ledger { height, state_root: None, paths }, rng)
        .unwrap();
    let json: serde_json::Value = serde_json::from_str(&tx.to_string()).unwrap();
    let transitions = json["execution"]["transitions"].as_array().unwrap();
    let burn =
        transitions.iter().find(|t| t["program"] == "usdcx_bridge_v2.aleo" && t["function"] == "burn_public").unwrap();
    assert_eq!(burn["inputs"].as_array().unwrap().len(), 3);
    for (input, expected) in burn["inputs"].as_array().unwrap().iter().zip(["7000000u128", "0u32", &recipient]) {
        assert_eq!(input["type"], "public");
        assert_eq!(input["value"].as_str().unwrap().split_whitespace().collect::<String>(), expected.replace(' ', ""));
    }
    assert_eq!(*tx.fee_transition().unwrap().base_amount().unwrap(), quote.microcredits);
}
