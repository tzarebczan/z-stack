//! Defer trial decryption of spam-sized compact transactions.
//!
//! A transaction is deferred when any one shielded pool has more than
//! [`DEFERRED_OUTPUT_LIMIT`] compact outputs. Commitments and positions are
//! still recorded, and nullifiers are still applied by the caller, so a large
//! transaction cannot move the witness tree or hide a spend. The ciphertext
//! stays in the snapshot and is decrypted later at that same position.
//!
//! Every deferred output is retained as a marked leaf until trial decryption.
//! The wallet does not yet know which outputs it owns, and an ephemeral leaf
//! can be pruned before the later decrypt. A miss releases that temporary mark
//! and keeps a checkpoint boundary. Owned notes stay marked. The marks do not
//! create spendable notes. Notes from a deferred transaction stay unspendable
//! until every output of that transaction has been decrypted. A later block
//! that reveals nullifiers decrypts older queued outputs first, on the worker
//! pool when one is available, so a spend of one of those notes is applied
//! instead of being inserted later as unspent.

use std::collections::HashSet;

use rayon::prelude::*;

use incrementalmerkletree::{Marking, Retention};
use orchard::note_encryption::CompactAction;
use orchard::tree::MerkleHashOrchard;
use sapling::note_encryption::CompactOutputDescription;
use zcash_client_backend::proto::compact_formats::{
    ChainMetadata, CompactBlock, CompactOrchardAction, CompactSaplingOutput, CompactTx,
};
use zcash_client_backend::scanning::{scan_block, Nullifiers};
use zcash_client_backend::wallet::{WalletOrchardOutput, WalletSaplingOutput};
use zcash_primitives::block::BlockHash;
use zcash_protocol::consensus::BlockHeight;

use super::super::store::{DeferredOutput, TrackedNote, WebWallet};
use super::super::to_hex;
use super::hash32;
use crate::error::{EngineError, Result};
use crate::scan::compact_commitment_counts;

/// Outputs in one shielded pool before trial decryption waits.
/// A normal payment has one or two. Eight still covers a small fan-out.
pub(crate) const DEFERRED_OUTPUT_LIMIT: usize = 8;

/// How many queued outputs one sync call decrypts. The SDK uses this size.
#[allow(dead_code)]
pub(crate) const DEFERRED_DECRYPT_CHUNK: usize = 32;

pub(super) struct DeferredIngest {
    pub notes_found: u32,
    pub hash: BlockHash,
    pub sapling: u32,
    pub orchard: u32,
    pub ironwood: u32,
}

pub(super) fn block_should_defer(block: &CompactBlock) -> bool {
    block.vtx.iter().any(tx_defers)
}

/// A compact block can spend a note when it reveals a nullifier. Empty blocks
/// and output-only Sapling transactions cannot, so they leave the queue for the
/// explicit drain.
pub(super) fn block_can_spend(block: &CompactBlock) -> bool {
    block.vtx.iter().any(|tx| {
        tx.spends.iter().any(|spend| !spend.nf.is_empty())
            || tx.actions.iter().any(|action| !action.nullifier.is_empty())
            || tx
                .ironwood_actions
                .iter()
                .any(|action| !action.nullifier.is_empty())
    })
}

fn tx_defers(tx: &CompactTx) -> bool {
    tx.outputs.len() > DEFERRED_OUTPUT_LIMIT
        || tx.actions.len() > DEFERRED_OUTPUT_LIMIT
        || tx.ironwood_actions.len() > DEFERRED_OUTPUT_LIMIT
}

/// Queued compact outputs kept across catch-up. One large transaction may
/// cross this. The next large transaction is decrypted immediately so an
/// output-only range cannot grow the snapshot without a bound.
pub(crate) const DEFERRED_QUEUE_LIMIT: usize = 1024;

pub(super) fn deferred_output_count(block: &CompactBlock) -> usize {
    block
        .vtx
        .iter()
        .filter(|tx| tx_defers(tx))
        .map(|tx| tx.outputs.len() + tx.actions.len() + tx.ironwood_actions.len())
        .sum()
}

/// True when this block's commitments begin at `sap` / `orch` / `iron`.
/// Missing metadata does not prove that. A batch fills it before this check
/// and passes the size the note cursors will have after earlier blocks in
/// that batch, which are not appended yet. The single-block path compares
/// the prior tree size, the same one ingest would stamp.
pub(super) fn block_continues_at(block: &CompactBlock, sap: u64, orch: u64, iron: u64) -> bool {
    let Some(meta) = block.chain_metadata.as_ref() else {
        return false;
    };
    let (sap_count, orch_count, iron_count) = compact_commitment_counts(block);
    let (Some(sap_start), Some(orch_start), Some(iron_start)) = (
        meta.sapling_commitment_tree_size.checked_sub(sap_count),
        meta.orchard_commitment_tree_size.checked_sub(orch_count),
        meta.ironwood_commitment_tree_size.checked_sub(iron_count),
    ) else {
        return false;
    };
    sap == u64::from(sap_start) && orch == u64::from(orch_start) && iron == u64::from(iron_start)
}

