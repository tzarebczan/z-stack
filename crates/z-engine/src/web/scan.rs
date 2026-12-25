//! Apply compact blocks with `scan_block` + local nullifier matching.
//!
//! Large length-delimited blobs trial-decrypt **shielded** blocks on Rayon (the
//! same pool `wasm-bindgen-rayon` / native BatchRunner uses). Small follow-on
//! batches stay on the calling worker. Empty compact blocks skip the pool and
//! are ingested as a run. Sequential hash/height
//! checks and note ingest stay ordered. Without a wasm thread pool Rayon is
//! single-threaded.

use super::framed::SERIAL_SCAN_MAX_BLOCKS;
use super::store::{TrackedNote, WebWallet};
use super::{decode_delimited, to_hex};
use crate::error::{EngineError, Result};
use crate::scan::{compact_commitment_counts, compact_has_shielded};
use prost::Message;
use rayon::prelude::*;
use zcash_client_backend::{
    proto::compact_formats::{CompactBlock, CompactOrchardAction, CompactTx},
    scanning::{scan_block, Nullifiers, ScanningKeys},
    wallet::{WalletOrchardOutput, WalletSaplingOutput},
};
use zcash_primitives::block::BlockHash;
use zip32::Scope;

#[path = "deferred_scan.rs"]
mod deferred_scan;

pub(crate) type ScanKeys = ScanningKeys<u32, (u32, Scope)>;

/// First step back when a block does not extend our tip. Consensus rollbacks
/// are at most 100 blocks, so a few doublings reach any real fork point.
const REORG_FIRST_STEP: u32 = 10;

struct Head {
    height: u32,
    time: u32,
    hash: Vec<u8>,
    sap: u32,
    orch: u32,
    iron: u32,
    shielded: bool,
    /// Only txids already present in `self.txs` (avoids per-tx hex allocations).
    txids: Vec<String>,
    /// Raw `(txid_bytes, nullifier_bytes)` pairs (zero heap allocations per spend).
    spends: Vec<([u8; 32], [u8; 32])>,
    enhance: Vec<super::private_enhance::CompactEnhanceAction>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanDelta {
    pub height: u32,
    pub notes_found: u32,
    pub spends_found: u32,
}

fn validate_compact_hashes(block: &CompactBlock) -> Result<()> {
    if block.hash.len() != 32 || block.prev_hash.len() != 32 {
        return Err(EngineError::Message(
            "compact block hash and prev_hash must be 32 bytes".into(),
        ));
    }
    Ok(())
}

impl WebWallet {
    fn scan_keys(&mut self) -> Result<std::sync::Arc<ScanKeys>> {
        if let Some(keys) = &self.cached_scan_keys {
            return Ok(keys.clone());
        }
        let keys = std::sync::Arc::new(crate::scan_keys::for_accounts([(
            0u32,
            self.decode_ufvk()?,
        )]));
        self.cached_scan_keys = Some(keys.clone());
        Ok(keys)
    }

    pub fn apply_compact_blocks_summary(&mut self, blob: &[u8]) -> Result<ScanDelta> {
        let deltas = self.apply_compact_blocks_blob(blob)?;
        Ok(ScanDelta {
            height: deltas
                .last()
                .map(|d| d.height)
                .unwrap_or_else(|| self.scanned_height()),
            notes_found: deltas.iter().map(|d| d.notes_found).sum(),
            spends_found: deltas.iter().map(|d| d.spends_found).sum(),
        })
    }

    pub fn apply_compact_blocks_blob(&mut self, blob: &[u8]) -> Result<Vec<ScanDelta>> {
        self.ensure_scan_healthy()?;
        let blocks = decode_delimited(blob)?;
        if blocks.is_empty() {
            return Ok(Vec::new());
        }
        for block in &blocks {
            validate_compact_hashes(block)?;
        }
        // Pool aggregates are rebuilt once after a full sync (notes are the source of truth).
        // Recomputing after every blob clones the note list and dominates catch-up time.
        // Missing chain_metadata is filled after a same-height rewind, from the
        // predecessor that rewind kept. Filling it here would stamp the orphaned tip.
        self.prepare_scan_window(
            u32::try_from(blocks.last().expect("nonempty").height)
                .map_err(|_| EngineError::Message("block height overflow".into()))?,
        );
        let result = self.apply_decoded_parallel(blocks).and_then(|out| {
            self.prune_settled_shards();
            self.assert_consistent_leaf_hashes()?;
            Ok(out)
        });
        self.finish_scan_update(result)
    }

    pub fn apply_compact_block(&mut self, bytes: &[u8]) -> Result<ScanDelta> {
        self.ensure_scan_healthy()?;
        let block = CompactBlock::decode(bytes)
            .map_err(|e| EngineError::Message(format!("compact block: {e}")))?;
        validate_compact_hashes(&block)?;
        self.prepare_scan_window(
            u32::try_from(block.height)
                .map_err(|_| EngineError::Message("block height overflow".into()))?,
        );
        let result = self.apply_decoded(block).and_then(|out| {
            self.assert_consistent_leaf_hashes()?;
            Ok(out)
        });
        self.finish_scan_update(result)
    }

    /// Treat a proved raw tx as if it just landed in the next compact block.
    /// Used by unit tests (and WASM `applyMinedTx`) to exercise pending → mined.
    /// Display-order txid (as explorers show it) of a raw transaction built
    /// for this wallet's next block.
    pub fn raw_txid(&self, raw: &[u8]) -> Result<String> {
        use zcash_primitives::transaction::Transaction;
        use zcash_protocol::consensus::{BlockHeight, BranchId};

        let height = self.next_height();
        let branch = BranchId::for_height(&self.network(), BlockHeight::from_u32(height.max(1)));
        let tx = Transaction::read(raw, branch)
            .map_err(|e| EngineError::Message(format!("read tx: {e}")))?;
        Ok(tx.txid().to_string())
    }

    pub fn apply_mined_raw_tx(&mut self, raw: &[u8], time: u32) -> Result<ScanDelta> {
        self.ensure_scan_healthy()?;
        let result = self.apply_mined_raw_tx_inner(raw, time);
        self.finish_scan_update(result)
    }

    fn apply_mined_raw_tx_inner(&mut self, raw: &[u8], time: u32) -> Result<ScanDelta> {
        let block = self.mined_raw_tx_block(raw, time)?;
        let d = self.apply_decoded(block)?;
        self.assert_consistent_leaf_hashes()?;
        self.recompute_pool_fields();
        Ok(d)
    }

