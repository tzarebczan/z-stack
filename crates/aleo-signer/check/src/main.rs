//! Signs each USDCx call a wallet makes with `aleo-signer`, then proves and verifies them with `aleo-prover`
//! against a made-up ledger. Nothing is sent, and the accounts are test vectors.
//!
//!   node scripts/fetch-aleo-setup.mjs <directory>
//!   cargo run --release --manifest-path crates/aleo-signer/check/Cargo.toml -- <directory>

use aleo_prover::{Ledger, MAX_EXPONENT, N, Prover};
use anyhow::{Context, Result, ensure};
use snarkvm_console::{
    network::prelude::*,
    program::{
        BlockTree, HeaderLeaf, HeaderTree, Plaintext, Record, StatePath, TransactionLeaf, TransactionTree,
        TransactionsTree, TransitionLeaf, TransitionTree,
    },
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
    let mut record = |amount: u128| -> Result<String> {
        let nonce = N::g_scalar_multiply(&Scalar::<N>::rand(rng));
        let text = format!(
            "{{ owner: {address}.private, amount: {amount}u128.private, _nonce: {nonce}.public, _version: 1u8.public }}"
        );
        Ok(Record::<N, Plaintext<N>>::from_str(&text)?.to_string())
    };
    let amount = || "1000000u128".to_string();
    let proof = || text(&accounts["freezeList"]["proof"]);
    let calls = [
        ("transfer_public", vec![to.clone(), amount()]),
        ("transfer_public_to_private", vec![address.clone(), amount()]),
        ("transfer_private", vec![to.clone(), amount(), record(5_000_000)?, proof()]),
        ("transfer_private_to_public", vec![to, amount(), record(1_000_000)?, proof()]),
        ("join", vec![record(2_000_000)?, record(3_000_000)?]),
    ];
    let height = accounts["height"].as_u64().unwrap() as u32;
    for (function, inputs) in calls {
        // It reaches a prover as text.
        let call = signer.authorize(&key, USDCX, function, &inputs, rng)?.to_string();
        let call = Authorization::<N>::from_str(&call)?;
        let signed: Vec<_> = call.transitions().keys().copied().collect();
        let quote = prover.quote(&call, height)?;
        let commitments = quote.commitments.iter().map(|c| Field::<N>::from_str(c)).collect::<Result<Vec<_>>>()?;
        let paths = ledger(&commitments, rng)?;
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

/// Proofs that a ledger of one block, whose only transaction made these records, holds each of them.
///
/// snarkVM's `sample_global_state_path` does this for one record.
fn ledger(commitments: &[Field<N>], rng: &mut TestRng) -> Result<Vec<StatePath<N>>> {
    if commitments.is_empty() {
        return Ok(Vec::new());
    }
    let tcm = Field::rand(rng);
    let leaves: Vec<_> = (0..).zip(commitments).map(|(index, c)| TransitionLeaf::new(index, 3, *c)).collect();
    let bits: Vec<_> = leaves.iter().map(|leaf| leaf.to_bits_le()).collect();
    let transition_tree: TransitionTree<N> = N::merkle_tree_bhp(&bits)?;
    let transition_root = *transition_tree.root();
    let transition_id = N::hash_bhp512(&(transition_root, tcm).to_bits_le())?;

    let transaction_leaf = TransactionLeaf::new_execution(0, transition_id);
    let transaction_tree: TransactionTree<N> = N::merkle_tree_bhp(&[transaction_leaf.to_bits_le()])?;
    let transaction_id = *transaction_tree.root();
    let transactions_tree: TransactionsTree<N> = N::merkle_tree_bhp(&[transaction_id.to_bits_le()])?;
    let header_leaf = HeaderLeaf::<N>::new(1, *transactions_tree.root());
    let header_tree: HeaderTree<N> = N::merkle_tree_bhp(&[Field::<N>::zero().to_bits_le(), header_leaf.to_bits_le()])?;
    let header_root = *header_tree.root();

    let previous_hash: <N as Network>::BlockHash = Field::<N>::rand(rng).into();
    let preimage: Vec<_> = (*previous_hash).to_bits_le().into_iter().chain(header_root.to_bits_le()).collect();
    let block_hash = N::hash_bhp1024(&preimage)?;
    let block_tree: BlockTree<N> = N::merkle_tree_bhp(&[block_hash.to_bits_le()])?;
    let state_root = *block_tree.root();

    leaves
        .into_iter()
        .zip(&bits)
        .enumerate()
        .map(|(index, (leaf, bits))| {
            Ok(StatePath::from(
                state_root.into(),
                block_tree.prove(0, &block_hash.to_bits_le())?,
                block_hash.into(),
                previous_hash,
                header_root,
                header_tree.prove(1, &header_leaf.to_bits_le())?,
                header_leaf,
                transactions_tree.prove(0, &transaction_id.to_bits_le())?,
                transaction_id.into(),
                transaction_tree.prove(0, &transaction_leaf.to_bits_le())?,
                transaction_leaf,
                transition_root,
                tcm,
                transition_tree.prove(index, bits)?,
                leaf,
            ))
        })
        .collect()
}