/// True when this block's commitments continue the wallet's note cursors.
pub(super) fn block_continues_cursors(wallet: &WebWallet, block: &CompactBlock) -> bool {
    let (sap, orch, iron) = wallet.append_cursors();
    if block.chain_metadata.is_none() {
        // Ingest stamps the frontier tree size. That continues the note cursors
        // only when a predecessor or a seeded birthday frontier produced it and
        // that size is those cursors. A history-only wallet has neither, so
        // equal zeros are not a frontier: the immediate scanner rejects the
        // missing tree size instead of inventing one. A history-only prior is
        // the chain-wide size and fails the comparison below.
        if wallet.prior.is_none() && !wallet.trees_ready() {
            return false;
        }
        let (frontier_sap, frontier_orch, frontier_iron) = wallet.frontier_tree_sizes();
        return sap == u64::from(frontier_sap)
            && orch == u64::from(frontier_orch)
            && iron == u64::from(frontier_iron);
    }
    block_continues_at(block, sap, orch, iron)
}

fn tx_has_outputs(tx: &CompactTx) -> bool {
    !tx.outputs.is_empty() || !tx.actions.is_empty() || !tx.ironwood_actions.is_empty()
}

fn count_to_u32(count: usize) -> Result<u32> {
    u32::try_from(count).map_err(|_| EngineError::Message("compact output count".into()))
}

fn retention(ours: bool, checkpoint: bool, height: u32) -> Retention<BlockHeight> {
    let id = BlockHeight::from_u32(height);
    match (ours, checkpoint) {
        (marked, true) => Retention::Checkpoint {
            id,
            marking: if marked {
                Marking::Marked
            } else {
                Marking::None
            },
        },
        (true, false) => Retention::Marked,
        (false, false) => Retention::Ephemeral,
    }
}

fn compact_message(err: impl std::fmt::Display) -> EngineError {
    EngineError::Message(format!("compact output: {err}"))
}

fn with_retention<T: Clone>(
    scanned: &[(T, Retention<BlockHeight>)],
    ours: &HashSet<usize>,
    start: u32,
    block_final: u32,
    height: u32,
) -> Result<Vec<(T, Retention<BlockHeight>)>> {
    if ours.iter().any(|index| *index >= scanned.len()) {
        return Err(EngineError::Message("deferred note position".into()));
    }
    let mut out = Vec::with_capacity(scanned.len());
    for (i, (node, _)) in scanned.iter().enumerate() {
        let index = count_to_u32(i)?;
        let pos = start
            .checked_add(index)
            .ok_or_else(|| EngineError::Message("note position".into()))?;
        let checkpoint = pos.checked_add(1) == Some(block_final);
        out.push((
            node.clone(),
            retention(ours.contains(&i), checkpoint, height),
        ));
    }
    Ok(out)
}

fn validate_compact_tx(tx: &CompactTx) -> Result<()> {
    if tx.txid.len() != 32 {
        return Err(EngineError::Message("compact output".into()));
    }
    for spend in &tx.spends {
        spend.nf().map_err(compact_message)?;
    }
    for action in tx.actions.iter().chain(&tx.ironwood_actions) {
        action.nf().map_err(compact_message)?;
    }
    Ok(())
}

fn queue_sapling(
    queued: &mut Vec<DeferredOutput>,
    commitments: &mut Vec<(sapling::Node, Retention<BlockHeight>)>,
    outputs: &[CompactSaplingOutput],
    txid: &str,
    height: u32,
    block_time: u32,
    start: u32,
    block_final: u32,
) -> Result<()> {
    for (i, output) in outputs.iter().enumerate() {
        let parsed = CompactOutputDescription::try_from(output).map_err(compact_message)?;
        let index = count_to_u32(i)?;
        let pos = start
            .checked_add(index)
            .ok_or_else(|| EngineError::Message("note position".into()))?;
        let checkpoint = pos.checked_add(1) == Some(block_final);
        commitments.push((
            sapling::Node::from_cmu(&parsed.cmu),
            retention(true, checkpoint, height),
        ));
        queued.push(DeferredOutput {
            pool: "sapling".into(),
            height,
            txid: txid.into(),
            index,
            position: u64::from(pos),
            commitment: to_hex(&output.cmu),
            ephemeral_key: to_hex(&output.ephemeral_key),
            ciphertext: to_hex(&output.ciphertext),
            nullifier: String::new(),
            block_time,
        });
    }
    Ok(())
}