    /// The compact block `apply_mined_raw_tx` would scan at the next height.
    pub(crate) fn mined_raw_tx_block(&self, raw: &[u8], time: u32) -> Result<CompactBlock> {
        use zcash_primitives::transaction::Transaction;
        use zcash_protocol::consensus::{BlockHeight, BranchId};

        let height = self.next_height();
        let branch = BranchId::for_height(&self.network(), BlockHeight::from_u32(height.max(1)));
        let tx = Transaction::read(&raw[..], branch)
            .map_err(|e| EngineError::Message(format!("mine tx: {e}")))?;
        let mut vtx = CompactTx {
            index: 1,
            txid: tx.txid().as_ref().to_vec(),
            fee: 0,
            spends: vec![],
            outputs: vec![],
            actions: vec![],
            ironwood_actions: vec![],
            vin: vec![],
            vout: vec![],
        };
        if let Some(bundle) = tx.orchard_bundle() {
            for action in bundle.actions() {
                vtx.actions.push(CompactOrchardAction::from(action));
            }
        }
        // After NU6.3 payments to Orchard receivers are Ironwood actions.
        if let Some(bundle) = tx.ironwood_bundle() {
            for action in bundle.actions() {
                vtx.ironwood_actions
                    .push(CompactOrchardAction::from(action));
            }
        }
        let prev_hash = self
            .prior
            .as_ref()
            .and_then(|p| super::from_hex(&p.hash).ok())
            .filter(|h| h.len() == 32)
            .unwrap_or_else(|| vec![0u8; 32]);
        let mut hash = vec![0u8; 32];
        hash[0] = (height & 0xff) as u8;
        hash[1] = 0x4d;
        hash[2] = ((height >> 8) & 0xff) as u8;
        Ok(CompactBlock {
            height: u64::from(height),
            hash,
            prev_hash,
            time: if time == 0 { 1 } else { time },
            header: vec![],
            vtx: vec![vtx],
            chain_metadata: None,
        })
    }

    fn ensure_chain(&mut self, block: &CompactBlock) -> Result<Option<u32>> {
        validate_compact_hashes(block)?;
        let height = u32::try_from(block.height)
            .map_err(|_| EngineError::Message("block height overflow".into()))?;
        let incoming = to_hex(&block.hash);
        if let Some(have) = self.hash_at(height) {
            if have == incoming {
                return Ok(None);
            }
            self.rewind_to_height(height.saturating_sub(1))?;
        }
        if !block.prev_hash.is_empty() {
            if let Some(prev_h) = height.checked_sub(1) {
                if let Some(have_prev) = self.hash_at(prev_h) {
                    let have_bytes = super::from_hex(have_prev).unwrap_or_default();
                    if have_bytes != block.prev_hash {
                        return Err(self.step_back_from_fork(height)?);
                    }
                }
            }
        }
        let expect = self.next_height();
        if height != expect {
            return Err(EngineError::Message(format!(
                "expected compact block {expect}, got {height}"
            )));
        }
        if self
            .reorg_probe
            .is_some_and(|(kept, _)| height > kept.saturating_add(1))
        {
            self.reorg_probe = None;
        }
        Ok(Some(height))
    }

    /// `height` does not extend our block at `height - 1`, so the fork is at
    /// or below that block. The new chain's blocks are not among our saved
    /// hashes, so its parent cannot be looked up: step back, have the caller
    /// refetch from the returned height, and double the step when the first
    /// refetched block still does not extend. Searching straight back to the
    /// birthday turned a one-block tip reorg into a full rescan that the sync
    /// refused to save. A fork below the oldest saved hash restarts at the
    /// birthday; when older hashes were pruned that keeps the session invalid
    /// (as before), so a long history is never replaced by a rescan unasked.
    fn step_back_from_fork(&mut self, height: u32) -> Result<EngineError> {
        let repeat = self
            .reorg_probe
            .filter(|&(kept, _)| kept.saturating_add(1) == height);
        let step = repeat.map_or(REORG_FIRST_STEP, |(_, step)| step.saturating_mul(2));
        let oldest = self.block_hashes.keys().next().copied();
        let exhausted = match (oldest, repeat) {
            (None, _) => true,
            (Some(oldest), Some((kept, _))) => kept <= oldest,
            _ => false,
        };
        let target = match oldest {
            Some(oldest) if !exhausted => height.saturating_sub(1).saturating_sub(step).max(oldest),
            _ => self.birthday().saturating_sub(1),
        };
        let pruned = oldest.is_none_or(|oldest| oldest > self.birthday());
        self.rewind_to_height(target)?;
        let next = self.next_height();
        self.reorg_probe = Some((next.saturating_sub(1), step));
        if exhausted && pruned {
            self.fail_close_deep_fork(height);
        }
        Ok(EngineError::Reorg { height, next })
    }

    fn apply_decoded(&mut self, block: CompactBlock) -> Result<ScanDelta> {
        let keys = compact_has_shielded(&block)
            .then(|| self.scan_keys())
            .transpose()?;
        self.apply_decoded_with_keys(block, keys.as_deref())
    }

    fn apply_decoded_with_keys(
        &mut self,
        block: CompactBlock,
        keys: Option<&ScanKeys>,
    ) -> Result<ScanDelta> {
        let Some(height) = self.ensure_chain(&block)? else {
            return Ok(ScanDelta {
                height: block.height as u32,
                notes_found: 0,
                spends_found: 0,
            });
        };

        let mut revealed = 0u32;
        if deferred_scan::block_can_spend(&block) {
            revealed = self.reveal_deferred_before(height)?;
        }

        let mut spends_found = 0u32;
        for tx in &block.vtx {
            let txid = to_hex(&tx.txid);
            for s in &tx.spends {
                spends_found += self.mark_spent(&s.nf, &txid, height, block.time);
            }
            for a in &tx.actions {
                spends_found += self.mark_spent(&a.nullifier, &txid, height, block.time);
            }
            for a in &tx.ironwood_actions {
                spends_found += self.mark_spent(&a.nullifier, &txid, height, block.time);
            }
        }

        // The immediate path reads candidates from the block the caller sent.
        // A deferred block may still be missing tree sizes; those candidates
        // are collected after ingest fills them.
        let enhance = super::private_enhance::candidates(&block);
        let block_time = block.time;
        let block_txids: Vec<String> = block.vtx.iter().map(|t| to_hex(&t.txid)).collect();
        if !compact_has_shielded(&block) {
            let (sap, orch, iron) = empty_tree_sizes(&block, self.prior.as_ref());
            self.append_sapling(height, &[])?;
            self.append_orchard(height, &[])?;
            self.append_ironwood(height, &[])?;
            // Inclusion has to land before set_scanned releases expired spends.
            self.note_included(height, block_time, &block_txids);
            self.set_scanned(
                height,
                Self::make_prior(height, hash32(&block.hash), sap, orch, iron),
            )?;
            return Ok(ScanDelta {
                height,
                notes_found: revealed,
                spends_found,
            });
        }

        if self.should_defer_block(&block) {
            let mut block = block;
            if block.chain_metadata.is_none() {
                let (sapling, orchard, ironwood) = self.frontier_tree_sizes();
                crate::scan::ensure_compact_chain_metadata(
                    std::slice::from_mut(&mut block),
                    sapling,
                    orchard,
                    ironwood,
                );
            }
            let enhance = super::private_enhance::candidates(&block);
            let ingested = self.ingest_deferred_block(block)?;
            self.note_included(height, block_time, &block_txids);
            self.set_scanned(
                height,
                Self::make_prior(
                    height,
                    ingested.hash,
                    ingested.sapling,
                    ingested.orchard,
                    ingested.ironwood,
                ),
            )?;
            self.retain_enhance_candidates(enhance);
            return Ok(ScanDelta {
                height,
                notes_found: ingested.notes_found.saturating_add(revealed),
                spends_found,
            });
        }

        let network = self.network();
        let nfs = Nullifiers::empty();
        let prior = self.prior_metadata()?;
        let keys = keys.ok_or_else(|| EngineError::Message("missing shielded scan keys".into()))?;
        let scanned = scan_block(&network, block, keys, &nfs, prior.as_ref())
            .map_err(|e| EngineError::Message(format!("scan_block: {e}")))?;

        let mut notes_found = 0u32;
        for wtx in scanned.transactions() {
            let txid = to_hex(wtx.txid().as_ref());
            notes_found += self.ingest_sapling(&txid, height, wtx.sapling_outputs())?;
            notes_found += self.ingest_orchard(&txid, height, "orchard", wtx.orchard_outputs())?;
            notes_found +=
                self.ingest_orchard(&txid, height, "ironwood", wtx.ironwood_outputs())?;
        }

        self.append_sapling(height, scanned.sapling().commitments())?;
        self.append_orchard(height, scanned.orchard().commitments())?;
        self.append_ironwood(height, scanned.ironwood().commitments())?;

        let sapling_sz = scanned.sapling().final_tree_size();
        let orchard_sz = scanned.orchard().final_tree_size();
        let ironwood_sz = scanned.ironwood().final_tree_size();
        let hash = scanned.block_hash();
        // A saved send is mined when its id is in this block, even if no note
        // of ours decrypted. Expiry is only 40 blocks later; missing the link
        // shows that mined send as expired once the chain passes it.
        self.note_included(height, block_time, &block_txids);
        self.set_scanned(
            height,
            Self::make_prior(height, hash, sapling_sz, orchard_sz, ironwood_sz),
        )?;
        self.retain_enhance_candidates(enhance);

        Ok(ScanDelta {
            height,
            notes_found: notes_found.saturating_add(revealed),
            spends_found,
        })
    }

