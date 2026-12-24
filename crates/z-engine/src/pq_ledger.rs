//! Post-quantum (ZIP 333) transparent coins found in ordinary compact blocks.
//!
//! The wallet downloads the same block ranges as every other wallet and matches its own
//! commitments locally, so no address, commitment or transaction ID leaves the device.
//!
//! The pinned `zakura-client-backend` predates lightwallet-protocol v0.7.0 and drops
//! `CompactTx.pqVin` and `pqVout` while decoding. The messages below read only those
//! fields; delete them once the pinned backend carries the fields itself.
//!
//! Coverage is separate from shielded scan progress. A ledger that does not reach the
//! scanned tip is *incomplete*, which callers must never present as an empty balance.

use prost::Message;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

use crate::error::{EngineError, Result};

const MAX_MONEY: u64 = 2_100_000_000_000_000;
const COINBASE_MATURITY: u32 = 100;
/// The only output format and signature scheme this wallet derives keys for.
const FORMAT_0: u32 = 0;
const SCHEME_BONSAI: u32 = 1;

#[derive(Clone, PartialEq, Message)]
pub(crate) struct PqBlock {
    #[prost(uint64, tag = "2")]
    pub height: u64,
    #[prost(bytes = "vec", tag = "3")]
    pub hash: Vec<u8>,
    #[prost(bytes = "vec", tag = "4")]
    pub prev_hash: Vec<u8>,
    #[prost(message, repeated, tag = "7")]
    pub vtx: Vec<PqTx>,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct PqTx {
    #[prost(uint64, tag = "1")]
    pub index: u64,
    #[prost(bytes = "vec", tag = "2")]
    pub txid: Vec<u8>,
    #[prost(message, repeated, tag = "10")]
    pub pq_vin: Vec<PqIn>,
    #[prost(message, repeated, tag = "11")]
    pub pq_vout: Vec<PqOut>,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct PqIn {
    #[prost(bytes = "vec", tag = "1")]
    pub prevout_txid: Vec<u8>,
    #[prost(uint32, tag = "2")]
    pub prevout_index: u32,
}

#[derive(Clone, PartialEq, Message)]
pub(crate) struct PqOut {
    #[prost(uint64, tag = "1")]
    pub value: u64,
    #[prost(uint32, tag = "2")]
    pub format: u32,
    #[prost(uint32, tag = "3")]
    pub scheme: u32,
    #[prost(bytes = "vec", tag = "4")]
    pub commitment: Vec<u8>,
    /// Outpoint index shared with the legacy outputs of the full transaction.
    #[prost(uint32, tag = "5")]
    pub index: u32,
}

fn failed(message: &str) -> EngineError {
    EngineError::Message(message.into())
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::new(), |mut out, byte| {
        let _ = write!(out, "{byte:02x}");
        out
    })
}

/// Explorer (reversed) byte order, matching every other wallet transaction ID.
fn display_txid(wire: &[u8]) -> String {
    let mut bytes = wire.to_vec();
    bytes.reverse();
    hex(&bytes)
}

/// Decode a length-delimited (u32 BE) compact-block blob, keeping only the PQ fields.
pub(crate) fn decode_blocks(mut bytes: &[u8]) -> Result<Vec<PqBlock>> {
    let mut blocks = Vec::new();
    while !bytes.is_empty() {
        let (length, rest) = bytes
            .split_first_chunk::<4>()
            .ok_or_else(|| failed("truncated compact-block length"))?;
        let length = u32::from_be_bytes(*length) as usize;
        if rest.len() < length {
            return Err(failed("truncated compact-block body"));
        }
        let (body, rest) = rest.split_at(length);
        blocks.push(
            PqBlock::decode(body)
                .map_err(|e| EngineError::Message(format!("compact block: {e}")))?,
        );
        bytes = rest;
    }
    Ok(blocks)
}

/// The last block whose PQ inputs and outputs were read. `hash` is wire-order hex.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PqCoverage {
    pub height: u32,
    pub hash: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PqLedgerCoin {
    /// Explorer byte order.
    pub txid: String,
    pub outpoint_n: u32,
    pub value_zat: u64,
    pub height: u32,
    /// Lowercase hex of the watched commitment that owns this coin.
    pub commitment: String,
    #[serde(default)]
    pub coinbase: bool,
    /// The mined transaction that spent the coin, and its height.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spent_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spent_height: Option<u32>,
}

/// Coins of the watched commitments, with the chain range they were read from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PqLedger {
    watch: BTreeSet<String>,
    #[serde(default)]
    coverage: Option<PqCoverage>,
    #[serde(default)]
    coins: Vec<PqLedgerCoin>,
}

