//! Writes `tests/fixtures/transfer.json`: a signed private transfer of a stand-in for `usdcx_stablecoin.aleo`, its fee,
//! and a made-up ledger that holds the spent record. The accounts exist only here.
//!
//! The stand-in does what the real transfer's circuit does, instruction for instruction in the parts that cost: two
//! 16-level freeze-list paths and three records.

use anyhow::Result;
use snarkvm_circuit::AleoV0;
use snarkvm_console::{
    account::{Address, PrivateKey, ViewKey},
    network::{MainnetV0 as N, prelude::*},
    program::state_path::test_helpers::sample_global_state_path,
    types::Field,
};
use snarkvm_synthesizer_process::Process;
use snarkvm_synthesizer_program::Program;
use std::fmt::Write as _;

/// Counts registers while writing instructions.
struct Body {
    text: String,
    next: usize,
}

impl Body {
    /// Appends an instruction whose destination is `$d`, and returns the destination.
    fn op(&mut self, instruction: String) -> String {
        let to = format!("r{}", self.next);
        self.next += 1;
        writeln!(self.text, "    {}", instruction.replace("$d", &to)).unwrap();
        to
    }

    /// Recomputes the root of a padded path of up to 16 siblings.
    fn root(&mut self, proof: &str) -> String {
        let bit = self.op(format!("rem {proof}.leaf_index 2u32 into $d;"));
        let even = self.op(format!("is.eq {bit} 0u32 into $d;"));
        let left = self.op(format!("ternary {even} {proof}.siblings[0u32] {proof}.siblings[1u32] into $d;"));
        let right = self.op(format!("ternary {even} {proof}.siblings[1u32] {proof}.siblings[0u32] into $d;"));
        let pair = self.op(format!("cast 1field {left} {right} into $d as [field; 3u32];"));
        let mut hash = self.op(format!("hash.psd4 {pair} into $d as field;"));
        let mut levels = vec![];
        for level in 2..16 {
            let sibling = format!("{proof}.siblings[{level}u32]");
            let padding = self.op(format!("is.eq {sibling} 0field into $d;"));
            let index = self.op(format!("div {proof}.leaf_index {}u32 into $d;", 1u32 << (level - 1)));
            let bit = self.op(format!("rem {index} 2u32 into $d;"));
            let even = self.op(format!("is.eq {bit} 0u32 into $d;"));
            let left = self.op(format!("ternary {even} {hash} {sibling} into $d;"));
            let right = self.op(format!("ternary {even} {sibling} {hash} into $d;"));
            let pair = self.op(format!("cast 0field {left} {right} into $d as [field; 3u32];"));
            let next = self.op(format!("hash.psd4 {pair} into $d as field;"));
            levels.push((padding, std::mem::replace(&mut hash, next), level));
        }
        let mut root = hash;
        let mut depth = "16u32".to_string();
        for (padding, hash, level) in levels.iter().rev() {
            root = self.op(format!("ternary {padding} {hash} {root} into $d;"));
            depth = self.op(format!("ternary {padding} {level}u32 {depth} into $d;"));
        }
        root
    }
}