    /// Record that a transaction we already track was in this block.
    ///
    /// Nullifier matching and trial decryption also set `mined_height`, but
    /// either can miss a send we built. `set_scanned` then treats it as
    /// expired once `expiry_height` is reached and releases its inputs.
    fn note_included(&mut self, height: u32, time: u32, txids: &[String]) {
        for txid in txids {
            let Some(agg) = self.tracked_tx_mut(txid) else {
                continue;
            };
            if agg.mined_height.is_none() {
                agg.mined_height = Some(height);
            }
            if agg.scanned_mined_height.is_none() {
                agg.scanned_mined_height = Some(height);
            }
            if time != 0 && agg.block_time.is_none() {
                agg.block_time = Some(time);
            }
        }
    }

    /// Trial-decrypt shielded compact blocks on the Rayon pool, then ingest in height order.
    /// Empty (no sapling/orchard/ironwood) blocks never enter the pool — scheduling
    /// 4000 no-op tasks was slower than single-thread on sparse testnet.
    /// Each block must carry `chain_metadata` so `scan_block` does not need prior tree state.
    ///
    /// Live Sinsemilla `batch_insert` is deferred until `finalize_scan_trees` when the
    /// in-memory trees are not yet built (cold / rescan). selective shard scanning drops unmarked
    /// completed shards (seeded `GetSubtreeRoots` stand in). Incremental catch-up hashes
    /// live. Decrypt still runs here so download can overlap apply.
    fn apply_decoded_parallel(&mut self, blocks: Vec<CompactBlock>) -> Result<Vec<ScanDelta>> {
        self.apply_decoded_parallel_inner(blocks)
    }