fn queue_orchard(
    queued: &mut Vec<DeferredOutput>,
    commitments: &mut Vec<(MerkleHashOrchard, Retention<BlockHeight>)>,
    actions: &[CompactOrchardAction],
    txid: &str,
    height: u32,
    block_time: u32,
    start: u32,
    block_final: u32,
    pool: &str,
) -> Result<()> {
    for (i, action) in actions.iter().enumerate() {
        let parsed = CompactAction::try_from(action).map_err(compact_message)?;
        let index = count_to_u32(i)?;
        let pos = start
            .checked_add(index)
            .ok_or_else(|| EngineError::Message("note position".into()))?;
        let checkpoint = pos.checked_add(1) == Some(block_final);
        commitments.push((
            MerkleHashOrchard::from_cmx(&parsed.cmx()),
            retention(true, checkpoint, height),
        ));
        queued.push(DeferredOutput {
            pool: pool.into(),
            height,
            txid: txid.into(),
            index,
            position: u64::from(pos),
            commitment: to_hex(&action.cmx),
            ephemeral_key: to_hex(&action.ephemeral_key),
            ciphertext: to_hex(&action.ciphertext),
            nullifier: to_hex(&action.nullifier),
            block_time,
        });
    }
    Ok(())
}

enum TrialHit {
    Miss,
    Sapling(WalletSaplingOutput<u32>),
    Orchard(WalletOrchardOutput<u32>),
    Ironwood(WalletOrchardOutput<u32>),
}

fn same_replay_group(prev: &DeferredOutput, next: &DeferredOutput) -> bool {
    next.pool == prev.pool
        && next.txid == prev.txid
        && next.height == prev.height
        && next.block_time == prev.block_time
        && next.position == prev.position.saturating_add(1)
        && next.index == prev.index.saturating_add(1)
}

fn trial_outcomes(
    network: crate::Network,
    keys: &super::ScanKeys,
    items: &[DeferredOutput],
) -> Vec<Result<TrialHit>> {
    let mut groups = Vec::new();
    let mut index = 0;
    while index < items.len() {
        let start = index;
        index += 1;
        while index < items.len() && same_replay_group(&items[index - 1], &items[index]) {
            index += 1;
        }
        groups.push(start..index);
    }
    let parallel = groups.len() > 1
        && rayon::current_num_threads() > 1
        && rayon::current_thread_index().is_none();
    let scan = |range: &std::ops::Range<usize>| trial_group(network, keys, &items[range.clone()]);
    let scanned: Vec<Vec<Result<TrialHit>>> = if parallel {
        groups.par_iter().map(scan).collect()
    } else {
        groups.iter().map(scan).collect()
    };
    scanned.into_iter().flatten().collect()
}

/// One scan for a contiguous run from the same transaction and pool.
/// A failure falls back to one output at a time so a bad ciphertext still
/// leaves the earlier outputs of that run committed.
fn trial_group(
    network: crate::Network,
    keys: &super::ScanKeys,
    items: &[DeferredOutput],
) -> Vec<Result<TrialHit>> {
    if items.len() > 1 {
        if let Ok(hits) = trial_group_scan(network, keys, items) {
            return hits.into_iter().map(Ok).collect();
        }
    }
    items
        .iter()
        .map(|item| trial_one(network, keys, item))
        .collect()
}