impl PqLedger {
    /// An unscanned ledger. `None` unless every commitment is 32 bytes of hex.
    pub fn watching(commitments: impl IntoIterator<Item = String>) -> Option<Self> {
        let watch: BTreeSet<String> = commitments
            .into_iter()
            .map(|c| c.to_ascii_lowercase())
            .collect();
        let valid = |c: &String| c.len() == 64 && c.bytes().all(|b| b.is_ascii_hexdigit());
        (!watch.is_empty() && watch.iter().all(valid)).then_some(Self {
            watch,
            coverage: None,
            coins: Vec::new(),
        })
    }

    pub fn watches(&self, commitment: &str) -> bool {
        self.watch.contains(&commitment.to_ascii_lowercase())
    }

    pub fn same_watch(&self, other: &Self) -> bool {
        self.watch == other.watch
    }

    pub fn coverage(&self) -> Option<&PqCoverage> {
        self.coverage.as_ref()
    }

    pub fn coins(&self) -> &[PqLedgerCoin] {
        &self.coins
    }

    /// The next block to read. Scanning always starts at NU8 activation, whatever the
    /// wallet's birthday: the start then says nothing about the wallet, and a receiver
    /// restored from its seed cannot miss earlier coins.
    pub fn next_height(&self, activation: u32) -> u32 {
        self.coverage
            .as_ref()
            .map_or(activation, |c| c.height.saturating_add(1))
    }

    /// Every block a PQ coin could be in, up to `scanned`, has been read.
    pub fn complete_through(&self, activation: u32, scanned: u32) -> bool {
        self.next_height(activation) > scanned
    }

    /// Forget everything read, keeping the watched commitments.
    pub fn reset(&mut self) {
        self.coverage = None;
        self.coins.clear();
    }

    /// Drop state above `height`. `hash` is that block's hash on the kept chain; without
    /// it the remaining coverage cannot be tied to the chain, so the scan starts over.
    pub fn rewind(&mut self, height: u32, hash: Option<&str>) {
        if self.coverage.as_ref().is_none_or(|c| c.height <= height) {
            return;
        }
        let Some(hash) = hash else {
            self.reset();
            return;
        };
        self.coins.retain(|c| c.height <= height);
        for coin in &mut self.coins {
            if coin.spent_height.is_some_and(|h| h > height) {
                coin.spent_by = None;
                coin.spent_height = None;
            }
        }
        self.coverage = Some(PqCoverage {
            height,
            hash: hash.to_owned(),
        });
    }

    /// Read a contiguous range. The caller must know the range carries PQ data: a server
    /// without it sends the same blocks with the fields empty.
    ///
    /// Blocks already covered are skipped, and a range that starts past the next needed
    /// block is ignored, leaving the gap to a later pass. `known_hash` returns the
    /// wallet's own hash of a height, when it still has one. Nothing changes on error.
    pub(crate) fn apply(
        &mut self,
        blocks: &[PqBlock],
        activation: u32,
        scanned: u32,
        known_hash: impl Fn(u32) -> Option<String>,
    ) -> Result<()> {
        let next = self.next_height(activation);
        let blocks = &blocks[blocks
            .iter()
            .take_while(|b| b.height < u64::from(next))
            .count()..];
        if blocks.first().is_none_or(|b| b.height > u64::from(next)) {
            return Ok(());
        }
        let mut updated = self.clone();
        let mut previous = self
            .coverage
            .as_ref()
            .map(|c| c.hash.clone())
            .or_else(|| known_hash(next.saturating_sub(1)));
        for (block, height) in blocks.iter().zip(next..) {
            if block.height != u64::from(height)
                || height > scanned
                || block.hash.len() != 32
                || block.prev_hash.len() != 32
            {
                return Err(failed("pq range is not contiguous with scanned history"));
            }
            let hash = hex(&block.hash);
            if previous.is_some_and(|p| p != hex(&block.prev_hash))
                || known_hash(height).is_some_and(|known| known != hash)
            {
                return Err(failed("pq range does not match the scanned chain"));
            }
            updated.apply_block(block, height)?;
            updated.coverage = Some(PqCoverage {
                height,
                hash: hash.clone(),
            });
            previous = Some(hash);
        }
        *self = updated;
        Ok(())
    }