    fn apply_decoded_parallel_inner(
        &mut self,
        mut blocks: Vec<CompactBlock>,
    ) -> Result<Vec<ScanDelta>> {
        while !blocks.is_empty() {
            match self.ensure_chain(&blocks[0])? {
                None => {
                    blocks.remove(0);
                }
                Some(_) => break,
            }
        }
        if blocks.is_empty() {
            return Ok(Vec::new());
        }
        let expect = self.next_height();
        for (i, block) in blocks.iter().enumerate() {
            let height = u32::try_from(block.height)
                .map_err(|_| EngineError::Message("block height overflow".into()))?;
            let want = expect.saturating_add(i as u32);
            if height != want {
                return Err(EngineError::Message(format!(
                    "expected compact block {want}, got {height}"
                )));
            }
            if i > 0 && block.prev_hash != blocks[i - 1].hash {
                return Err(EngineError::Message(format!(
                    "compact block {height} prev_hash mismatch"
                )));
            }
        }

        // `ensure_chain` may have rewound a same-height replacement. Omitted
        // metadata has to describe that predecessor, or a large transaction is
        // deferred against the orphaned tip and then rejected.
        // Remember which blocks arrived without metadata. Filling them from a
        // zero frontier is not evidence that the first block continues.
        let metadata_missing: Vec<bool> = blocks
            .iter()
            .map(|block| block.chain_metadata.is_none())
            .collect();
        let (sap0, orch0, iron0) = self.frontier_tree_sizes();
        crate::scan::ensure_compact_chain_metadata(&mut blocks, sap0, orch0, iron0);

        let network = self.network();
        let n = blocks.len();
        let mut decrypts = Decrypts::new(network, n);

        // Keep raw identifiers indexed across batches without serializing derived state.
        self.prepare_tx_scan_index();

        let mut heads = Vec::with_capacity(n);
        let mut deferred_blocks: Vec<Option<CompactBlock>> = (0..n).map(|_| None).collect();
        // A later nullifier in this batch decrypts the queue before it is
        // matched. Leaving the preceding block on the Rayon path avoids a
        // serial replay of a transaction this batch is about to reveal.
        // One reverse scan: every block before the last spender stays immediate.
        // When another page follows, the last spender stays immediate too.
        // That page can open with an Orchard or Ironwood action and would
        // decrypt the queued block at once.
        let last_reveal = blocks.iter().rposition(deferred_scan::block_can_spend);
        let mut queued_outputs = self.deferred.len();
        // Metadata for the whole batch is already filled from the cursors at
        // the first block. Later blocks continue the size those earlier blocks
        // will append, which `should_defer_block` cannot see yet. The append
        // itself only advances by the commitments in the block. A history-only
        // wallet's cursor is that count, not the chain-wide final size, so
        // replacing the prediction with the reported final would make the next
        // block look continuous and then fail the cursor check.
        let (mut expect_sap, mut expect_orch, mut expect_iron) = self.append_cursors();
        for (i, block) in blocks.into_iter().enumerate() {
            let height = block.height as u32;
            let shielded = compact_has_shielded(&block);
            let (add_sap, add_orch, add_iron) = compact_commitment_counts(&block);
            let continues =
                deferred_scan::block_continues_at(&block, expect_sap, expect_orch, expect_iron);
            expect_sap = expect_sap.saturating_add(u64::from(add_sap));
            expect_orch = expect_orch.saturating_add(u64::from(add_orch));
            expect_iron = expect_iron.saturating_add(u64::from(add_iron));
            let enhance = super::private_enhance::candidates(&block);
            let (sap, orch, iron) = match &block.chain_metadata {
                Some(m) => (
                    m.sapling_commitment_tree_size,
                    m.orchard_commitment_tree_size,
                    m.ironwood_commitment_tree_size,
                ),
                None => (0, 0, 0),
            };
            if shielded {
                let mut txids = Vec::new();
                let mut spends = Vec::new();
                for tx in &block.vtx {
                    let txid_arr: Option<[u8; 32]> = tx.txid.as_slice().try_into().ok();
                    if let Some(arr) = txid_arr {
                        if self.is_tracked_tx(&arr) {
                            txids.push(to_hex(&tx.txid));
                        }
                        for s in &tx.spends {
                            if let Ok(nf) = <[u8; 32]>::try_from(s.nf.as_slice()) {
                                spends.push((arr, nf));
                            }
                        }
                        for a in &tx.actions {
                            if let Ok(nf) = <[u8; 32]>::try_from(a.nullifier.as_slice()) {
                                spends.push((arr, nf));
                            }
                        }
                        for a in &tx.ironwood_actions {
                            if let Ok(nf) = <[u8; 32]>::try_from(a.nullifier.as_slice()) {
                                spends.push((arr, nf));
                            }
                        }
                    } else if self.is_tracked_tx(&tx.txid) {
                        txids.push(to_hex(&tx.txid));
                    }
                }
                // A metadata-less first block has no predecessor and no seeded
                // birthday frontier. The zero fill above is not a cursor, so
                // that block stays immediate. A later block in this batch, a
                // block that arrived with metadata, or a real frontier still
                // defers when it continues the note cursors.
                let omitted_without_frontier =
                    metadata_missing[i] && i == 0 && self.prior.is_none() && !self.trees_ready();
                let mut defer = self.defer_large_outputs
                    && queued_outputs < deferred_scan::DEFERRED_QUEUE_LIMIT
                    && deferred_scan::block_should_defer(&block)
                    && (self.trees_ready() || continues)
                    && !omitted_without_frontier;
                if defer
                    && last_reveal
                        .is_some_and(|last| i < last || (self.scan_continues && i == last))
                {
                    defer = false;
                }
                if defer {
                    queued_outputs =
                        queued_outputs.saturating_add(deferred_scan::deferred_output_count(&block));
                }
                heads.push(Head {
                    height,
                    time: block.time,
                    hash: Vec::new(),
                    sap,
                    orch,
                    iron,
                    shielded: true,
                    txids,
                    spends,
                    enhance,
                });
                if defer {
                    deferred_blocks[i] = Some(block);
                } else {
                    decrypts.push(self, i, block)?;
                }
            } else {
                let mut txids = Vec::new();
                for tx in &block.vtx {
                    if self.is_tracked_tx(&tx.txid) {
                        txids.push(to_hex(&tx.txid));
                    }
                }
                heads.push(Head {
                    height,
                    time: block.time,
                    hash: block.hash,
                    sap,
                    orch,
                    iron,
                    shielded: false,
                    txids,
                    spends: Vec::new(),
                    enhance: Vec::new(),
                });
            }
        }

        decrypts.finish_queue(self)?;

        let mut out = Vec::with_capacity(heads.len());
        let mut i = 0;
        while i < heads.len() {
            if !heads[i].shielded {
                let start = i;
                while i < heads.len() && !heads[i].shielded {
                    i += 1;
                }
                self.ingest_empty_run(&heads[start..i], &mut out)?;
                continue;
            }
            if deferred_blocks[i].is_some() {
                let height = heads[i].height;
                let time = heads[i].time;
                let txids = heads[i].txids.clone();
                let enhance = heads[i].enhance.clone();
                let spends = heads[i].spends.clone();
                let revealed = if spends.is_empty() {
                    0
                } else {
                    self.reveal_deferred_before(height)?
                };
                let mut spends_found = 0u32;
                for (txid_bytes, nf_bytes) in &spends {
                    if let Some(note_idx) = self.tracked_note_index(nf_bytes) {
                        let txid = to_hex(txid_bytes);
                        spends_found += self.mark_spent_at(note_idx, nf_bytes, &txid, height, time);
                    }
                }
                let block = deferred_blocks[i].take().expect("deferred compact block");
                let ingested = self.ingest_deferred_block(block)?;
                self.note_included(height, time, &txids);
                self.set_scanned(
                    height,
                    Self::make_prior(
                        height,
                        ingested.hash,
                        ingested.sapling,
                        ingested.orchard,
                        ingested.ironwood,
                    ),
                )?;
                self.retain_enhance_candidates(enhance);
                out.push(ScanDelta {
                    height,
                    notes_found: ingested.notes_found.saturating_add(revealed),
                    spends_found,
                });
                i += 1;
                continue;
            }
            let head = &heads[i];
            let sc = decrypts.take(i)?;
            let revealed = if head.spends.is_empty() {
                0
            } else {
                self.reveal_deferred_before(head.height)?
            };
            let mut spends_found = 0u32;
            for (txid_bytes, nf_bytes) in &head.spends {
                if let Some(note_idx) = self.tracked_note_index(nf_bytes) {
                    let txid = to_hex(txid_bytes);
                    spends_found +=
                        self.mark_spent_at(note_idx, nf_bytes, &txid, head.height, head.time);
                }
            }
            match sc {
                DecryptOut::Empty {
                    hash,
                    sapling_sz,
                    orchard_sz,
                    ironwood_sz,
                } => {
                    // No new receipt is created here. Stamp a send we already
                    // track before finish_empty can release it as expired.
                    self.note_included(head.height, head.time, &head.txids);
                    self.finish_empty(
                        head.height,
                        &hash,
                        sapling_sz,
                        orchard_sz,
                        ironwood_sz,
                        true,
                    )?;
                    self.retain_enhance_candidates(head.enhance.clone());
                    out.push(ScanDelta {
                        height: head.height,
                        notes_found: revealed,
                        spends_found,
                    });
                }
                DecryptOut::Scanned(sc) => {
                    let mut notes_found = 0u32;
                    for wtx in sc.transactions() {
                        let txid = to_hex(wtx.txid().as_ref());
                        notes_found +=
                            self.ingest_sapling(&txid, head.height, wtx.sapling_outputs())?;
                        notes_found += self.ingest_orchard(
                            &txid,
                            head.height,
                            "orchard",
                            wtx.orchard_outputs(),
                        )?;
                        notes_found += self.ingest_orchard(
                            &txid,
                            head.height,
                            "ironwood",
                            wtx.ironwood_outputs(),
                        )?;
                        if head.time != 0 {
                            if let Some(agg) = self.tracked_tx_mut(&txid) {
                                if agg.block_time.is_none() {
                                    agg.block_time = Some(head.time);
                                }
                            }
                        }
                    }
                    self.append_sapling(head.height, sc.sapling().commitments())?;
                    self.append_orchard(head.height, sc.orchard().commitments())?;
                    self.append_ironwood(head.height, sc.ironwood().commitments())?;
                    // Ingest creates a receipt with a mined height and no
                    // block time. Stamp after that, and before set_scanned,
                    // so a send we already tracked is mined before expiry
                    // release and a newly decrypted receipt keeps its date.
                    self.note_included(head.height, head.time, &head.txids);
                    self.set_scanned(
                        head.height,
                        Self::make_prior(
                            head.height,
                            sc.block_hash(),
                            sc.sapling().final_tree_size(),
                            sc.orchard().final_tree_size(),
                            sc.ironwood().final_tree_size(),
                        ),
                    )?;
                    self.retain_enhance_candidates(head.enhance.clone());
                    out.push(ScanDelta {
                        height: head.height,
                        notes_found: notes_found.saturating_add(revealed),
                        spends_found,
                    });
                }
            }
            i += 1;
        }
        Ok(out)
    }