fn trial_group_scan(
    network: crate::Network,
    keys: &super::ScanKeys,
    items: &[DeferredOutput],
) -> Result<Vec<TrialHit>> {
    let first = items
        .first()
        .ok_or_else(|| EngineError::Message("deferred output".into()))?;
    let last = items
        .last()
        .ok_or_else(|| EngineError::Message("deferred output".into()))?;
    let position =
        u32::try_from(last.position).map_err(|_| EngineError::Message("note position".into()))?;
    let final_size = position
        .checked_add(1)
        .ok_or_else(|| EngineError::Message("note position".into()))?;
    let txid = super::super::from_hex(&first.txid)
        .map_err(|_| EngineError::Message("compact output".into()))?;
    let mut outputs = Vec::new();
    let mut actions = Vec::new();
    let mut ironwood = Vec::new();
    for item in items {
        let commitment = super::super::from_hex(&item.commitment)
            .map_err(|_| EngineError::Message("compact output".into()))?;
        let ephemeral_key = super::super::from_hex(&item.ephemeral_key)
            .map_err(|_| EngineError::Message("compact output".into()))?;
        let ciphertext = super::super::from_hex(&item.ciphertext)
            .map_err(|_| EngineError::Message("compact output".into()))?;
        let nullifier = super::super::from_hex(&item.nullifier)
            .map_err(|_| EngineError::Message("compact output".into()))?;
        match item.pool.as_str() {
            "sapling" => outputs.push(CompactSaplingOutput {
                cmu: commitment,
                ephemeral_key,
                ciphertext,
            }),
            "orchard" => actions.push(CompactOrchardAction {
                nullifier,
                cmx: commitment,
                ephemeral_key,
                ciphertext,
            }),
            "ironwood" => ironwood.push(CompactOrchardAction {
                nullifier,
                cmx: commitment,
                ephemeral_key,
                ciphertext,
            }),
            _ => return Err(EngineError::Message("compact output".into())),
        }
    }
    let (sapling_size, orchard_size, ironwood_size) = match first.pool.as_str() {
        "sapling" => (final_size, 0, 0),
        "orchard" => (0, final_size, 0),
        "ironwood" => (0, 0, final_size),
        _ => return Err(EngineError::Message("compact output".into())),
    };
    let synthetic = CompactBlock {
        height: u64::from(first.height),
        hash: vec![0; 32],
        prev_hash: vec![0; 32],
        time: first.block_time,
        header: Vec::new(),
        vtx: vec![CompactTx {
            index: 0,
            txid,
            outputs,
            actions,
            ironwood_actions: ironwood,
            ..CompactTx::default()
        }],
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: sapling_size,
            orchard_commitment_tree_size: orchard_size,
            ironwood_commitment_tree_size: ironwood_size,
        }),
        ..CompactBlock::default()
    };
    let scanned = scan_block(&network, synthetic, keys, &Nullifiers::empty(), None)
        .map_err(|_| EngineError::Message("deferred output".into()))?;
    let transactions = scanned.transactions();
    if transactions.len() > 1 {
        return Err(EngineError::Message("deferred note position".into()));
    }
    let Some(wtx) = transactions.first() else {
        let mut misses = Vec::new();
        misses.resize_with(items.len(), || TrialHit::Miss);
        return Ok(misses);
    };
    if to_hex(wtx.txid().as_ref()) != first.txid {
        return Err(EngineError::Message("deferred note position".into()));
    }
    let mut hits = Vec::new();
    hits.resize_with(items.len(), || TrialHit::Miss);
    let mut claimed = vec![false; items.len()];
    let claim =
        |hits: &mut [TrialHit], claimed: &mut [bool], pos: u64, hit: TrialHit| -> Result<()> {
            let Some(index) = items.iter().position(|item| item.position == pos) else {
                return Err(EngineError::Message("deferred note position".into()));
            };
            if claimed[index] {
                return Err(EngineError::Message("deferred note position".into()));
            }
            claimed[index] = true;
            hits[index] = hit;
            Ok(())
        };
    match first.pool.as_str() {
        "sapling" => {
            for output in wtx.sapling_outputs() {
                claim(
                    &mut hits,
                    &mut claimed,
                    u64::from(output.note_commitment_tree_position()),
                    TrialHit::Sapling(output.clone()),
                )?;
            }
        }
        "orchard" => {
            for output in wtx.orchard_outputs() {
                claim(
                    &mut hits,
                    &mut claimed,
                    u64::from(output.note_commitment_tree_position()),
                    TrialHit::Orchard(output.clone()),
                )?;
            }
        }
        "ironwood" => {
            for output in wtx.ironwood_outputs() {
                claim(
                    &mut hits,
                    &mut claimed,
                    u64::from(output.note_commitment_tree_position()),
                    TrialHit::Ironwood(output.clone()),
                )?;
            }
        }
        _ => return Err(EngineError::Message("compact output".into())),
    }
    Ok(hits)
}