fn program(issuer: &str) -> String {
    let mut body = Body { text: String::new(), next: 4 };
    let root = body.root("r3[0u32]");
    let other = body.root("r3[1u32]");
    writeln!(body.text, "    assert.eq {root} {other};").unwrap();
    let owner = body.op("cast r2.owner into $d as field;".into());
    let above = body.op(format!("gt {owner} r3[0u32].siblings[0u32] into $d;"));
    let below = body.op(format!("lt {owner} r3[1u32].siblings[0u32] into $d;"));
    let between = body.op(format!("and {above} {below} into $d;"));
    writeln!(body.text, "    assert.eq {between} true;").unwrap();
    let next = body.op("add r3[0u32].leaf_index 1u32 into $d;".into());
    writeln!(body.text, "    assert.eq {next} r3[1u32].leaf_index;").unwrap();
    let change = body.op("sub r2.amount r1 into $d;".into());
    let change = body.op(format!("cast r2.owner {change} into $d as Token.record;"));
    let sent = body.op("cast r0 r1 into $d as Token.record;".into());
    let report = body.op(format!("cast {issuer} r1 r2.owner r0 into $d as ComplianceRecord.record;"));
    let future = body.op(format!("async transfer_private {root} into $d;"));
    format!(
        "program usdcx_like.aleo;

struct MerkleProof:
    siblings as [field; 16u32];
    leaf_index as u32;

record Token:
    owner as address.private;
    amount as u128.private;

record ComplianceRecord:
    owner as address.private;
    amount as u128.private;
    sender as address.private;
    recipient as address.private;

mapping root:
    key as u8.public;
    value as field.public;

function transfer_private:
    input r0 as address.private;
    input r1 as u128.private;
    input r2 as Token.record;
    input r3 as [MerkleProof; 2u32].private;
{}    output {report} as ComplianceRecord.record;
    output {change} as Token.record;
    output {sent} as Token.record;
    output {future} as usdcx_like.aleo/transfer_private.future;

finalize transfer_private:
    input r0 as field.public;
    get.or_use root[1u8] 0field into r1;
    assert.neq r0 1field;

function mint:
    input r0 as address.private;
    input r1 as u128.private;
    cast r0 r1 into r2 as Token.record;
    output r2 as Token.record;

constructor:
    assert.eq true true;
",
        body.text
    )
}

fn main() -> Result<()> {
    let rng = &mut TestRng::fixed(7);
    let key = PrivateKey::<N>::new(rng)?;
    let owner = Address::try_from(&key)?;
    let recipient = Address::try_from(&PrivateKey::<N>::new(rng)?)?;

    let process = Process::<N>::load()?;
    let program = Program::<N>::from_str(&program(&recipient.to_string()))?;
    process.lock().add_program(&program)?;

    let mint = process.authorize::<AleoV0, _>(
        &key,
        program.id(),
        "mint",
        [owner.to_string(), "5000000u128".into()].into_iter(),
        rng,
    )?;
    let (commitment, record) = mint.transitions()[0].outputs()[0].record().map(|(c, r)| (*c, r.clone())).unwrap();
    let record = record.decrypt(&ViewKey::try_from(&key)?)?;

    // The freeze list holds only its two sentinels, so any address lies between them.
    let (low, high) = (Field::<N>::zero(), -Field::<N>::one());
    let padding = vec!["0field"; 14].join(", ");
    let proof = format!(
        "[{{ siblings: [{low}, {high}, {padding}], leaf_index: 0u32 }}, {{ siblings: [{high}, {low}, {padding}], leaf_index: 1u32 }}]"
    );
    let transfer = process.authorize::<AleoV0, _>(
        &key,
        program.id(),
        "transfer_private",
        [recipient.to_string(), "1500000u128".into(), record.to_string(), proof].into_iter(),
        rng,
    )?;
    // Paid by an account other than the sender's.
    let sponsor = PrivateKey::<N>::new(rng)?;
    let fee = process.authorize_fee_public::<AleoV0, _>(&sponsor, 5000, 0, transfer.to_execution_id()?, rng)?;
    let other_fee = process.authorize_fee_public::<AleoV0, _>(&sponsor, 5000, 0, Field::from_u64(1), rng)?;

    let fixture = serde_json::json!({
        // tests/transfer.rs names the right one if this changes.
        "verifyingKeys": { "transfer_private": "" },
        "programs": [{ "source": program.to_string(), "edition": 1 }],
        "authorization": transfer.to_string(),
        "fee": fee.to_string(),
        "otherFee": other_fee.to_string(),
        "height": 22_000_000,
        "paths": [sample_global_state_path::<N>(Some(commitment), rng)?.to_string()],
    });
    std::fs::write("tests/fixtures/transfer.json", serde_json::to_string_pretty(&fixture)? + "\n")?;
    Ok(())
}