    fn ingest_empty_run(&mut self, run: &[Head], out: &mut Vec<ScanDelta>) -> Result<()> {
        if run.is_empty() {
            return Ok(());
        }
        let mut last_cp = self
            .sapling_leaves
            .last()
            .map(|l| l.height)
            .unwrap_or(self.scanned_height());
        for (i, h) in run.iter().enumerate() {
            let is_last = i + 1 == run.len();
            let checkpoint =
                is_last || h.height.saturating_sub(last_cp) >= crate::scan::CHECKPOINT_EVERY;
            self.note_included(h.height, h.time, &h.txids);
            self.finish_empty(h.height, &h.hash, h.sap, h.orch, h.iron, checkpoint)?;
            if checkpoint {
                last_cp = h.height;
            }
            out.push(ScanDelta {
                height: h.height,
                notes_found: 0,
                spends_found: 0,
            });
        }
        Ok(())
    }

    fn finish_empty(
        &mut self,
        height: u32,
        hash: &[u8],
        sapling_sz: u32,
        orchard_sz: u32,
        ironwood_sz: u32,
        checkpoint: bool,
    ) -> Result<()> {
        let (sap, orch, iron) = if sapling_sz == 0 && orchard_sz == 0 && ironwood_sz == 0 {
            if let Some(p) = &self.prior {
                (
                    p.sapling_tree_size,
                    p.orchard_tree_size,
                    p.ironwood_tree_size,
                )
            } else {
                (0, 0, 0)
            }
        } else {
            (sapling_sz, orchard_sz, ironwood_sz)
        };
        if checkpoint {
            self.append_sapling(height, &[])?;
            self.append_orchard(height, &[])?;
            self.append_ironwood(height, &[])?;
        }
        self.set_scanned(
            height,
            Self::make_prior(height, hash32(hash), sap, orch, iron),
        )?;
        Ok(())
    }

    fn mark_spent_at(
        &mut self,
        note_idx: usize,
        nf: &[u8],
        spent_in: &str,
        height: u32,
        time: u32,
    ) -> u32 {
        let nf_hex = to_hex(nf);
        let mut newly = false;
        let mut value = 0u64;
        if let Some(n) = self.note_status_mut().get_mut(note_idx) {
            if n.nf == nf_hex {
                if !n.spent {
                    n.spent = true;
                    n.spent_in = Some(spent_in.to_string());
                    n.spent_height = Some(height);
                    value = n.value_zat;
                    newly = true;
                } else if n.spent_height.is_none() {
                    n.spent_in = Some(spent_in.to_string());
                    n.spent_height = Some(height);
                }
            } else {
                return self.mark_spent(nf, spent_in, height, time);
            }
        } else {
            return self.mark_spent(nf, spent_in, height, time);
        }
        self.mark_spend_nf(&nf_hex, Some(spent_in));
        #[cfg(feature = "transparent-pir")]
        self.transparent_pir.projected_transactions.remove(spent_in);
        let agg = self.track_tx(spent_in);
        agg.mined_height = Some(height);
        agg.scanned_mined_height = Some(height);
        if time != 0 && agg.block_time.is_none() {
            agg.block_time = Some(time);
        }
        if newly {
            agg.spent_zat = agg.spent_zat.saturating_add(value);
            agg.spent_notes = agg.spent_notes.saturating_add(1);
        }
        1
    }

    fn mark_spent(&mut self, nf: &[u8], spent_in: &str, height: u32, time: u32) -> u32 {
        if nf.is_empty() {
            return 0;
        }
        let nf_hex = to_hex(nf);
        let mut hit = 0u32;
        let mut newly = false;
        let mut value = 0u64;
        for n in self.note_status_mut() {
            if n.nf != nf_hex {
                continue;
            }
            if !n.spent {
                n.spent = true;
                n.spent_in = Some(spent_in.to_string());
                n.spent_height = Some(height);
                value = n.value_zat;
                newly = true;
            } else if n.spent_height.is_none() {
                n.spent_in = Some(spent_in.to_string());
                n.spent_height = Some(height);
            }
            hit = 1;
            break;
        }
        if hit == 1 {
            self.mark_spend_nf(&nf_hex, Some(spent_in));
            #[cfg(feature = "transparent-pir")]
            self.transparent_pir.projected_transactions.remove(spent_in);
            let agg = self.track_tx(spent_in);
            agg.mined_height = Some(height);
            agg.scanned_mined_height = Some(height);
            if time != 0 && agg.block_time.is_none() {
                agg.block_time = Some(time);
            }
            if newly {
                agg.spent_zat = agg.spent_zat.saturating_add(value);
                agg.spent_notes = agg.spent_notes.saturating_add(1);
            }
        }
        hit
    }

    fn ingest_sapling(
        &mut self,
        txid: &str,
        height: u32,
        outs: &[WalletSaplingOutput<u32>],
    ) -> Result<u32> {
        if !outs.is_empty() {
            self.prepare_received_pool("sapling");
        }
        let mut n = 0u32;
        for o in outs {
            let value = u64::from(o.note().value().inner());
            let nf = o.nf().map(|nf| to_hex(nf.as_ref())).unwrap_or_default();
            self.push_note(TrackedNote {
                pool: "sapling".into(),
                txid: txid.into(),
                output_index: o.index() as u32,
                value_zat: value,
                nf,
                is_change: o.is_change(),
                spent: false,
                spent_in: None,
                spent_height: None,
                mined_height: height,
                diversifier: Some(to_hex(&o.note().recipient().diversifier().0)),
            });
            n += 1;
        }
        Ok(n)
    }

    fn ingest_orchard(
        &mut self,
        txid: &str,
        height: u32,
        pool: &str,
        outs: &[WalletOrchardOutput<u32>],
    ) -> Result<u32> {
        if !outs.is_empty() {
            self.prepare_received_pool(pool);
        }
        let mut n = 0u32;
        let shielded = if pool == "ironwood" {
            zcash_protocol::ShieldedPool::Ironwood
        } else {
            zcash_protocol::ShieldedPool::Orchard
        };
        for o in outs {
            let value = o.note().0.value().inner();
            let nf = o
                .nf()
                .map(|nf| to_hex(nf.to_bytes().as_ref()))
                .unwrap_or_default();
            self.push_spend_note(
                shielded,
                txid,
                o.index() as u16,
                o.note_commitment_tree_position(),
                height,
                o.recipient_key_scope(),
                &o.note().0,
                o.nf(),
                o.is_change(),
            )?;
            self.push_note(TrackedNote {
                pool: pool.into(),
                txid: txid.into(),
                output_index: o.index() as u32,
                value_zat: value,
                nf,
                is_change: o.is_change(),
                spent: false,
                spent_in: None,
                spent_height: None,
                mined_height: height,
                diversifier: Some(to_hex(o.note().0.recipient().diversifier().as_array())),
            });
            n += 1;
        }
        Ok(n)
    }