fn trial_one(
    network: crate::Network,
    keys: &super::ScanKeys,
    item: &DeferredOutput,
) -> Result<TrialHit> {
    let position =
        u32::try_from(item.position).map_err(|_| EngineError::Message("note position".into()))?;
    let final_size = position
        .checked_add(1)
        .ok_or_else(|| EngineError::Message("note position".into()))?;
    let commitment = super::super::from_hex(&item.commitment)
        .map_err(|_| EngineError::Message("compact output".into()))?;
    let ephemeral_key = super::super::from_hex(&item.ephemeral_key)
        .map_err(|_| EngineError::Message("compact output".into()))?;
    let ciphertext = super::super::from_hex(&item.ciphertext)
        .map_err(|_| EngineError::Message("compact output".into()))?;
    let nullifier = super::super::from_hex(&item.nullifier)
        .map_err(|_| EngineError::Message("compact output".into()))?;
    let txid = super::super::from_hex(&item.txid)
        .map_err(|_| EngineError::Message("compact output".into()))?;
    let (sapling_size, orchard_size, ironwood_size, outputs, actions, ironwood) =
        match item.pool.as_str() {
            "sapling" => (
                final_size,
                0,
                0,
                vec![CompactSaplingOutput {
                    cmu: commitment,
                    ephemeral_key,
                    ciphertext,
                }],
                Vec::new(),
                Vec::new(),
            ),
            "orchard" => (
                0,
                final_size,
                0,
                Vec::new(),
                vec![CompactOrchardAction {
                    nullifier,
                    cmx: commitment,
                    ephemeral_key,
                    ciphertext,
                }],
                Vec::new(),
            ),
            "ironwood" => (
                0,
                0,
                final_size,
                Vec::new(),
                Vec::new(),
                vec![CompactOrchardAction {
                    nullifier,
                    cmx: commitment,
                    ephemeral_key,
                    ciphertext,
                }],
            ),
            _ => return Err(EngineError::Message("compact output".into())),
        };
    let synthetic = CompactBlock {
        height: u64::from(item.height),
        hash: vec![0; 32],
        prev_hash: vec![0; 32],
        time: item.block_time,
        header: Vec::new(),
        vtx: vec![CompactTx {
            index: 0,
            txid,
            outputs,
            actions,
            ironwood_actions: ironwood,
            ..CompactTx::default()
        }],
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: sapling_size,
            orchard_commitment_tree_size: orchard_size,
            ironwood_commitment_tree_size: ironwood_size,
        }),
        ..CompactBlock::default()
    };
    let scanned = scan_block(&network, synthetic, keys, &Nullifiers::empty(), None)
        .map_err(|_| EngineError::Message("deferred output".into()))?;
    let transactions = scanned.transactions();
    if transactions.len() > 1 {
        return Err(EngineError::Message("deferred note position".into()));
    }
    let Some(wtx) = transactions.first() else {
        return Ok(TrialHit::Miss);
    };
    if to_hex(wtx.txid().as_ref()) != item.txid {
        return Err(EngineError::Message("deferred note position".into()));
    }
    match item.pool.as_str() {
        "sapling" => {
            let outs = wtx.sapling_outputs();
            if outs.len() != 1 {
                return Err(EngineError::Message("deferred note position".into()));
            }
            let output = outs[0].clone();
            if u64::from(output.note_commitment_tree_position()) != item.position {
                return Err(EngineError::Message("deferred note position".into()));
            }
            Ok(TrialHit::Sapling(output))
        }
        "orchard" => {
            let outs = wtx.orchard_outputs();
            if outs.len() != 1 {
                return Err(EngineError::Message("deferred note position".into()));
            }
            let output = outs[0].clone();
            if u64::from(output.note_commitment_tree_position()) != item.position {
                return Err(EngineError::Message("deferred note position".into()));
            }
            Ok(TrialHit::Orchard(output))
        }
        "ironwood" => {
            let outs = wtx.ironwood_outputs();
            if outs.len() != 1 {
                return Err(EngineError::Message("deferred note position".into()));
            }
            let output = outs[0].clone();
            if u64::from(output.note_commitment_tree_position()) != item.position {
                return Err(EngineError::Message("deferred note position".into()));
            }
            Ok(TrialHit::Ironwood(output))
        }
        _ => Err(EngineError::Message("compact output".into())),
    }
}

impl WebWallet {
    pub(crate) fn has_deferred_txid(&self, txid: &str) -> bool {
        self.deferred.iter().any(|item| item.txid == txid)
    }

    /// Opt in for this process only. The queue itself is what a snapshot keeps.
    pub fn set_defer_large_outputs(&mut self, enabled: bool) {
        self.defer_large_outputs = enabled;
    }

    /// The caller has another compact-block page after this one. Not persisted.
    pub fn set_scan_continues(&mut self, continues: bool) {
        self.scan_continues = continues;
    }

    /// Large outputs wait only when this wallet can record their positions.
    /// A history-only restore has no birthday frontier: its cursors stay at
    /// zero while the chain reports the real tree size, and the immediate
    /// scan path already accepts that block. Later blocks in the same batch
    /// stay there too, because the predicted cursor advances only by the
    /// commitments this wallet appends. A full queue stays on that path too.
    pub(crate) fn should_defer_block(&self, block: &CompactBlock) -> bool {
        if !self.defer_large_outputs
            || self.deferred.len() >= DEFERRED_QUEUE_LIMIT
            || !block_should_defer(block)
        {
            return false;
        }
        self.trees_ready() || block_continues_cursors(self, block)
    }

    /// Queued compact outputs still waiting for trial decryption.
    pub fn deferred_output_count(&self) -> u32 {
        u32::try_from(self.deferred.len()).unwrap_or(u32::MAX)
    }

    /// Trial-decrypt queued outputs from blocks before `height`.
    ///
    /// The queue does not yet know those notes' nullifiers. Applying a later
    /// block's nullifiers first would drop a spend, and the later decrypt would
    /// insert the note as unspent. The queue stays in height order, so this
    /// stops at the first output from `height` or later. The batch is decrypted
    /// before any of those nullifiers are matched.
    pub(super) fn reveal_deferred_before(&mut self, height: u32) -> Result<u32> {
        let count = self
            .deferred
            .iter()
            .take_while(|item| item.height < height)
            .count();
        if count == 0 {
            return Ok(0);
        }
        let before = self.deferred.len();
        let found = self.decrypt_deferred(count)?;
        if self.deferred.len() + count != before
            || self
                .deferred
                .front()
                .is_some_and(|item| item.height < height)
        {
            return Err(EngineError::Message("deferred output".into()));
        }
        Ok(found)
    }