    fn apply_block(&mut self, block: &PqBlock, height: u32) -> Result<()> {
        for tx in &block.vtx {
            if tx.pq_vin.is_empty() && tx.pq_vout.is_empty() {
                continue;
            }
            if tx.txid.len() != 32
                || tx.pq_vin.iter().any(|i| i.prevout_txid.len() != 32)
                || tx.pq_vout.iter().any(|o| o.value > MAX_MONEY)
            {
                return Err(failed("invalid pq transaction data"));
            }
            let txid = display_txid(&tx.txid);
            for input in &tx.pq_vin {
                let prevout = display_txid(&input.prevout_txid);
                if let Some(coin) = self
                    .coins
                    .iter_mut()
                    .find(|c| c.txid == prevout && c.outpoint_n == input.prevout_index)
                {
                    if coin.spent_by.is_some() {
                        return Err(failed("pq coin spent twice"));
                    }
                    coin.spent_by = Some(txid.clone());
                    coin.spent_height = Some(height);
                }
            }
            for output in &tx.pq_vout {
                let commitment = hex(&output.commitment);
                if output.format != FORMAT_0
                    || output.scheme != SCHEME_BONSAI
                    || !self.watch.contains(&commitment)
                {
                    continue;
                }
                if self
                    .coins
                    .iter()
                    .any(|c| c.txid == txid && c.outpoint_n == output.index)
                {
                    return Err(failed("duplicate pq output"));
                }
                self.coins.push(PqLedgerCoin {
                    txid: txid.clone(),
                    outpoint_n: output.index,
                    value_zat: output.value,
                    height,
                    commitment,
                    coinbase: tx.index == 0,
                    spent_by: None,
                    spent_height: None,
                });
            }
        }
        Ok(())
    }

    /// Unspent coins a payment may use. Coinbase coins are left out: outside regtest they
    /// may only fund payments without transparent outputs, which includes PQ change.
    pub fn spendable(&self) -> impl Iterator<Item = &PqLedgerCoin> {
        self.coins
            .iter()
            .filter(|c| c.spent_by.is_none() && !c.coinbase)
    }

    /// Unspent mining rewards, split into (mature, immature) value at `scanned`.
    pub fn coinbase_zat(&self, scanned: u32) -> (u64, u64) {
        self.coins
            .iter()
            .filter(|c| c.spent_by.is_none() && c.coinbase)
            .fold((0, 0), |(mature, immature), c| {
                if scanned.saturating_sub(c.height) >= COINBASE_MATURITY {
                    (mature + c.value_zat, immature)
                } else {
                    (mature, immature + c.value_zat)
                }
            })
    }
}