    fn push_note(&mut self, note: TrackedNote) {
        #[cfg(feature = "transparent-pir")]
        self.transparent_pir
            .projected_transactions
            .remove(&note.txid);
        if self.has_tracked_note(&note) {
            let agg = self.track_tx(&note.txid);
            agg.mined_height = Some(note.mined_height);
            agg.scanned_mined_height = Some(note.mined_height);
            return;
        }
        let agg = self.track_tx(&note.txid);
        // A send/shield we constructed already filled spent/received; only stamp height.
        let preaccounted_receipt = agg.receipt_totals_recorded;
        agg.mined_height = Some(note.mined_height);
        agg.scanned_mined_height = Some(note.mined_height);
        if !preaccounted_receipt {
            agg.received_zat = agg.received_zat.saturating_add(note.value_zat);
            agg.received_notes = agg.received_notes.saturating_add(1);
            agg.has_change = agg.has_change || note.is_change;
        }
        self.append_tracked_note(note);
    }

    /// Trial-decrypt a mempool (unmined) raw transaction. Transparent outputs to our
    /// t-addr become height-0 UTXOs; Orchard notes become pending history (not spendable
    /// until the compact-block scan gives a tree position).
    pub fn apply_raw_tx(&mut self, raw: &[u8]) -> Result<u32> {
        use zcash_primitives::transaction::Transaction;
        use zcash_protocol::consensus::{BlockHeight, BranchId};

        let height = BlockHeight::from_u32(self.scanned_height().saturating_add(1));
        let branch = BranchId::for_height(&self.network(), height);
        let tx = Transaction::read(&raw[..], branch)
            .map_err(|e| EngineError::Message(format!("mempool tx: {e}")))?;
        let txid = to_hex(tx.txid().as_ref());
        let mut found = 0u32;

        #[cfg(feature = "transparent-inputs")]
        if let Some(tb) = tx.transparent_bundle() {
            use zcash_keys::encoding::AddressCodec;
            let ours = self.transparent_address().map(str::to_string);
            let mut receipts = Vec::new();
            for (index, output) in tb.vout.iter().enumerate() {
                if let Some(address) = output.recipient_address() {
                    let encoded = address.encode(&self.network);
                    if ours.as_deref() == Some(encoded.as_str())
                        || self.utxos.iter().any(|u| u.address == encoded)
                    {
                        receipts.push((txid.clone(), index as u32, u64::from(output.value())));
                    }
                }
            }
            self.preflight_transparent_receipts(&receipts)?;
            if receipts.iter().any(|(id, index, value)| {
                self.utxos
                    .iter()
                    .any(|u| u.txid == *id && u.index == *index && u.value_zat != *value)
            }) {
                return Err(EngineError::Message("transparent_receipt_conflict".into()));
            }
            for (i, out) in tb.vout.iter().enumerate() {
                let Some(addr) = out.recipient_address() else {
                    continue;
                };
                let enc = addr.encode(&self.network);
                let ours_hit = ours.as_deref() == Some(enc.as_str())
                    || self.utxos.iter().any(|u| u.address == enc);
                if !ours_hit {
                    continue;
                }
                let idx = i as u32;
                if let Some(u) = self
                    .utxos
                    .iter_mut()
                    .find(|u| u.txid == txid && u.index == idx)
                {
                    if u.coinbase != super::store::CoinbaseStatus::Coinbase {
                        u.coinbase =
                            super::store::CoinbaseStatus::from_transaction(tb.is_coinbase());
                    }
                    self.credit_transparent_receipt(
                        &txid,
                        idx,
                        u64::from(out.value()),
                        Some(0),
                        false,
                    );
                    found += 1;
                    continue;
                }
                self.utxos.push(super::store::StoredUtxo {
                    coinbase: super::store::CoinbaseStatus::from_transaction(tb.is_coinbase()),
                    txid: txid.clone(),
                    index: idx,
                    script: super::to_hex(&out.script_pubkey().0 .0),
                    value_zat: u64::from(out.value()),
                    height: 0,
                    address: enc,
                    spent: false,
                    spent_in: None,
                    scanned_spend: None,
                });
                self.credit_transparent_receipt(&txid, idx, u64::from(out.value()), Some(0), false);
                found += 1;
            }
        }

        let memos = self.enhance_transaction(&tx)?;
        let inbound_n = self.txs().get(&txid).map(|a| a.received_notes).unwrap_or(0);
        if inbound_n > 0 {
            found = found.saturating_add(inbound_n);
        }
        let _ = memos;
        self.recompute_pool_fields();
        Ok(found)
    }

    /// Decrypt memos from a full raw transaction (`GetTransaction` / `getrawtransaction`).
    pub fn enhance_raw_tx(&mut self, raw: &[u8]) -> Result<u32> {
        use zcash_primitives::transaction::Transaction;
        use zcash_protocol::consensus::{BlockHeight, BranchId};

        let height = BlockHeight::from_u32(self.scanned_height().saturating_add(1));
        let read = |branch| {
            let mut remaining = raw;
            let tx = Transaction::read(&mut remaining, branch)
                .map_err(|e| EngineError::Message(format!("enhance tx: {e}")))?;
            if !remaining.is_empty() {
                return Err(EngineError::Message("enhance tx: trailing bytes".into()));
            }
            Ok(tx)
        };
        let mut tx = read(BranchId::for_height(&self.network(), height))?;
        if let Some(mined) = self
            .txs()
            .get(&to_hex(tx.txid().as_ref()))
            .and_then(|agg| agg.mined_height)
        {
            let branch = BranchId::for_height(&self.network(), BlockHeight::from_u32(mined));
            // V4 IDs hash the serialized bytes and do not depend on this parse
            // context. Once identified, give historical V4 transactions their
            // mined branch; V5/V6 already carry it in their serialized header.
            if tx.consensus_branch_id() != branch {
                tx = read(branch)?;
            }
        }
        self.enhance_transaction(&tx)
    }