    /// Trial-decrypt the next `limit` queued outputs. `0` does no work.
    /// A note is recorded at the position stored with its ciphertext. It stays
    /// unspendable until every output from its transaction has been decrypted.
    /// Outputs the wallet does not own lose their temporary witness mark.
    pub fn decrypt_deferred(&mut self, limit: usize) -> Result<u32> {
        self.ensure_scan_healthy()?;
        if limit == 0 || self.deferred.is_empty() {
            return Ok(0);
        }
        let count = limit.min(self.deferred.len());
        let items: Vec<DeferredOutput> = self.deferred.iter().take(count).cloned().collect();
        let network = self.network();
        let keys = self.scan_keys()?;
        let outcomes = trial_outcomes(network, &keys, &items);
        let mut found = 0u32;
        let mut applied = 0usize;
        for (item, outcome) in items.iter().zip(outcomes) {
            let step = match outcome {
                Ok(TrialHit::Miss) => self
                    .release_temporary_mark(&item.pool, item.position)
                    .map(|()| 0),
                Ok(hit) => self.record_trial(item, hit),
                Err(err) => Err(err),
            };
            match step {
                Ok(n) => found = found.saturating_add(n),
                Err(err) => {
                    self.deferred.drain(..applied);
                    self.drop_finished_enhance_candidates(&items[..applied]);
                    return Err(err);
                }
            }
            applied += 1;
        }
        self.deferred.drain(..applied);
        self.drop_finished_enhance_candidates(&items[..applied]);
        Ok(found)
    }

    fn record_trial(&mut self, item: &DeferredOutput, hit: TrialHit) -> Result<u32> {
        match hit {
            TrialHit::Miss => Ok(0),
            TrialHit::Sapling(output) => {
                self.record_deferred_sapling(item, &output)?;
                self.stamp_block_time(item);
                self.history_totals_stale = true;
                Ok(1)
            }
            TrialHit::Orchard(output) => {
                self.record_deferred_orchard(item, "orchard", &output)?;
                self.stamp_block_time(item);
                self.history_totals_stale = true;
                Ok(1)
            }
            TrialHit::Ironwood(output) => {
                self.record_deferred_orchard(item, "ironwood", &output)?;
                self.stamp_block_time(item);
                self.history_totals_stale = true;
                Ok(1)
            }
        }
    }

    fn stamp_block_time(&mut self, item: &DeferredOutput) {
        if item.block_time == 0 {
            return;
        }
        if let Some(agg) = self.tracked_tx_mut(&item.txid) {
            if agg.block_time.is_none() {
                agg.block_time = Some(item.block_time);
            }
        }
    }