#[cfg(all(test, feature = "native"))]
mod mainnet;

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) const OWN: [u8; 32] = [7; 32];
    const START: u32 = 10;

    pub(crate) fn encode(blocks: &[PqBlock]) -> Vec<u8> {
        blocks
            .iter()
            .flat_map(|b| {
                let body = b.encode_to_vec();
                [(body.len() as u32).to_be_bytes().to_vec(), body].concat()
            })
            .collect()
    }

    pub(crate) fn output(commitment: [u8; 32], value: u64, index: u32) -> PqOut {
        PqOut {
            value,
            format: 0,
            scheme: 1,
            commitment: commitment.to_vec(),
            index,
        }
    }

    fn block(height: u32, fork: u8, parent_fork: u8, vtx: Vec<PqTx>) -> PqBlock {
        PqBlock {
            height: height.into(),
            hash: [[height as u8; 31].as_slice(), &[fork]].concat(),
            prev_hash: [[(height - 1) as u8; 31].as_slice(), &[parent_fork]].concat(),
            vtx,
        }
    }

    fn receive(id: u8, index: u64, outputs: Vec<PqOut>) -> PqTx {
        PqTx {
            index,
            txid: vec![id; 32],
            pq_vin: vec![],
            pq_vout: outputs,
        }
    }

    fn spend(id: u8, of: u8, n: u32, outputs: Vec<PqOut>) -> PqTx {
        PqTx {
            pq_vin: vec![PqIn {
                prevout_txid: vec![of; 32],
                prevout_index: n,
            }],
            ..receive(id, 1, outputs)
        }
    }

    fn ledger() -> PqLedger {
        PqLedger::watching([hex(&OWN)]).unwrap()
    }

    fn apply(l: &mut PqLedger, blocks: &[PqBlock]) -> Result<()> {
        l.apply(&decode_blocks(&encode(blocks)).unwrap(), START, 200, |_| {
            None
        })
    }

    fn value(l: &PqLedger) -> u64 {
        l.spendable().map(|c| c.value_zat).sum()
    }

    #[derive(Deserialize)]
    struct Vectors {
        cases: Vec<Case>,
    }
    #[derive(Deserialize)]
    struct Case {
        name: String,
        activation: u32,
        scanned: u32,
        watch: Vec<String>,
        steps: Vec<Step>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Step {
        #[serde(default)]
        apply: Vec<String>,
        pq_data: Option<bool>,
        rewind: Option<Rewind>,
        #[serde(default)]
        error: bool,
        expect: Expected,
        complete: bool,
    }
    #[derive(Deserialize)]
    struct Rewind {
        height: u32,
        hash: Option<String>,
    }
    #[derive(Deserialize)]
    struct Expected {
        coverage: Option<PqCoverage>,
        coins: Vec<PqLedgerCoin>,
    }

    /// Engine-neutral cases; see `test-vectors/pq-compact/README.md`.
    #[test]
    fn matches_the_shared_vectors() {
        let vectors: Vectors = serde_json::from_str(include_str!(
            "../../../test-vectors/pq-compact/vectors.json"
        ))
        .unwrap();
        assert!(!vectors.cases.is_empty());
        for case in vectors.cases {
            let mut l = PqLedger::watching(case.watch).unwrap();
            for (i, step) in case.steps.into_iter().enumerate() {
                let at = format!("{}, step {i}", case.name);
                if let Some(rewind) = step.rewind {
                    l.rewind(rewind.height, rewind.hash.as_deref());
                }
                if step.pq_data == Some(true) {
                    let blob: Vec<u8> = step
                        .apply
                        .iter()
                        .flat_map(|block| {
                            let body = ::hex::decode(block).unwrap();
                            [(body.len() as u32).to_be_bytes().to_vec(), body].concat()
                        })
                        .collect();
                    let result = l.apply(
                        &decode_blocks(&blob).unwrap(),
                        case.activation,
                        case.scanned,
                        |_| None,
                    );
                    assert_eq!(result.is_err(), step.error, "{at}");
                }
                assert_eq!(l.coverage(), step.expect.coverage.as_ref(), "{at}");
                assert_eq!(l.coins(), step.expect.coins, "{at}");
                assert_eq!(
                    l.complete_through(case.activation, case.scanned),
                    step.complete,
                    "{at}"
                );
            }
        }
    }

    #[test]
    fn finds_receipts_spends_and_change_and_ignores_other_outputs() {
        let mut l = ledger();
        let mut foreign_scheme = output(OWN, 9, 4);
        foreign_scheme.scheme = 2;
        apply(
            &mut l,
            &[
                // Two legacy outputs come first, so this PQ output is outpoint 2.
                block(
                    10,
                    0,
                    0,
                    vec![receive(
                        1,
                        1,
                        vec![output(OWN, 500, 2), output([8; 32], 70, 3), foreign_scheme],
                    )],
                ),
                block(11, 0, 0, vec![]),
            ],
        )
        .unwrap();
        assert_eq!(l.coins().len(), 1);
        assert_eq!((l.coins()[0].outpoint_n, value(&l)), (2, 500));
        apply(
            &mut l,
            &[block(
                12,
                0,
                0,
                vec![spend(2, 1, 2, vec![output(OWN, 300, 0)])],
            )],
        )
        .unwrap();
        assert_eq!(l.coins()[0].spent_by.as_deref(), Some(&*"02".repeat(32)));
        assert_eq!(value(&l), 300, "only the change is left");
        assert!(l.complete_through(START, 12) && !l.complete_through(START, 13));
    }

    #[test]
    fn reorg_restores_spent_coins_and_drops_orphaned_ones() {
        let mut l = ledger();
        apply(
            &mut l,
            &[
                block(10, 0, 0, vec![receive(1, 1, vec![output(OWN, 500, 0)])]),
                block(11, 0, 0, vec![spend(2, 1, 0, vec![output(OWN, 300, 0)])]),
            ],
        )
        .unwrap();
        let kept = hex(&block(10, 0, 0, vec![]).hash);
        l.rewind(10, Some(&kept));
        assert_eq!((value(&l), l.next_height(START)), (500, 11));
        apply(&mut l, &[block(11, 1, 0, vec![])]).unwrap();
        assert_eq!(value(&l), 500);
        // Without the kept block's hash nothing ties the coins to the new chain.
        l.rewind(10, None);
        assert_eq!((l.coins().len(), l.next_height(START)), (0, START));
        assert!(!l.complete_through(START, 11), "not an empty balance");
    }

    #[test]
    fn rejects_bad_ranges_without_changing_anything() {
        let mut l = ledger();
        apply(&mut l, &[block(10, 0, 0, vec![])]).unwrap();
        let before = l.clone();
        let mut huge = output(OWN, MAX_MONEY + 1, 0);
        let paid = |out: PqOut| vec![receive(1, 1, vec![out])];
        for blocks in [
            vec![block(11, 0, 5, paid(output(OWN, 1, 0)))],
            vec![
                block(11, 0, 0, paid(output(OWN, 1, 0))),
                block(13, 0, 0, vec![]),
            ],
            vec![block(11, 0, 0, paid(std::mem::take(&mut huge)))],
            vec![block(
                11,
                0,
                0,
                vec![receive(1, 1, vec![output(OWN, 1, 0), output(OWN, 1, 0)])],
            )],
        ] {
            assert!(apply(&mut l, &blocks).is_err());
            assert_eq!(l, before);
        }
        // The wallet's own hash for a height wins over the server's.
        let fork = decode_blocks(&encode(&[block(11, 0, 0, vec![])])).unwrap();
        assert!(l
            .apply(&fork, START, 200, |h| (h == 11).then(|| "00".repeat(32)))
            .is_err());
        assert!(
            l.apply(&fork, START, 10, |_| None).is_err(),
            "past the scanned tip"
        );
        assert_eq!(l, before);
    }

    #[test]
    fn overlap_is_skipped_and_a_gap_is_left_for_the_rescan() {
        let mut l = ledger();
        let first = block(10, 0, 0, vec![receive(1, 1, vec![output(OWN, 500, 0)])]);
        apply(&mut l, &[block(12, 0, 0, vec![])]).unwrap();
        assert_eq!(l.coverage(), None);
        apply(&mut l, &[first.clone()]).unwrap();
        apply(
            &mut l,
            &[block(9, 0, 0, vec![]), first, block(11, 0, 0, vec![])],
        )
        .unwrap();
        assert_eq!((l.coins().len(), l.next_height(START)), (1, 12));
    }

    #[test]
    fn coinbase_is_reported_but_not_spendable() {
        let mut l = ledger();
        apply(
            &mut l,
            &[block(
                10,
                0,
                0,
                vec![receive(1, 0, vec![output(OWN, 500, 0)])],
            )],
        )
        .unwrap();
        assert_eq!(value(&l), 0);
        assert_eq!(l.coinbase_zat(109), (0, 500));
        assert_eq!(l.coinbase_zat(110), (500, 0));
    }
}