    fn enhance_transaction(
        &mut self,
        tx: &zcash_primitives::transaction::Transaction,
    ) -> Result<u32> {
        use std::collections::HashMap;
        use zcash_client_backend::decrypt_transaction;
        use zcash_client_backend::TransferType;
        use zcash_protocol::consensus::BlockHeight;
        use zcash_protocol::memo::Memo;

        let txid = to_hex(tx.txid().as_ref());
        let ufvk = self.decode_ufvk()?;
        let mut keys = HashMap::new();
        keys.insert(0u32, ufvk);
        let tip = BlockHeight::from_u32(self.scanned_height());
        // Sapling plaintext versions are height-dependent around ZIP 212.
        // Treating every historical transaction as pending at today's tip can
        // silently decrypt zero memos, which must not become a completed result.
        let mined = self
            .txs()
            .get(&txid)
            .and_then(|agg| agg.mined_height)
            .map(BlockHeight::from_u32);
        let decrypted = decrypt_transaction(&self.network(), mined, Some(tip), tx, &keys);
        let mut memos = Vec::new();
        let known_receipts: std::collections::HashSet<_> = self
            .notes()
            .iter()
            .filter(|note| note.txid == txid)
            .map(|note| (note.pool.clone(), note.output_index))
            .collect();
        let mut unaccounted_zat = 0u64;
        let mut unaccounted_n = 0u32;
        let mut inbound_n = 0u32;
        let mut sapling_received = 0u64;
        let mut orchard_received = 0u64;
        let mut ironwood_received = 0u64;
        let mut outgoing_shielded_zat = 0u64;
        for o in decrypted
            .orchard_outputs()
            .iter()
            .chain(decrypted.ironwood_outputs())
        {
            if matches!(
                o.transfer_type(),
                TransferType::Incoming | TransferType::Outgoing | TransferType::AccountInternal
            ) {
                if let Ok(Memo::Text(t)) = Memo::try_from(o.memo()) {
                    let s = t.to_string();
                    if !s.is_empty() && !memos.contains(&s) {
                        memos.push(s);
                    }
                }
            }
            if matches!(
                o.transfer_type(),
                TransferType::Incoming | TransferType::AccountInternal
            ) {
                let value = o.note().0.value().inner();
                let pool = match o.note().1 {
                    orchard::ValuePool::Orchard => "orchard",
                    orchard::ValuePool::Ironwood => "ironwood",
                };
                if !known_receipts.contains(&(pool.to_string(), o.index() as u32)) {
                    unaccounted_zat = unaccounted_zat.saturating_add(value);
                    unaccounted_n += 1;
                }
                let pool_received = match o.note().1 {
                    orchard::ValuePool::Orchard => &mut orchard_received,
                    orchard::ValuePool::Ironwood => &mut ironwood_received,
                };
                *pool_received = pool_received.saturating_add(value);
                inbound_n += 1;
            } else if matches!(o.transfer_type(), TransferType::Outgoing) {
                outgoing_shielded_zat =
                    outgoing_shielded_zat.saturating_add(o.note().0.value().inner());
            }
        }
        for o in decrypted.sapling_outputs() {
            if let Ok(Memo::Text(t)) = Memo::try_from(o.memo()) {
                let s = t.to_string();
                if !s.is_empty() && !memos.contains(&s) {
                    memos.push(s);
                }
            }
            if matches!(
                o.transfer_type(),
                TransferType::Incoming | TransferType::AccountInternal
            ) {
                let value = o.note().value().inner();
                if !known_receipts.contains(&("sapling".to_string(), o.index() as u32)) {
                    unaccounted_zat = unaccounted_zat.saturating_add(value);
                    unaccounted_n += 1;
                }
                sapling_received = sapling_received.saturating_add(value);
                inbound_n += 1;
            } else if matches!(o.transfer_type(), TransferType::Outgoing) {
                outgoing_shielded_zat =
                    outgoing_shielded_zat.saturating_add(o.note().value().inner());
            }
        }
        let already = self.txs().contains_key(&txid);
        let observed_output = !decrypted.sapling_outputs().is_empty()
            || !decrypted.orchard_outputs().is_empty()
            || !decrypted.ironwood_outputs().is_empty();
        // Being known from compact scan is not evidence of successful full
        // decryption. Blank incoming AND recovered outgoing memos do count.
        if !already && inbound_n == 0 && memos.is_empty() {
            return Ok(0);
        }
        let expiry = Some(u32::from(tx.expiry_height()));
        let (transparent_inputs, transparent_outputs) = tx
            .transparent_bundle()
            .map(|bundle| {
                let inputs: Vec<_> = bundle
                    .vin
                    .iter()
                    .map(|input| {
                        let prev = input.prevout();
                        super::store::HistoryOutpoint {
                            txid: WebWallet::display_txid(&to_hex(prev.hash())),
                            index: prev.n(),
                        }
                    })
                    .collect();
                let outputs: Vec<_> = bundle
                    .vout
                    .iter()
                    .enumerate()
                    .map(|(index, output)| super::store::HistoryOutput {
                        index: index as u32,
                        value_zat: u64::from(output.value()),
                    })
                    .collect();
                (inputs, outputs)
            })
            .unwrap_or_default();
        // With no transparent or PQ inputs, shielded value balances minus
        // public and PQ outputs completely determine the chain fee. A
        // transparent or PQ input requires its previous output value, resolved
        // by the history layer only when that previous transaction is known.
        let has_pq_inputs = tx
            .pq_parts()
            .is_some_and(|parts| !parts.inputs().is_empty());
        let pq_outputs: i128 = tx
            .pq_parts()
            .map(|parts| {
                parts
                    .outputs()
                    .iter()
                    .map(|output| output.value().into_u64() as i128)
                    .sum()
            })
            .unwrap_or(0);
        let chain_fee = if transparent_inputs.is_empty() && !has_pq_inputs {
            let sapling = tx
                .sapling_bundle()
                .map(|bundle| i64::from(*bundle.value_balance()) as i128)
                .unwrap_or(0);
            let orchard = tx
                .orchard_bundle()
                .map(|bundle| i64::from(*bundle.value_balance()) as i128)
                .unwrap_or(0);
            let ironwood = tx
                .ironwood_bundle()
                .map(|bundle| i64::from(*bundle.value_balance()) as i128)
                .unwrap_or(0);
            let public_outputs: i128 = transparent_outputs
                .iter()
                .map(|output: &super::store::HistoryOutput| output.value_zat as i128)
                .sum();
            u64::try_from(sapling + orchard + ironwood - public_outputs - pq_outputs).ok()
        } else {
            None
        };
        let expected_incoming = self.notes().iter().any(|note| note.txid == txid);
        let agg = self.track_tx(&txid);
        if inbound_n > 0 && !agg.receipt_totals_recorded {
            agg.received_zat = agg.received_zat.saturating_add(unaccounted_zat);
            agg.received_notes = agg.received_notes.saturating_add(unaccounted_n);
            agg.receipt_totals_recorded = true;
            agg.sapling_received = sapling_received;
            agg.orchard_received = orchard_received;
            agg.ironwood_received = ironwood_received;
            agg.expiry_height = expiry;
        }
        if !memos.is_empty() {
            for m in memos {
                if !agg.memos.contains(&m) {
                    agg.memos.push(m);
                }
            }
        }
        // A mined spend with no incoming outputs may deliberately omit outgoing
        // recovery (no OVK), or have no shielded outputs at all. The same full
        // transaction cannot yield more on retry. Still require decryption when
        // compact scanning found an incoming note: historical branch/ZIP-212
        // context errors must not silently turn that missing memo into success.
        let spent_only = agg.mined_height.is_some()
            && !expected_incoming
            && agg.spent_notes > 0
            && agg.received_notes == 0
            && agg.sapling_received == 0
            && agg.orchard_received == 0
            && agg.ironwood_received == 0;
        agg.enhancement_complete |= observed_output || spent_only;
        if observed_output || spent_only {
            agg.memo_recovered = Some(agg.memo_recovered == Some(true) || observed_output);
        }
        agg.history_metadata_complete = true;
        agg.outgoing_shielded_zat = outgoing_shielded_zat;
        agg.transparent_inputs = transparent_inputs;
        agg.transparent_outputs = transparent_outputs;
        if chain_fee.is_some() {
            agg.fee_zat = chain_fee;
            agg.fee_from_full_transaction = true;
        }
        agg.ironwood_fee_from_full_transaction = Self::pure_ironwood_fee(tx);
        let count = agg.memos.len() as u32;
        #[cfg(any(feature = "private-enhance", test))]
        {
            let recovered: Vec<_> = decrypted
                .ironwood_outputs()
                .iter()
                .map(|output| {
                    let outgoing = matches!(output.transfer_type(), TransferType::Outgoing)
                        .then(|| output.note().0.value().inner());
                    (output.index() as u32, outgoing)
                })
                .collect();
            let ironwood_outflow = tx
                .ironwood_bundle()
                .and_then(|bundle| u64::try_from(i64::from(*bundle.value_balance())).ok());
            self.reconcile_full_ironwood_decryption(&txid, &recovered, ironwood_outflow);
        }
        Ok(count)
    }