    pub(super) fn ingest_deferred_block(
        &mut self,
        mut block: CompactBlock,
    ) -> Result<DeferredIngest> {
        if block.hash.len() != 32 {
            return Err(EngineError::Message(
                "compact block hash and prev_hash must be 32 bytes".into(),
            ));
        }
        // `scan_block` prefers a parseable header over the advertised hashes.
        // A large transaction has to fail or checkpoint on that same link.
        let checkpoint_hash = self.deferred_checkpoint_hash(&block)?;
        if block.chain_metadata.is_none() {
            let (sapling, orchard, ironwood) = self.frontier_tree_sizes();
            crate::scan::ensure_compact_chain_metadata(
                std::slice::from_mut(&mut block),
                sapling,
                orchard,
                ironwood,
            );
        }
        let meta = block
            .chain_metadata
            .clone()
            .ok_or_else(|| EngineError::Message("compact block metadata".into()))?;
        let (sap_count, orch_count, iron_count) = compact_commitment_counts(&block);
        let sap_start = meta
            .sapling_commitment_tree_size
            .checked_sub(sap_count)
            .ok_or_else(|| EngineError::Message("sapling tree size".into()))?;
        let orch_start = meta
            .orchard_commitment_tree_size
            .checked_sub(orch_count)
            .ok_or_else(|| EngineError::Message("orchard tree size".into()))?;
        let iron_start = meta
            .ironwood_commitment_tree_size
            .checked_sub(iron_count)
            .ok_or_else(|| EngineError::Message("ironwood tree size".into()))?;
        if let Some(prior) = &self.prior {
            if prior.sapling_tree_size != sap_start
                || prior.orchard_tree_size != orch_start
                || prior.ironwood_tree_size != iron_start
            {
                return Err(EngineError::Message("compact block tree size".into()));
            }
        }
        // Birthday seeding sets the cursors before `prior` exists. Queue
        // positions come from the reported sizes, and the commitments are
        // appended at these cursors, so a disagreement records the wrong witness.
        let (sap_cursor, orch_cursor, iron_cursor) = self.append_cursors();
        if sap_cursor != u64::from(sap_start)
            || orch_cursor != u64::from(orch_start)
            || iron_cursor != u64::from(iron_start)
        {
            return Err(EngineError::Message("compact block tree size".into()));
        }
        let height = u32::try_from(block.height)
            .map_err(|_| EngineError::Message("block height overflow".into()))?;
        let network = self.network();
        let mut sap_pos = sap_start;
        let mut orch_pos = orch_start;
        let mut iron_pos = iron_start;
        let mut sapling_commitments = Vec::new();
        let mut orchard_commitments = Vec::new();
        let mut ironwood_commitments = Vec::new();
        let mut queued = Vec::new();
        let mut notes_found = 0u32;
        // Spends from a transaction under the output limit are not replayed into
        // the synthetic scan. Check every transaction before this block can
        // advance, or a short nullifier in a neighbor is ignored.
        for tx in &block.vtx {
            validate_compact_tx(tx)?;
        }
        // Outputs staged for this block are not in `self.deferred` until the
        // block commits. One transaction may cross the limit. The next one
        // stays on the immediate path.
        let mut staged = 0usize;
        for tx in &block.vtx {
            let txid = to_hex(&tx.txid);
            let sap_n = count_to_u32(tx.outputs.len())?;
            let orch_n = count_to_u32(tx.actions.len())?;
            let iron_n = count_to_u32(tx.ironwood_actions.len())?;
            let sap_end = sap_pos
                .checked_add(sap_n)
                .ok_or_else(|| EngineError::Message("sapling tree size".into()))?;
            let orch_end = orch_pos
                .checked_add(orch_n)
                .ok_or_else(|| EngineError::Message("orchard tree size".into()))?;
            let iron_end = iron_pos
                .checked_add(iron_n)
                .ok_or_else(|| EngineError::Message("ironwood tree size".into()))?;
            let output_count = tx
                .outputs
                .len()
                .saturating_add(tx.actions.len())
                .saturating_add(tx.ironwood_actions.len());
            let at_limit = self.deferred.len().saturating_add(staged) >= DEFERRED_QUEUE_LIMIT;
            if tx_defers(tx) && !at_limit {
                queue_sapling(
                    &mut queued,
                    &mut sapling_commitments,
                    &tx.outputs,
                    &txid,
                    height,
                    block.time,
                    sap_pos,
                    meta.sapling_commitment_tree_size,
                )?;
                queue_orchard(
                    &mut queued,
                    &mut orchard_commitments,
                    &tx.actions,
                    &txid,
                    height,
                    block.time,
                    orch_pos,
                    meta.orchard_commitment_tree_size,
                    "orchard",
                )?;
                queue_orchard(
                    &mut queued,
                    &mut ironwood_commitments,
                    &tx.ironwood_actions,
                    &txid,
                    height,
                    block.time,
                    iron_pos,
                    meta.ironwood_commitment_tree_size,
                    "ironwood",
                )?;
                staged = staged.saturating_add(output_count);
            } else if tx_has_outputs(tx) {
                let keys = self.scan_keys()?;
                let synthetic = CompactBlock {
                    height: block.height,
                    hash: block.hash.clone(),
                    prev_hash: block.prev_hash.clone(),
                    time: block.time,
                    header: Vec::new(),
                    vtx: vec![CompactTx {
                        index: tx.index,
                        txid: tx.txid.clone(),
                        fee: tx.fee,
                        spends: Vec::new(),
                        outputs: tx.outputs.clone(),
                        actions: tx.actions.clone(),
                        ironwood_actions: tx.ironwood_actions.clone(),
                        ..CompactTx::default()
                    }],
                    chain_metadata: Some(ChainMetadata {
                        sapling_commitment_tree_size: sap_end,
                        orchard_commitment_tree_size: orch_end,
                        ironwood_commitment_tree_size: iron_end,
                    }),
                    ..CompactBlock::default()
                };
                let scanned = scan_block(
                    &network,
                    synthetic,
                    keys.as_ref(),
                    &Nullifiers::empty(),
                    None,
                )
                .map_err(|err| EngineError::Message(format!("scan_block: {err}")))?;
                if scanned.sapling().commitments().len() != tx.outputs.len()
                    || scanned.orchard().commitments().len() != tx.actions.len()
                    || scanned.ironwood().commitments().len() != tx.ironwood_actions.len()
                {
                    return Err(EngineError::Message("compact output count".into()));
                }
                // One synthetic transaction. Collect every decrypted index, then
                // append that pool's commitments once. An empty transaction list
                // still appends them, with nothing marked as ours.
                let mut sapling_ours = HashSet::new();
                let mut orchard_ours = HashSet::new();
                let mut ironwood_ours = HashSet::new();
                for wtx in scanned.transactions() {
                    notes_found += self.ingest_sapling(&txid, height, wtx.sapling_outputs())?;
                    notes_found +=
                        self.ingest_orchard(&txid, height, "orchard", wtx.orchard_outputs())?;
                    notes_found +=
                        self.ingest_orchard(&txid, height, "ironwood", wtx.ironwood_outputs())?;
                    sapling_ours.extend(wtx.sapling_outputs().iter().map(|output| output.index()));
                    orchard_ours.extend(wtx.orchard_outputs().iter().map(|output| output.index()));
                    ironwood_ours
                        .extend(wtx.ironwood_outputs().iter().map(|output| output.index()));
                }
                // The batch path only stamps transactions it already tracked.
                // A receipt created here still needs the mined block time.
                if block.time != 0 {
                    if let Some(agg) = self.tracked_tx_mut(&txid) {
                        if agg.block_time.is_none() {
                            agg.block_time = Some(block.time);
                        }
                    }
                }
                sapling_commitments.extend(with_retention(
                    scanned.sapling().commitments(),
                    &sapling_ours,
                    sap_pos,
                    meta.sapling_commitment_tree_size,
                    height,
                )?);
                orchard_commitments.extend(with_retention(
                    scanned.orchard().commitments(),
                    &orchard_ours,
                    orch_pos,
                    meta.orchard_commitment_tree_size,
                    height,
                )?);
                ironwood_commitments.extend(with_retention(
                    scanned.ironwood().commitments(),
                    &ironwood_ours,
                    iron_pos,
                    meta.ironwood_commitment_tree_size,
                    height,
                )?);
            }
            sap_pos = sap_end;
            orch_pos = orch_end;
            iron_pos = iron_end;
        }
        if sap_pos != meta.sapling_commitment_tree_size
            || orch_pos != meta.orchard_commitment_tree_size
            || iron_pos != meta.ironwood_commitment_tree_size
        {
            return Err(EngineError::Message("compact block tree size".into()));
        }
        self.append_sapling(height, &sapling_commitments)?;
        self.append_orchard(height, &orchard_commitments)?;
        self.append_ironwood(height, &ironwood_commitments)?;
        self.deferred.extend(queued);
        Ok(DeferredIngest {
            notes_found,
            hash: checkpoint_hash,
            sapling: meta.sapling_commitment_tree_size,
            orchard: meta.orchard_commitment_tree_size,
            ironwood: meta.ironwood_commitment_tree_size,
        })
    }