    pub fn apply_mempool_json(&mut self, json: &str) -> Result<u32> {
        let v: serde_json::Value = serde_json::from_str(json)
            .map_err(|e| EngineError::Message(format!("mempool json: {e}")))?;
        let arr = v
            .get("txs")
            .and_then(|x| x.as_array())
            .or_else(|| v.get("hex").and_then(|x| x.as_array()))
            .ok_or_else(|| EngineError::Message("mempool txs array required".into()))?;
        let mut n = 0u32;
        for item in arr {
            let hex = item
                .as_str()
                .or_else(|| item.get("hex").and_then(|x| x.as_str()))
                .ok_or_else(|| EngineError::Message("mempool tx hex".into()))?;
            let raw = super::from_hex(hex).map_err(EngineError::Message)?;
            n = n.saturating_add(self.apply_raw_tx(&raw)?);
        }
        self.recompute_pool_fields();
        Ok(n)
    }
}

/// Trial decryption of one blob's shielded blocks. Small batches stay serial
/// so routine new-block sync does not wake the whole pool. For larger batches
/// with a thread pool and a caller outside it (the scan worker, or a native
/// thread), blocks go to the pool as they are read. This thread ingests a
/// block once it and all earlier blocks are done, overlapping decryption instead
/// of leaving the pool idle. Otherwise the whole blob decrypts first.
struct Decrypts {
    network: crate::Network,
    /// Built on the first shielded block: empty blobs never need them.
    keys: Option<std::sync::Arc<ScanKeys>>,
    parallel: bool,
    stream: Option<Stream>,
    jobs: Vec<(usize, CompactBlock)>,
    done: Vec<Option<DecryptOut>>,
}

struct Stream {
    tx: Option<std::sync::mpsc::Sender<(usize, Result<DecryptOut>)>>,
    rx: std::sync::mpsc::Receiver<(usize, Result<DecryptOut>)>,
}

impl Decrypts {
    fn new(network: crate::Network, n: usize) -> Self {
        let parallel = n > SERIAL_SCAN_MAX_BLOCKS && rayon::current_num_threads() > 1;
        // A pool thread must not block on its own pool's jobs.
        let stream = (parallel && rayon::current_thread_index().is_none()).then(|| {
            let (tx, rx) = std::sync::mpsc::channel();
            Stream { tx: Some(tx), rx }
        });
        Self {
            network,
            keys: None,
            parallel,
            stream,
            jobs: Vec::new(),
            done: (0..n).map(|_| None).collect(),
        }
    }

    fn keys(&mut self, wallet: &mut WebWallet) -> Result<std::sync::Arc<ScanKeys>> {
        if let Some(keys) = &self.keys {
            return Ok(keys.clone());
        }
        let keys = wallet.scan_keys()?;
        self.keys = Some(keys.clone());
        Ok(keys)
    }

    fn push(&mut self, wallet: &mut WebWallet, i: usize, block: CompactBlock) -> Result<()> {
        let Some(tx) = self.stream.as_ref().and_then(|s| s.tx.clone()) else {
            self.jobs.push((i, block));
            return Ok(());
        };
        let (network, keys) = (self.network, self.keys(wallet)?);
        rayon::spawn(move || {
            let out = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                decrypt_one(network, &keys, block)
            }))
            .unwrap_or_else(|_| Err(EngineError::Message("scan_block panicked".into())));
            // The receiver is gone only after an earlier error.
            let _ = tx.send((i, out));
        });
        Ok(())
    }

    /// Every block is queued: decrypt the batch now, or let the stream end.
    fn finish_queue(&mut self, wallet: &mut WebWallet) -> Result<()> {
        if let Some(stream) = &mut self.stream {
            stream.tx.take();
            return Ok(());
        }
        if self.jobs.is_empty() {
            return Ok(());
        }
        let (network, keys) = (self.network, self.keys(wallet)?);
        let jobs = std::mem::take(&mut self.jobs);
        let decrypt = |(i, block)| Ok((i, decrypt_one(network, &keys, block)?));
        let decrypted: Vec<(usize, DecryptOut)> = if self.parallel {
            jobs.into_par_iter()
                .with_min_len(1)
                .map(decrypt)
                .collect::<Result<Vec<_>>>()?
        } else {
            jobs.into_iter().map(decrypt).collect::<Result<Vec<_>>>()?
        };
        for (i, d) in decrypted {
            self.done[i] = Some(d);
        }
        Ok(())
    }

    fn take(&mut self, i: usize) -> Result<DecryptOut> {
        let missing = || EngineError::Message("missing shielded decrypt".into());
        loop {
            if let Some(d) = self.done[i].take() {
                return Ok(d);
            }
            let stream = self.stream.as_ref().ok_or_else(missing)?;
            let (j, d) = stream.rx.recv().map_err(|_| missing())?;
            self.done[j] = Some(d?);
        }
    }
}

enum DecryptOut {
    Scanned(zcash_client_backend::data_api::ScannedBlock<u32>),
    Empty {
        hash: Vec<u8>,
        sapling_sz: u32,
        orchard_sz: u32,
        ironwood_sz: u32,
    },
}

fn hash32(bytes: &[u8]) -> BlockHash {
    let mut a = [0u8; 32];
    let n = bytes.len().min(32);
    a[..n].copy_from_slice(&bytes[..n]);
    BlockHash(a)
}

fn empty_tree_sizes(
    block: &CompactBlock,
    prior: Option<&super::store::PriorMeta>,
) -> (u32, u32, u32) {
    if let Some(m) = &block.chain_metadata {
        return (
            m.sapling_commitment_tree_size,
            m.orchard_commitment_tree_size,
            m.ironwood_commitment_tree_size,
        );
    }
    if let Some(p) = prior {
        return (
            p.sapling_tree_size,
            p.orchard_tree_size,
            p.ironwood_tree_size,
        );
    }
    (0, 0, 0)
}

fn decrypt_one(
    network: crate::Network,
    keys: &ScanKeys,
    block: CompactBlock,
) -> Result<DecryptOut> {
    if !compact_has_shielded(&block) {
        let (sapling_sz, orchard_sz, ironwood_sz) = match &block.chain_metadata {
            Some(m) => (
                m.sapling_commitment_tree_size,
                m.orchard_commitment_tree_size,
                m.ironwood_commitment_tree_size,
            ),
            None => (0, 0, 0),
        };
        return Ok(DecryptOut::Empty {
            hash: block.hash,
            sapling_sz,
            orchard_sz,
            ironwood_sz,
        });
    }
    scan_block(&network, block, keys, &Nullifiers::empty(), None)
        .map(DecryptOut::Scanned)
        .map_err(|e| EngineError::Message(format!("scan_block: {e}")))
}

#[cfg(test)]
#[path = "scan_tests.rs"]
mod tests;