    /// Header-derived checkpoint, matching `CompactBlock::hash` and `prev_hash`.
    /// An unparseable header keeps the advertised hash. The parent is checked
    /// only when this block extends the saved prior, which is when `scan_block`
    /// checks it.
    fn deferred_checkpoint_hash(&self, block: &CompactBlock) -> Result<BlockHash> {
        if block.header().is_none() {
            return Ok(hash32(&block.hash));
        }
        if let Some(prior) = self.prior_metadata()? {
            let height = u32::try_from(block.height)
                .map_err(|_| EngineError::Message("block height overflow".into()))?;
            if BlockHeight::from_u32(height) == prior.block_height() + 1
                && block.prev_hash() != prior.block_hash()
            {
                return Err(EngineError::Message(format!(
                    "The parent hash of proposed block does not correspond to the block hash at height {height}."
                )));
            }
        }
        Ok(block.hash())
    }

    fn record_deferred_sapling(
        &mut self,
        item: &DeferredOutput,
        output: &WalletSaplingOutput<u32>,
    ) -> Result<()> {
        let pos = u64::from(output.note_commitment_tree_position());
        if pos != item.position {
            return Err(EngineError::Message("deferred note position".into()));
        }
        self.prepare_received_pool("sapling");
        self.push_note(TrackedNote {
            pool: "sapling".into(),
            txid: item.txid.clone(),
            output_index: item.index,
            value_zat: u64::from(output.note().value().inner()),
            nf: output
                .nf()
                .map(|nf| to_hex(nf.as_ref()))
                .unwrap_or_default(),
            is_change: output.is_change(),
            spent: false,
            spent_in: None,
            spent_height: None,
            mined_height: item.height,
            diversifier: Some(to_hex(&output.note().recipient().diversifier().0)),
        });
        Ok(())
    }

    fn record_deferred_orchard(
        &mut self,
        item: &DeferredOutput,
        pool: &str,
        output: &WalletOrchardOutput<u32>,
    ) -> Result<()> {
        let pos = u64::from(output.note_commitment_tree_position());
        if pos != item.position {
            return Err(EngineError::Message("deferred note position".into()));
        }
        let index = u16::try_from(item.index)
            .map_err(|_| EngineError::Message("deferred output index".into()))?;
        let shielded = if pool == "ironwood" {
            zcash_protocol::ShieldedPool::Ironwood
        } else {
            zcash_protocol::ShieldedPool::Orchard
        };
        self.prepare_received_pool(pool);
        self.push_spend_note(
            shielded,
            &item.txid,
            index,
            output.note_commitment_tree_position(),
            item.height,
            output.recipient_key_scope(),
            &output.note().0,
            output.nf(),
            output.is_change(),
        )?;
        self.push_note(TrackedNote {
            pool: pool.into(),
            txid: item.txid.clone(),
            output_index: item.index,
            value_zat: output.note().0.value().inner(),
            nf: output
                .nf()
                .map(|nf| to_hex(nf.to_bytes().as_ref()))
                .unwrap_or_default(),
            is_change: output.is_change(),
            spent: false,
            spent_in: None,
            spent_height: None,
            mined_height: item.height,
            diversifier: Some(to_hex(output.note().0.recipient().diversifier().as_array())),
        });
        Ok(())
    }
}
