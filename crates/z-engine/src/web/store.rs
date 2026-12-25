//! Versioned in-memory wallet snapshot (IndexedDB blob on the JS side).
#[cfg(feature = "transparent-pir")]
#[path = "transparent_pir.rs"]
mod transparent_pir_impl;

use super::history;
use super::live_trees::{self, StoredLiveTrees};
use super::public_data::ScanCoverage;
use super::{from_hex, to_hex, SNAPSHOT_MAGIC};
use crate::error::{EngineError, Result};
use crate::keys::AccountKeys;
use crate::offload::{self, KeptLeaf, Offload, OffloadOutput};
use crate::{format_zatoshis, zip321_uri, Balance, HistoryEntry, Network};
use incrementalmerkletree::{Address as MerkleAddress, Marking, Position, Retention};
use orchard::note::{Note as OrchardNote, RandomSeed, Rho};
use orchard::note::{NoteVersion, Nullifier as OrchardNullifier};
use orchard::tree::MerkleHashOrchard;
use orchard::value::NoteValue;
use orchard::Address as OrchardAddress;
use serde::{Deserialize, Serialize};
use shardtree::store::memory::MemoryShardStore;
use shardtree::store::ShardStore;
use shardtree::ShardTree;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use zcash_client_backend::data_api::chain::ChainState;
use zcash_client_backend::data_api::{BlockMetadata, ORCHARD_SHARD_HEIGHT, SAPLING_SHARD_HEIGHT};
use zcash_client_backend::proto::service::TreeState;
use zcash_keys::keys::UnifiedFullViewingKey;
use zcash_primitives::block::BlockHash;
use zcash_primitives::merkle_tree::HashSer;
use zcash_primitives::transaction::Transaction;
use zcash_protocol::consensus::{BlockHeight, NetworkUpgrade, Parameters};
use zcash_protocol::{ShieldedPool, TxId};
use zip32::{DiversifierIndex, Scope};

// Per-block checkpoints only need the inclusive recent anchor window. Rewind
// rebuilds older retained history from the unchanged snapshot leaves/metadata.
pub(crate) const TREE_CHECKPOINTS: usize = offload::TIP_CHECKPOINT_BLOCKS as usize + 1;
pub(crate) use crate::scan::{CHECKPOINT_EVERY, HASH_KEEP};
/// One persisted, unmined and unexpired transaction eligible for exact-byte submission.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PendingSubmission {
    pub txid: String,
    pub hex: String,
}

/// JSON snapshot layout. Magic stays `zstk1`; v3 adds independent transparent/internal/ephemeral cursors;
/// v4 packs commitment-tree leaves as `"b1:<base64>"`.
/// v5 is the newest readable snapshot. It is written only while deferred outputs
/// are queued, so an older reader rejects the file instead of ignoring the queue
/// and keeping the advanced scan height. An empty queue stays on v4.
const SNAPSHOT_VERSION: u32 = 5;
const SNAPSHOT_VERSION_PLAIN: u32 = 4;
fn snapshot_version_legacy() -> u32 {
    1
}

pub(crate) type SaplingTree = ShardTree<
    MemoryShardStore<sapling::Node, BlockHeight>,
    { SAPLING_SHARD_HEIGHT * 2 },
    SAPLING_SHARD_HEIGHT,
>;
pub(crate) type OrchardTree = ShardTree<
    MemoryShardStore<MerkleHashOrchard, BlockHeight>,
    { ORCHARD_SHARD_HEIGHT * 2 },
    ORCHARD_SHARD_HEIGHT,
>;

pub(crate) fn empty_sapling_tree() -> SaplingTree {
    ShardTree::new(MemoryShardStore::empty(), TREE_CHECKPOINTS)
}

pub(crate) fn empty_orchard_tree() -> OrchardTree {
    ShardTree::new(MemoryShardStore::empty(), TREE_CHECKPOINTS)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedNote {
    pub pool: String,
    pub txid: String,
    pub output_index: u32,
    pub value_zat: u64,
    pub nf: String,
    pub is_change: bool,
    pub spent: bool,
    pub spent_in: Option<String>,
    pub spent_height: Option<u32>,
    pub mined_height: u32,
    /// 11-byte recipient diversifier as lowercase hex (22 chars), written by block scanning.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diversifier: Option<String>,
}

/// Full orchard/ironwood note needed to spend. Not shown in history.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredNote {
    pub id: u32,
    pub pool: String,
    pub txid: String,
    pub output_index: u16,
    pub position: u64,
    pub mined_height: u32,
    /// 0 = external, 1 = internal
    pub scope: u8,
    pub recipient: String,
    pub value_zat: u64,
    pub rho: String,
    pub rseed: String,
    pub version: u8,
    pub nf: String,
    pub is_change: bool,
    pub spent: bool,
    #[serde(default)]
    pub spent_in: Option<String>,
}

/// Ciphertext from a compact output whose trial decryption was postponed.
/// Commitments for these outputs are already in the note tree. A note from
/// this transaction stays unspendable until every row for its txid is gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeferredOutput {
    pub pool: String,
    pub height: u32,
    pub txid: String,
    pub index: u32,
    pub position: u64,
    pub commitment: String,
    pub ephemeral_key: String,
    pub ciphertext: String,
    /// Empty for Sapling. Orchard and Ironwood compact actions include it.
    pub nullifier: String,
    /// Compact-block time. 0 when a snapshot from before this field has none.
    #[serde(default)]
    pub block_time: u32,
}

/// An output reserved by an in-flight proposal (a PCZT waiting on a hardware
/// signer). Input selection skips it until it expires or its owner unlocks it.
/// Kept in memory only (see `from_snapshot`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StoredLock {
    /// Wire-order txid hex, as `StoredNote::txid`.
    pub txid: String,
    pub pool: String,
    pub index: u32,
    /// Lock owner, 32 bytes hex.
    pub owner: String,
    /// Last block height at which the lock holds.
    pub expiry: u32,
}

/// Commitment-tree leaf hash. Empty leaves stay empty; a present hash is 32 raw
/// bytes, so restoring a packed snapshot does not allocate a hex string per leaf.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct LeafHash {
    present: bool,
    bytes: [u8; 32],
}

impl core::fmt::Debug for LeafHash {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self.as_bytes() {
            Some(bytes) => write!(f, "LeafHash({})", to_hex(&bytes)),
            None => f.write_str("LeafHash(empty)"),
        }
    }
}

impl LeafHash {
    pub(crate) fn empty() -> Self {
        Self {
            present: false,
            bytes: [0; 32],
        }
    }

    pub(crate) fn from_bytes(bytes: [u8; 32]) -> Self {
        Self {
            present: true,
            bytes,
        }
    }

    pub(crate) fn is_empty(self) -> bool {
        !self.present
    }

    pub(crate) fn as_bytes(self) -> Option<[u8; 32]> {
        self.present.then_some(self.bytes)
    }

    pub(crate) fn to_hex(self) -> String {
        self.as_bytes()
            .map(|bytes| to_hex(&bytes))
            .unwrap_or_default()
    }

    pub(crate) fn parse(hex: &str) -> std::result::Result<Self, String> {
        if hex.is_empty() {
            return Ok(Self::empty());
        }
        let bytes = from_hex(hex).map_err(|e| e.to_string())?;
        let bytes: [u8; 32] = bytes
            .try_into()
            .map_err(|_| "commitment leaf hash must be 32 bytes".to_string())?;
        Ok(Self::from_bytes(bytes))
    }

    #[cfg(test)]
    fn must(hex: &str) -> Self {
        Self::parse(hex).expect("commitment leaf hash")
    }
}

fn ser_leaf_hash<S: serde::Serializer>(
    hash: &LeafHash,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.serialize_str(&hash.to_hex())
}

fn de_leaf_hash<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<LeafHash, D::Error> {
    LeafHash::parse(&String::deserialize(deserializer)?).map_err(serde::de::Error::custom)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TreeLeaf {
    #[serde(serialize_with = "ser_leaf_hash", deserialize_with = "de_leaf_hash")]
    pub hash: LeafHash,
    /// 0 ephemeral, 1 marked, 2 checkpoint, 3 checkpoint+marked
    pub kind: u8,
    #[serde(default)]
    pub height: u32,
    /// Note-commitment tree position. 0 on pre-selective-scan snapshots (infer dense).
    #[serde(default)]
    pub position: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BirthdayTrees {
    height: u32,
    hash: String,
    sapling: String,
    orchard: String,
    ironwood: String,
}

/// Index `i` is shard `i`. Roots are fetched from the birthday shard, so
/// earlier indexes hold placeholders with an empty `root_hash`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSubtreeRoot {
    completing_height: u64,
    root_hash: String,
}

impl StoredSubtreeRoot {
    fn placeholder() -> Self {
        Self {
            completing_height: 0,
            root_hash: String::new(),
        }
    }

    fn is_placeholder(&self) -> bool {
        self.root_hash.is_empty()
    }
}

/// Shards `from..roots.len()` have server roots.
fn root_range(roots: &[StoredSubtreeRoot]) -> (u64, u64) {
    let from = roots
        .iter()
        .position(|r| !r.is_placeholder())
        .unwrap_or(roots.len());
    (from as u64, roots.len() as u64)
}

/// Coinbase maturity can only be waived by independently observed transaction structure.
/// Old boolean false snapshots and address-UTXO replies did not carry that evidence.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CoinbaseStatus {
    #[default]
    Unknown,
    Coinbase,
    NonCoinbase,
}

impl CoinbaseStatus {
    pub(crate) fn from_transaction(coinbase: bool) -> Self {
        if coinbase {
            Self::Coinbase
        } else {
            Self::NonCoinbase
        }
    }

    pub(crate) fn from_unverified(coinbase: bool) -> Self {
        if coinbase {
            Self::Coinbase
        } else {
            Self::Unknown
        }
    }

    fn from_snapshot<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Saved {
            Current(CoinbaseStatus),
            Legacy(bool),
        }
        Ok(match Saved::deserialize(deserializer)? {
            Saved::Current(status) => status,
            Saved::Legacy(value) => Self::from_unverified(value),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredUtxo {
    #[serde(default, deserialize_with = "CoinbaseStatus::from_snapshot")]
    pub coinbase: CoinbaseStatus,
    pub txid: String,
    pub index: u32,
    pub script: String,
    pub value_zat: u64,
    pub height: u32,
    pub address: String,
    pub spent: bool,
    #[serde(default)]
    pub spent_in: Option<String>,
    /// Only the block scan writes this. `spent_in` can also be our own unmined payment, or
    /// what a server claims.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scanned_spend: Option<ScannedSpend>,
}

/// The transaction (wire-order hex) in a scanned block that spends a coin.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ScannedSpend {
    pub txid: String,
    pub height: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransparentReceipt {
    pub value_zat: u64,
    #[serde(default)]
    pub builder: bool,
    #[serde(default)]
    pub observed_height: Option<u32>,
    #[serde(default)]
    pub spent_in: Option<TransparentReceiptSpend>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TransparentReceiptSpend {
    pub txid: String,
    pub height: Option<u32>,
    #[serde(default)]
    pub accounted: bool,
}

fn legacy_receipt_accounting() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct ShieldedInputOrigins(pub(crate) Option<BTreeSet<String>>);

impl Default for ShieldedInputOrigins {
    fn default() -> Self {
        Self(Some(BTreeSet::new()))
    }
}

fn unknown_shielded_input_origins() -> ShieldedInputOrigins {
    ShieldedInputOrigins(None)
}

fn read_transparent_receipts<'de, D>(
    deserializer: D,
) -> std::result::Result<BTreeMap<u32, TransparentReceipt>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Saved {
        Receipt(TransparentReceipt),
        Legacy(u64),
    }
    Ok(BTreeMap::<u32, Saved>::deserialize(deserializer)?
        .into_iter()
        .map(|(index, saved)| {
            let receipt = match saved {
                Saved::Receipt(receipt) => receipt,
                Saved::Legacy(value_zat) => TransparentReceipt {
                    value_zat,
                    ..Default::default()
                },
            };
            (index, receipt)
        })
        .collect())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxAgg {
    pub mined_height: Option<u32>,
    /// Block height established by shielded compact block scanning; cleared on rewind/rescan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scanned_mined_height: Option<u32>,
    /// Block height established by compact transparent scanning; cleared on rewind/rescan/coin list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transparent_scanned_height: Option<u32>,
    pub received_zat: u64,
    pub spent_zat: u64,
    pub received_notes: u32,
    pub spent_notes: u32,
    /// A complete WalletWrite or full-transaction receipt producer filled the
    /// generic receipt totals. Passive spends are not receipt accounting.
    #[serde(default)]
    pub(crate) receipt_totals_recorded: bool,
    /// Exact transparent receipts already credited by an independent source.
    /// This is accounting ownership, not inclusion, deletion or funding authority.
    #[serde(default, deserialize_with = "read_transparent_receipts")]
    pub(crate) accounted_transparent_receipts: BTreeMap<u32, TransparentReceipt>,
    // Fresh aggregates default to current accounting; absent serialized markers
    // identify old aggregates whose generic transparent share is ambiguous.
    #[serde(default = "legacy_receipt_accounting")]
    pub(crate) receipt_accounting_legacy: bool,
    /// Exact independent transparent debit credits owned by this spender.
    #[serde(default)]
    pub(crate) accounted_transparent_spends: BTreeMap<String, BTreeMap<u32, u64>>,
    /// Exact owned shielded receiving transactions consumed by our saved intent.
    /// This survives origin-note truncation and grants no funding authority.
    #[serde(default = "unknown_shielded_input_origins")]
    pub(crate) shielded_input_origins: ShieldedInputOrigins,
    #[cfg(feature = "transparent-pir")]
    #[serde(default)]
    pub(crate) pir_received_zat: Option<u64>,
    #[cfg(feature = "transparent-pir")]
    #[serde(default)]
    pub(crate) pir_received_notes: u32,
    // The share of generic history totals contributed by PIR-owned spend marks.
    // Public observation transfers this accounting without removing its value.
    #[cfg(feature = "transparent-pir")]
    #[serde(default)]
    pub(crate) pir_spent_zat: u64,
    #[cfg(feature = "transparent-pir")]
    #[serde(default)]
    pub(crate) pir_spent_notes: u32,
    pub has_change: bool,
    #[serde(default)]
    pub is_shielding: bool,
    #[serde(default)]
    pub fee_zat: Option<u64>,
    /// Fee derived from complete bytes or the wallet builder that saved those signed bytes; PIR assertions never set this.
    #[serde(default)]
    pub fee_from_full_transaction: bool,
    /// Pure-Ironwood value-balance fee, independent of generic builder/PIR fee metadata.
    /// Other-pool contributions cannot authorize Ironwood-only padding retirement.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ironwood_fee_from_full_transaction: Option<u64>,
    #[serde(default)]
    pub expiry_height: Option<u32>,
    #[serde(default)]
    pub memos: Vec<String>,
    /// Full transaction processed: decrypted outputs (including blanks), or a
    /// mined spend without incoming outputs or recoverable outgoing ciphertext.
    #[serde(default)]
    pub enhancement_complete: bool,
    /// Whether full-transaction decryption recovered any shielded output.
    /// None preserves the uncertainty in snapshots written before this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memo_recovered: Option<bool>,
    /// Raw public transaction metadata is kept separately so older snapshots
    /// with completed memo enhancement can be upgraded without a rescan.
    #[serde(default)]
    pub history_metadata_complete: bool,
    #[serde(default)]
    pub outgoing_shielded_zat: u64,
    #[serde(default)]
    pub transparent_inputs: Vec<HistoryOutpoint>,
    #[serde(default)]
    pub transparent_outputs: Vec<HistoryOutput>,
    #[serde(default)]
    pub block_time: Option<u32>,
    #[serde(default)]
    pub transparent_received: u64,
    #[serde(default)]
    pub transparent_spent: u64,
    #[serde(default)]
    pub sapling_received: u64,
    #[serde(default)]
    pub sapling_spent: u64,
    #[serde(default)]
    pub orchard_received: u64,
    #[serde(default)]
    pub orchard_spent: u64,
    #[serde(default)]
    pub ironwood_received: u64,
    #[serde(default)]
    pub ironwood_spent: u64,
}

impl TxAgg {
    pub(super) fn expired_unmined(&self, scanned_height: u32) -> bool {
        self.mined_height.is_none()
            && self
                .expiry_height
                .is_some_and(|expiry| expiry > 0 && expiry <= scanned_height)
    }

    pub(crate) fn has_shielded_activity(&self) -> bool {
        self.is_shielding
            || self.outgoing_shielded_zat > 0
            || !self.memos.is_empty()
            || self.memo_recovered == Some(true)
            || self.sapling_received > 0
            || self.sapling_spent > 0
            || self.orchard_received > 0
            || self.orchard_spent > 0
            || self.ironwood_received > 0
            || self.ironwood_spent > 0
            || (self.transparent_received == 0
                && self.transparent_spent == 0
                && (self.received_notes > 0 || self.spent_notes > 0))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryOutpoint {
    pub txid: String,
    pub index: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryOutput {
    pub index: u32,
    pub value_zat: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PriorMeta {
    pub(crate) height: u32,
    pub(crate) hash: String,
    pub(crate) sapling_tree_size: u32,
    pub(crate) orchard_tree_size: u32,
    pub(crate) ironwood_tree_size: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TreeSizeMark {
    height: u32,
    sapling: u64,
    orchard: u64,
    ironwood: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    magic: String,
    network: String,
    account_index: u32,
    ufvk: String,
    /// Near the front: a header peek of a large snapshot must see it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hardware: Option<HardwareAccount>,
    unified_address: String,
    transparent_address: Option<String>,
    birthday: u32,
    scanned_height: u32,
    /// Note-derived totals at the front of the JSON so a 512KB header peek can
    /// paint ZEC without waiting for Sinsemilla. Ignored on hydrate (notes win).
    #[serde(default)]
    orchard_available: u64,
    #[serde(default)]
    orchard_pending: u64,
    #[serde(default)]
    total_available: u64,
    #[serde(default)]
    total_pending: u64,
    /// Display fields for a header peek. Hydration ignores them and rebuilds
    /// `verification_pending` from the deferred queue, and the pool totals from notes.
    #[serde(default)]
    verification_pending: bool,
    #[serde(default)]
    sapling_available: u64,
    #[serde(default)]
    ironwood_available: u64,
    #[serde(default)]
    transparent_available: u64,
    next_diversifier: u32,
    #[serde(default)]
    next_transparent_diversifier: u32,
    #[serde(default)]
    next_internal_taddr_index: u32,
    #[serde(default)]
    next_ephemeral_index: u32,
    prior: Option<PriorMeta>,
    notes: Vec<TrackedNote>,
    txs: BTreeMap<String, TxAgg>,
    #[serde(default)]
    spend_notes: Vec<StoredNote>,
    #[serde(default)]
    private_enhance: Vec<super::private_enhance::CompactEnhanceAction>,
    #[serde(
        default,
        serialize_with = "serialize_leaves",
        deserialize_with = "deserialize_leaves"
    )]
    sapling_leaves: Vec<TreeLeaf>,
    #[serde(
        default,
        serialize_with = "serialize_leaves",
        deserialize_with = "deserialize_leaves"
    )]
    orchard_leaves: Vec<TreeLeaf>,
    #[serde(
        default,
        serialize_with = "serialize_leaves",
        deserialize_with = "deserialize_leaves"
    )]
    ironwood_leaves: Vec<TreeLeaf>,
    #[serde(default)]
    utxos: Vec<StoredUtxo>,
    #[serde(default)]
    transparent_scan: Option<ScanCoverage>,
    #[serde(default)]
    transparent_scan_required: bool,
    #[cfg(feature = "transparent-pir")]
    #[serde(default)]
    transparent_pir: crate::transparent_pir::ProjectionState,
    #[serde(default)]
    memo_scan: Option<ScanCoverage>,
    /// Absent until a PQ receiver is watched, and in every older snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pq_ledger: Option<crate::pq_ledger::PqLedger>,
    #[serde(default)]
    block_hashes: BTreeMap<u32, String>,
    #[serde(default)]
    view_only: bool,
    #[serde(default)]
    recent_recipients: Vec<String>,
    #[serde(default)]
    birthday_trees: Option<BirthdayTrees>,
    #[serde(default)]
    sapling_roots: Vec<StoredSubtreeRoot>,
    #[serde(default)]
    orchard_roots: Vec<StoredSubtreeRoot>,
    #[serde(default)]
    ironwood_roots: Vec<StoredSubtreeRoot>,
    #[serde(default)]
    sapling_base: u64,
    #[serde(default)]
    orchard_base: u64,
    #[serde(default)]
    ironwood_base: u64,
    #[serde(default)]
    sapling_next: u64,
    #[serde(default)]
    orchard_next: u64,
    #[serde(default)]
    ironwood_next: u64,
    #[serde(default)]
    trees_ready: bool,
    #[serde(default = "snapshot_version_legacy")]
    version: u32,
    #[serde(default)]
    tree_sizes: Vec<TreeSizeMark>,
    /// Raw bytes of our unmined, unexpired sends (txid hex → tx hex), so a
    /// broadcast whose outcome was unknown can be resubmitted after a reload.
    #[serde(default)]
    pending_txs: BTreeMap<String, String>,
    /// Large compact outputs waiting for trial decryption. Absent on older snapshots.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    deferred_outputs: Vec<DeferredOutput>,
    /// Hashed trees, saved once finalize has built them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    live_trees: Option<StoredLiveTrees>,
}

/// Serialize directly from the scan worker's wallet. The owned `Snapshot` above
/// is only the hydration format; constructing it to save used to clone every
/// retained leaf, note, and transaction before allocating the JSON bytes.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotRef<'a> {
    magic: &'a str,
    network: &'a str,
    account_index: u32,
    ufvk: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    hardware: &'a Option<HardwareAccount>,
    unified_address: &'a str,
    transparent_address: &'a Option<String>,
    birthday: u32,
    scanned_height: u32,
    orchard_available: u64,
    orchard_pending: u64,
    total_available: u64,
    total_pending: u64,
    verification_pending: bool,
    sapling_available: u64,
    ironwood_available: u64,
    transparent_available: u64,
    next_diversifier: u32,
    next_transparent_diversifier: u32,
    next_internal_taddr_index: u32,
    next_ephemeral_index: u32,
    prior: &'a Option<PriorMeta>,
    notes: &'a [TrackedNote],
    txs: &'a BTreeMap<String, TxAgg>,
    spend_notes: &'a [StoredNote],
    private_enhance: &'a [super::private_enhance::CompactEnhanceAction],
    sapling_leaves: SnapshotLeaves<'a>,
    orchard_leaves: SnapshotLeaves<'a>,
    ironwood_leaves: SnapshotLeaves<'a>,
    utxos: &'a [StoredUtxo],
    transparent_scan: &'a Option<ScanCoverage>,
    transparent_scan_required: bool,
    #[cfg(feature = "transparent-pir")]
    transparent_pir: &'a crate::transparent_pir::ProjectionState,
    memo_scan: &'a Option<ScanCoverage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pq_ledger: &'a Option<crate::pq_ledger::PqLedger>,
    block_hashes: &'a BTreeMap<u32, String>,
    view_only: bool,
    recent_recipients: &'a [String],
    birthday_trees: &'a Option<BirthdayTrees>,
    sapling_roots: &'a [StoredSubtreeRoot],
    orchard_roots: &'a [StoredSubtreeRoot],
    ironwood_roots: &'a [StoredSubtreeRoot],
    sapling_base: u64,
    orchard_base: u64,
    ironwood_base: u64,
    sapling_next: u64,
    orchard_next: u64,
    ironwood_next: u64,
    trees_ready: bool,
    version: u32,
    tree_sizes: &'a [TreeSizeMark],
    pending_txs: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "deque_is_empty")]
    deferred_outputs: &'a VecDeque<DeferredOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    live_trees: Option<StoredLiveTrees>,
}

fn deque_is_empty(items: &&VecDeque<DeferredOutput>) -> bool {
    items.is_empty()
}

struct SnapshotLeaves<'a> {
    retained: &'a [TreeLeaf],
    /// Only the bounded open shard needs a temporary representation.
    buffered: Vec<KeptLeaf>,
}

const COMPACT_LEAVES_PREFIX: &str = "b1:";
const BINARY_SNAPSHOT_PREFIX: &[u8; 8] = b"ZSTKCBR1";
const MAX_SNAPSHOT_PREVIEW: usize = 16 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BinarySnapshotIdentity<'a> {
    magic: &'a str,
    network: &'a str,
    ufvk: &'a str,
    unified_address: &'a str,
    birthday: u32,
    scanned_height: u32,
}
const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(input: &[u8], out: &mut String) {
    let mut chunks = input.chunks_exact(3);
    for c in chunks.by_ref() {
        let n = ((c[0] as u32) << 16) | ((c[1] as u32) << 8) | (c[2] as u32);
        out.push(B64_TABLE[((n >> 18) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 6) & 63) as usize] as char);
        out.push(B64_TABLE[(n & 63) as usize] as char);
    }
    let rem = chunks.remainder();
    if rem.len() == 1 {
        let n = (rem[0] as u32) << 16;
        out.push(B64_TABLE[((n >> 18) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 63) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem.len() == 2 {
        let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
        out.push(B64_TABLE[((n >> 18) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 63) as usize] as char);
        out.push(B64_TABLE[((n >> 6) & 63) as usize] as char);
        out.push('=');
    }
}

fn b64_decode(input: &str) -> std::result::Result<Vec<u8>, String> {
    let bytes = input.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err("compact leaves base64 length".into());
    }
    fn val(b: u8) -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as u32),
            b'a'..=b'z' => Some((b - b'a' + 26) as u32),
            b'0'..=b'9' => Some((b - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (idx, c) in bytes.chunks_exact(4).enumerate() {
        let is_last = (idx + 1) * 4 == bytes.len();
        let a = val(c[0]).ok_or_else(|| "compact leaves base64 char".to_string())?;
        let b = val(c[1]).ok_or_else(|| "compact leaves base64 char".to_string())?;
        if c[2] == b'=' && c[3] == b'=' && is_last {
            out.push(((a << 2) | (b >> 4)) as u8);
        } else if c[3] == b'=' && is_last {
            let cv = val(c[2]).ok_or_else(|| "compact leaves base64 char".to_string())?;
            out.push(((a << 2) | (b >> 4)) as u8);
            out.push((((b & 0x0f) << 4) | (cv >> 2)) as u8);
        } else {
            let cv = val(c[2]).ok_or_else(|| "compact leaves base64 char".to_string())?;
            let d = val(c[3]).ok_or_else(|| "compact leaves base64 char".to_string())?;
            out.push(((a << 2) | (b >> 4)) as u8);
            out.push((((b & 0x0f) << 4) | (cv >> 2)) as u8);
            out.push((((cv & 0x03) << 6) | d) as u8);
        }
    }
    Ok(out)
}

fn push_packed_leaf(
    out: &mut Vec<u8>,
    hash_bytes: Option<&[u8; 32]>,
    kind: u8,
    height: u32,
    position: u64,
) {
    let flags = (kind & 0x7f) | if hash_bytes.is_some() { 0x80 } else { 0 };
    out.push(flags);
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&position.to_le_bytes());
    if let Some(h) = hash_bytes {
        out.extend_from_slice(h);
    }
}

fn decode_packed_leaves(encoded: &str) -> std::result::Result<Vec<TreeLeaf>, String> {
    let b64 = encoded
        .strip_prefix(COMPACT_LEAVES_PREFIX)
        .ok_or_else(|| "unknown compact leaves prefix".to_string())?;
    decode_leaf_bytes(&b64_decode(b64)?)
}

fn decode_leaf_bytes(bytes: &[u8]) -> std::result::Result<Vec<TreeLeaf>, String> {
    let mut leaves = Vec::with_capacity(bytes.len() / 45);
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        if bytes.len() - cursor < 13 {
            return Err("truncated compact leaf header".into());
        }
        let flags = bytes[cursor];
        let kind = flags & 0x7f;
        if kind > 3 {
            return Err("unknown commitment leaf kind".into());
        }
        let has_hash = (flags & 0x80) != 0;
        let height = u32::from_le_bytes(bytes[cursor + 1..cursor + 5].try_into().unwrap());
        let position = u64::from_le_bytes(bytes[cursor + 5..cursor + 13].try_into().unwrap());
        cursor += 13;
        let hash = if has_hash {
            if bytes.len() - cursor < 32 {
                return Err("truncated compact leaf hash".into());
            }
            let h = LeafHash::from_bytes(bytes[cursor..cursor + 32].try_into().unwrap());
            cursor += 32;
            h
        } else {
            LeafHash::empty()
        };
        leaves.push(TreeLeaf {
            hash,
            kind,
            height,
            position,
        });
    }
    Ok(leaves)
}

fn serialize_leaves<S: serde::Serializer>(
    leaves: &[TreeLeaf],
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    SnapshotLeaves {
        retained: leaves,
        buffered: Vec::new(),
    }
    .serialize(serializer)
}

fn deserialize_leaves<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Vec<TreeLeaf>, D::Error> {
    struct Leaves;
    impl<'de> serde::de::Visitor<'de> for Leaves {
        type Value = Vec<TreeLeaf>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("packed leaves or an array of legacy leaves")
        }

        fn visit_str<E: serde::de::Error>(
            self,
            value: &str,
        ) -> std::result::Result<Self::Value, E> {
            decode_packed_leaves(value).map_err(E::custom)
        }

        fn visit_bytes<E: serde::de::Error>(
            self,
            value: &[u8],
        ) -> std::result::Result<Self::Value, E> {
            decode_leaf_bytes(value).map_err(E::custom)
        }

        fn visit_seq<A: serde::de::SeqAccess<'de>>(
            self,
            seq: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            Vec::deserialize(serde::de::value::SeqAccessDeserializer::new(seq))
        }
    }
    deserializer.deserialize_any(Leaves)
}

impl Serialize for SnapshotLeaves<'_> {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        let total = self.retained.len() + self.buffered.len();
        let mut raw = Vec::with_capacity(total * 45);
        for leaf in self.retained {
            push_packed_leaf(
                &mut raw,
                leaf.hash.as_bytes().as_ref(),
                leaf.kind,
                leaf.height,
                leaf.position,
            );
        }
        for leaf in &self.buffered {
            push_packed_leaf(
                &mut raw,
                Some(&leaf.hash),
                leaf.kind,
                leaf.height,
                leaf.position,
            );
        }
        if !serializer.is_human_readable() {
            return serializer.serialize_bytes(&raw);
        }
        let mut encoded =
            String::with_capacity(COMPACT_LEAVES_PREFIX.len() + raw.len().div_ceil(3) * 4);
        encoded.push_str(COMPACT_LEAVES_PREFIX);
        b64_encode(&raw, &mut encoded);
        serializer.serialize_str(&encoded)
    }
}

/// Appends normally have strictly increasing hashed positions. Remember the
/// validated prefix so an empty/new blob never walks the retained history.
#[derive(Default)]
struct LeafValidation {
    len: usize,
    last_position: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct TreeFinalizeTick {
    pub done: bool,
    pub hashed: u64,
    pub total: u64,
    pub message: String,
}

const SAPLING_LIVE: u8 = 1;
const ORCHARD_LIVE: u8 = 2;
const IRONWOOD_LIVE: u8 = 4;

/// A hardware signer's account (Keystone, Ledger). The wallet holds only the
/// UFVK; the device holds the keys. The seed fingerprint and account index go
/// into each PCZT's ZIP-32 derivations, which the device checks before signing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareAccount {
    /// "keystone" or "ledger".
    pub device: String,
    /// 64 hex digits. Keystone exports its ZIP-32 seed fingerprint; Ledger does
    /// not, so a Ledger account uses `ledger::account_fingerprint` of its
    /// viewing key instead.
    pub seed_fingerprint: String,
    pub account_index: u32,
}

#[derive(Default)]
struct NoteScanIndex {
    nullifiers: HashMap<[u8; 32], usize>,
    outputs: HashMap<String, HashMap<String, HashSet<u32>>>,
}

impl NoteScanIndex {
    fn insert(&mut self, index: usize, note: &TrackedNote) {
        if let Some(nf) = scan_key(&note.nf) {
            self.nullifiers.insert(nf, index);
        }
        self.outputs
            .entry(note.txid.clone())
            .or_default()
            .entry(note.pool.clone())
            .or_default()
            .insert(note.output_index);
    }
}

fn scan_key(hex: &str) -> Option<[u8; 32]> {
    from_hex(hex).ok()?.try_into().ok()
}

pub struct WebWallet {
    pub(crate) network: Network,
    pub(crate) account_index: u32,
    ufvk: String,
    unified_address: String,
    transparent_address: Option<String>,
    birthday: u32,
    scanned_height: u32,
    pub(crate) next_diversifier: u32,
    pub(crate) next_transparent_diversifier: u32,
    pub(crate) next_internal_taddr_index: u32,
    pub(crate) next_ephemeral_index: u32,
    pub(crate) prior: Option<PriorMeta>,
    notes: Vec<TrackedNote>,
    txs: BTreeMap<String, TxAgg>,
    // Older or imported snapshots can contain keys outside canonical wire hex.
    legacy_history_keys: bool,
    note_scan_index: Option<NoteScanIndex>,
    tx_scan_index: Option<HashSet<[u8; 32]>>,
    pub(crate) spend_notes: Vec<StoredNote>,
    pub(crate) private_enhance: Vec<super::private_enhance::CompactEnhanceAction>,
    pub(crate) sapling_leaves: Vec<TreeLeaf>,
    pub(crate) orchard_leaves: Vec<TreeLeaf>,
    pub(crate) ironwood_leaves: Vec<TreeLeaf>,
    pub(crate) sapling_tree: SaplingTree,
    pub(crate) orchard_tree: OrchardTree,
    pub(crate) ironwood_tree: OrchardTree,
    pub(crate) next_note_id: u32,
    pub(crate) pending_txs: BTreeMap<TxId, Vec<u8>>,
    pub(crate) utxos: Vec<StoredUtxo>,
    pub(crate) transparent_scan: Option<ScanCoverage>,
    pub(crate) transparent_scan_required: bool,
    #[cfg(feature = "transparent-pir")]
    pub(crate) transparent_pir: crate::transparent_pir::ProjectionState,
    pub(crate) memo_scan: Option<ScanCoverage>,
    pub(crate) pq_ledger: Option<crate::pq_ledger::PqLedger>,
    pub(crate) block_hashes: BTreeMap<u32, String>,
    view_only: bool,
    pub(crate) hardware: Option<HardwareAccount>,
    pub(crate) output_locks: Vec<StoredLock>,
    recent_recipients: Vec<String>,
    birthday_trees: Option<BirthdayTrees>,
    sapling_roots: Vec<StoredSubtreeRoot>,
    orchard_roots: Vec<StoredSubtreeRoot>,
    ironwood_roots: Vec<StoredSubtreeRoot>,
    sapling_base: u64,
    orchard_base: u64,
    ironwood_base: u64,
    sapling_next: u64,
    orchard_next: u64,
    ironwood_next: u64,
    trees_ready: bool,
    tree_sizes: Vec<TreeSizeMark>,
    /// All pools needed for wallet witnesses match scanned commitments. Cold /
    /// rescan starts false; unused pools may remain deferred after finalize.
    pub(crate) sinsemilla_live: bool,
    /// Ephemeral mask of pools actually built by a successful finalize/rebuild.
    /// Note-free pools retain commitments and cursors without hashing catch-up.
    live_pools: u8,
    /// Transient: pools a transaction being built needs besides used ones.
    spend_pools: u8,
    offload: Option<Offload>,
    leaf_validation: [LeafValidation; 3],
    /// A failed mutating scan/tree operation must never replace the last good
    /// persisted snapshot. Reload, rewind, or reset is required to recover.
    scan_error: Option<String>,
    /// Last step-back after a block did not extend our tip: (kept height,
    /// step). A repeat mismatch just above the kept height doubles the step.
    /// In memory only; a reload restarts the search with the first step.
    pub(crate) reorg_probe: Option<(u32, u32)>,
    pub(crate) transparent_scripts: Option<((u32, u32, u32), Vec<(Vec<u8>, String)>)>,
    pub(crate) cached_scan_keys: Option<std::sync::Arc<super::scan::ScanKeys>>,
    /// When set, a compact transaction with more than
    /// [`super::scan::deferred_scan::DEFERRED_OUTPUT_LIMIT`] outputs in one
    /// shielded pool keeps its ciphertext for a later decrypt. Not persisted.
    pub(crate) defer_large_outputs: bool,
    /// Another compact-block page follows this one. The last nullifier-bearing
    /// block stays on the immediate path, because the next page's first
    /// Orchard or Ironwood action would decrypt it at once. Not persisted.
    pub(crate) scan_continues: bool,
    pub(crate) deferred: VecDeque<DeferredOutput>,
    /// A deferred note was recorded and history totals still come from the
    /// previous note set. Not persisted; a resumed session in this process
    /// refreshes them even when the next drain only rejects outputs.
    pub(crate) history_totals_stale: bool,
}

impl WebWallet {
    pub fn from_account(acct: AccountKeys, birthday: u32) -> Result<Self> {
        if birthday == 0 {
            return Err(EngineError::Message("birthday must be >= 1".into()));
        }
        let network = acct.network;
        let ufvk = UnifiedFullViewingKey::decode(&network, &acct.ufvk)
            .map_err(|e| EngineError::Message(format!("ufvk: {e}")))?;
        let shielded_req = crate::keys::shielded_ua_request_for_ufvk(&ufvk)?;
        let (_ua, found) = ufvk
            .default_address(shielded_req)
            .map_err(|e| EngineError::Message(format!("default address: {e:?}")))?;
        let mut next = found;
        let _ = next.increment();
        let next_div = diversifier_u32(next);
        Ok(Self {
            network,
            account_index: acct.account_index,
            ufvk: acct.ufvk,
            unified_address: acct.unified_address,
            transparent_address: acct.transparent_address,
            birthday,
            scanned_height: birthday.saturating_sub(1),
            next_diversifier: next_div,
            next_transparent_diversifier: next_div,
            next_internal_taddr_index: 0,
            next_ephemeral_index: 0,
            prior: None,
            notes: Vec::new(),
            txs: BTreeMap::new(),
            legacy_history_keys: false,
            note_scan_index: None,
            tx_scan_index: None,
            spend_notes: Vec::new(),
            private_enhance: Vec::new(),
            sapling_leaves: Vec::new(),
            orchard_leaves: Vec::new(),
            ironwood_leaves: Vec::new(),
            sapling_tree: empty_sapling_tree(),
            orchard_tree: empty_orchard_tree(),
            ironwood_tree: empty_orchard_tree(),
            next_note_id: 1,
            pending_txs: BTreeMap::new(),
            utxos: Vec::new(),
            transparent_scan: None,
            transparent_scan_required: false,
            #[cfg(feature = "transparent-pir")]
            transparent_pir: Default::default(),
            memo_scan: None,
            pq_ledger: None,
            block_hashes: BTreeMap::new(),
            view_only: false,
            hardware: None,
            output_locks: Vec::new(),
            recent_recipients: Vec::new(),
            birthday_trees: None,
            sapling_roots: Vec::new(),
            orchard_roots: Vec::new(),
            ironwood_roots: Vec::new(),
            sapling_base: 0,
            orchard_base: 0,
            ironwood_base: 0,
            sapling_next: 0,
            orchard_next: 0,
            ironwood_next: 0,
            trees_ready: birthday <= 1,
            tree_sizes: Vec::new(),
            sinsemilla_live: false,
            live_pools: 0,
            spend_pools: 0,
            offload: None,
            leaf_validation: Default::default(),
            scan_error: None,
            reorg_probe: None,
            cached_scan_keys: None,
            transparent_scripts: None,
            defer_large_outputs: false,
            scan_continues: false,
            deferred: VecDeque::new(),
            history_totals_stale: false,
        })
    }

    /// Watch-only wallet from a UFVK. Scan and history work; prove fails until a matching mnemonic is used.
    pub fn from_ufvk(
        network: Network,
        ufvk: &str,
        birthday: u32,
        account_index: u32,
    ) -> Result<Self> {
        let acct = crate::keys::account_from_ufvk(ufvk, network, account_index)?;
        let mut w = Self::from_account(acct, birthday)?;
        w.view_only = true;
        Ok(w)
    }

    pub fn view_only(&self) -> bool {
        self.view_only
    }

    /// Wallet for a hardware signer's account: its UFVK plus the derivation
    /// the device signs with. Spends go through PCZTs (see `hardware.rs`).
    pub fn from_hardware(
        network: Network,
        ufvk: &str,
        birthday: u32,
        hardware: HardwareAccount,
    ) -> Result<Self> {
        let fp = super::from_hex(&hardware.seed_fingerprint)
            .map_err(|e| EngineError::Message(format!("seed fingerprint: {e}")))?;
        if fp.len() != 32 {
            return Err(EngineError::Message(
                "seed fingerprint must be 32 bytes (64 hex digits)".into(),
            ));
        }
        let device = hardware.device.trim().to_ascii_lowercase();
        match device.as_str() {
            "keystone" => {}
            #[cfg(feature = "hardware")]
            "ledger" => {
                let expected =
                    crate::ledger::account_fingerprint(ufvk.trim(), hardware.account_index);
                if fp != expected {
                    return Err(EngineError::Message(
                        "Ledger seed fingerprint does not match this viewing key (use the one the export returned)".into(),
                    ));
                }
            }
            other => {
                return Err(EngineError::Message(format!(
                    "unknown hardware wallet \"{other}\" (keystone, ledger)"
                )))
            }
        }
        let mut w = Self::from_ufvk(network, ufvk, birthday, hardware.account_index)?;
        w.hardware = Some(HardwareAccount {
            device,
            seed_fingerprint: hardware.seed_fingerprint.to_ascii_lowercase(),
            account_index: hardware.account_index,
        });
        Ok(w)
    }

    pub fn hardware(&self) -> Option<&HardwareAccount> {
        self.hardware.as_ref()
    }

    /// True when birthday frontiers are installed (or birthday is genesis).
    pub fn trees_ready(&self) -> bool {
        self.trees_ready
    }

    /// Trees needed for wallet witnesses match scanned leaves. Follow-on blocks
    /// hash those pools live; unused pools keep deferring until their first note.
    pub fn sinsemilla_live(&self) -> bool {
        self.sinsemilla_live
    }

    /// Positions the next compact outputs are appended at.
    pub(crate) fn append_cursors(&self) -> (u64, u64, u64) {
        (self.sapling_next, self.orchard_next, self.ironwood_next)
    }

    #[cfg(test)]
    pub(crate) fn set_append_cursors(&mut self, sapling: u64, orchard: u64, ironwood: u64) {
        self.sapling_next = sapling;
        self.orchard_next = orchard;
        self.ironwood_next = ironwood;
    }

    #[cfg(test)]
    pub(crate) fn set_trees_ready(&mut self, ready: bool) {
        self.trees_ready = ready;
    }

    /// Compact-block tree sizes at the current scan frontier (birthday GetTreeState or last apply).
    pub(crate) fn frontier_tree_sizes(&self) -> (u32, u32, u32) {
        if let Some(p) = &self.prior {
            return (
                p.sapling_tree_size,
                p.orchard_tree_size,
                p.ironwood_tree_size,
            );
        }
        (
            u32::try_from(self.sapling_next).unwrap_or(u32::MAX),
            u32::try_from(self.orchard_next).unwrap_or(u32::MAX),
            u32::try_from(self.ironwood_next).unwrap_or(u32::MAX),
        )
    }

    /// Complete shards already stored for `sapling` / `orchard` / `ironwood`.
    pub fn subtree_root_count(&self, protocol: &str) -> u32 {
        match protocol {
            "sapling" => self.sapling_roots.len() as u32,
            "orchard" => self.orchard_roots.len() as u32,
            "ironwood" => self.ironwood_roots.len() as u32,
            _ => 0,
        }
    }

    /// First shard whose root this wallet still needs: the stored count, or
    /// the birthday shard once the birthday frontier is installed. Shards
    /// before the birthday never need hashing, and the light server spends
    /// about a second per root, so requesting from shard 0 cannot finish.
    pub fn subtree_roots_start(&self, protocol: &str) -> u32 {
        let (have, base) = match protocol {
            "sapling" => (self.sapling_roots.len() as u64, self.sapling_base),
            "orchard" => (self.orchard_roots.len() as u64, self.orchard_base),
            "ironwood" => (self.ironwood_roots.len() as u64, self.ironwood_base),
            _ => return 0,
        };
        u32::try_from(have.max(offload::shard_of(base))).unwrap_or(u32::MAX)
    }

    /// Matching mnemonic turns a view-only snapshot into a spending wallet (session).
    pub fn attach_seed(&mut self, mnemonic: &str) -> Result<()> {
        if self.hardware.is_some() {
            return Err(EngineError::Message(
                "this is a hardware-wallet account: spends are signed on the device, not with a phrase".into(),
            ));
        }
        let acct = crate::keys::account_from_mnemonic(mnemonic, self.network, self.account_index)?;
        crate::keys::derived_ufvk_covers(self.network, &acct.ufvk, &self.ufvk).map_err(|e| {
            EngineError::Message(format!("{e} (account index {})", self.account_index))
        })?;
        self.view_only = false;
        Ok(())
    }

    /// Rebuild per-pool spent/received from notes + UTXOs. Source of truth for the classifier;
    /// do not persist a derived `type`.
    pub fn recompute_pool_fields(&mut self) {
        let skip_pending: std::collections::HashSet<String> = self
            .txs
            .iter()
            .filter(|(_, a)| a.mined_height.is_none() && a.receipt_totals_recorded)
            .map(|(k, _)| k.clone())
            .collect();
        // A checkpoint can be saved after the full receipt is known and before
        // every output is decrypted. Rebuilding those pool totals from the
        // notes found so far would move the remainder into Orchard on restore.
        let preserve_known: std::collections::HashSet<String> = {
            let queued: std::collections::HashSet<&str> =
                self.deferred.iter().map(|row| row.txid.as_str()).collect();
            self.txs
                .iter()
                .filter(|(txid, agg)| agg.receipt_totals_recorded && queued.contains(txid.as_str()))
                .map(|(txid, _)| txid.clone())
                .collect()
        };
        let note_txids: std::collections::HashSet<_> =
            self.notes.iter().map(|note| note.txid.as_str()).collect();
        for (txid, agg) in self.txs.iter_mut() {
            // Transparent inputs/receipts are rebuilt once even for a pending
            // construction; shielded change below can still await compact rows.
            agg.transparent_received = 0;
            agg.transparent_spent = 0;
            if skip_pending.contains(txid) {
                continue;
            }
            // A decrypted mempool receipt has no compact-note row yet. Its
            // pool totals are known from the full transaction and must survive
            // refresh/reload until mined notes become the source of truth.
            let pending_receipt = agg.mined_height.is_none()
                && agg.enhancement_complete
                && !note_txids.contains(txid.as_str());
            if !pending_receipt && !preserve_known.contains(txid) {
                agg.sapling_received = 0;
                agg.orchard_received = 0;
                agg.ironwood_received = 0;
            }
            agg.sapling_spent = 0;
            agg.orchard_spent = 0;
            agg.ironwood_spent = 0;
        }
        fn bump_recv(agg: &mut TxAgg, pool: &str, v: u64) {
            match pool {
                "sapling" => agg.sapling_received = agg.sapling_received.saturating_add(v),
                "ironwood" => agg.ironwood_received = agg.ironwood_received.saturating_add(v),
                "transparent" => {
                    agg.transparent_received = agg.transparent_received.saturating_add(v)
                }
                _ => agg.orchard_received = agg.orchard_received.saturating_add(v),
            }
        }
        fn bump_spent(agg: &mut TxAgg, pool: &str, v: u64) {
            match pool {
                "sapling" => agg.sapling_spent = agg.sapling_spent.saturating_add(v),
                "ironwood" => agg.ironwood_spent = agg.ironwood_spent.saturating_add(v),
                "transparent" => agg.transparent_spent = agg.transparent_spent.saturating_add(v),
                _ => agg.orchard_spent = agg.orchard_spent.saturating_add(v),
            }
        }
        let notes = self.notes.clone();
        for n in &notes {
            if skip_pending.contains(&n.txid) {
                continue;
            }
            let agg = self.track_tx(&n.txid);
            if agg.mined_height.is_none() && n.mined_height > 0 {
                agg.mined_height = Some(n.mined_height);
            }
            // The preserved receipt already includes this note. Adding it
            // again would count the same zat in the pool total and the row.
            if !preserve_known.contains(&n.txid) {
                bump_recv(agg, &n.pool, n.value_zat);
            }
            if n.spent {
                if let Some(spent_in) = n.spent_in.as_ref() {
                    if skip_pending.contains(spent_in) {
                        continue;
                    }
                    let pool = n.pool.clone();
                    let v = n.value_zat;
                    let height = n.spent_height;
                    let s = self.track_tx(spent_in);
                    bump_spent(s, &pool, v);
                    if s.mined_height.is_none() {
                        s.mined_height = height;
                    }
                }
            }
        }
        let utxos = self.utxos.clone();
        #[cfg(feature = "transparent-pir")]
        let mut pir_receipts = BTreeMap::<&str, u64>::new();
        #[cfg(feature = "transparent-pir")]
        for u in &utxos {
            if self.pir_receipt_unaccounted(&u.txid, u.index) {
                let value = pir_receipts.entry(u.txid.as_str()).or_default();
                *value = value.saturating_add(u.value_zat);
            }
        }
        for u in &utxos {
            #[cfg(feature = "transparent-pir")]
            let pir_owned = self
                .transparent_pir
                .projected_outputs
                .contains(&format!("r:{}:{}", u.txid, u.index));
            let agg = self.track_tx(&u.txid);
            if agg.mined_height.is_none() && u.height > 0 {
                agg.mined_height = Some(u.height);
            }
            bump_recv(agg, "transparent", u.value_zat);
            let received = agg
                .transparent_received
                .saturating_add(agg.sapling_received)
                .saturating_add(agg.orchard_received)
                .saturating_add(agg.ironwood_received);
            #[cfg(feature = "transparent-pir")]
            let received =
                received.saturating_sub(pir_receipts.get(u.txid.as_str()).copied().unwrap_or(0));
            agg.received_zat = agg.received_zat.max(received);
            #[cfg(feature = "transparent-pir")]
            let owned = pir_owned && !agg.accounted_transparent_receipts.contains_key(&u.index);
            #[cfg(not(feature = "transparent-pir"))]
            let owned = false;
            if !owned && agg.received_notes == 0 {
                agg.received_notes = 1;
            }
            if u.spent {
                if let Some(spent_in) = u.spent_in.as_ref() {
                    let v = u.value_zat;
                    let s = self.track_tx(spent_in);
                    bump_spent(s, "transparent", v);
                    s.is_shielding = s.is_shielding
                        || s.orchard_received + s.sapling_received + s.ironwood_received > 0;
                }
            }
        }
        // Independently credited receipt history is not an unspent-output list.
        // An omitted address refresh can remove funding without erasing which
        // pool received that earlier output. These facts create no funding rows.
        let represented: std::collections::HashSet<_> =
            utxos.iter().map(|u| (u.txid.as_str(), u.index)).collect();
        for (id, agg) in &mut self.txs {
            for (index, receipt) in &agg.accounted_transparent_receipts {
                if !represented.contains(&(id.as_str(), *index)) {
                    agg.transparent_received =
                        agg.transparent_received.saturating_add(receipt.value_zat);
                }
            }
        }
        let represented_spends: std::collections::HashSet<_> = utxos
            .iter()
            .filter_map(|u| {
                u.spent_in
                    .as_ref()
                    .filter(|_| u.spent)
                    .map(|spender| (spender.as_str(), u.txid.as_str(), u.index))
            })
            .collect();
        for (spender, agg) in &mut self.txs {
            for (previous, outputs) in &agg.accounted_transparent_spends {
                for (index, value) in outputs {
                    if !represented_spends.contains(&(spender.as_str(), previous.as_str(), *index))
                    {
                        agg.transparent_spent = agg.transparent_spent.saturating_add(*value);
                    }
                }
            }
        }
        #[cfg(feature = "transparent-pir")]
        self.reconcile_transparent_pir_history();
        self.history_totals_stale = false;
    }

    /// True after deferred decryption recorded a note and before history totals
    /// were rebuilt from notes. In memory only: the same session resumes it.
    pub fn history_totals_stale(&self) -> bool {
        self.history_totals_stale
    }

    /// Rebuild per-pool history totals from notes. Does not hash commitment trees.
    pub fn refresh_history_totals(&mut self) {
        self.recompute_pool_fields();
    }

    pub fn record_recipient(&mut self, to: &str) {
        let to = to.trim();
        if to.is_empty() {
            return;
        }
        self.recent_recipients.retain(|a| a != to);
        self.recent_recipients.insert(0, to.to_string());
        self.recent_recipients.truncate(8);
    }

    pub fn network(&self) -> Network {
        self.network
    }

    pub fn ufvk(&self) -> &str {
        &self.ufvk
    }

    pub fn unified_address(&self) -> &str {
        &self.unified_address
    }

    pub fn transparent_address(&self) -> Option<&str> {
        self.transparent_address.as_deref()
    }

    /// External, internal, and ephemeral transparent cursors. A compact-plus-PIR
    /// completion is only valid for the scope that produced it.
    pub fn transparent_scan_scope(&self) -> String {
        format!(
            "ext:{},int:{},eph:{}",
            self.next_transparent_diversifier,
            self.next_internal_taddr_index,
            self.next_ephemeral_index
        )
    }

    pub fn birthday(&self) -> u32 {
        self.birthday
    }

    pub fn scanned_height(&self) -> u32 {
        self.scanned_height
    }

    pub fn account_index(&self) -> u32 {
        self.account_index
    }

    pub fn next_height(&self) -> u32 {
        self.scanned_height.saturating_add(1)
    }

    pub fn decode_ufvk(&self) -> Result<UnifiedFullViewingKey> {
        UnifiedFullViewingKey::decode(&self.network, &self.ufvk)
            .map_err(|e| EngineError::Message(format!("ufvk: {e}")))
    }

    /// Rotate to the next diversified shielded-only unified address (Orchard + Sapling).
    /// Never embeds a transparent receiver or advances transparent gap limits.
    pub fn next_unified_address(&mut self) -> Result<String> {
        let ufvk = self.decode_ufvk()?;
        let shielded_req = crate::keys::shielded_ua_request_for_ufvk(&ufvk)?;
        let mut j = DiversifierIndex::from(self.next_diversifier);
        for _ in 0..32 {
            let (ua, found) = ufvk
                .find_address(j, shielded_req)
                .map_err(|e| EngineError::Message(format!("next address: {e:?}")))?;
            let encoded = ua.encode(&self.network);
            let mut next = found;
            if next.increment().is_err() {
                return Err(EngineError::Message("diversifier space exhausted".into()));
            }
            j = next;
            self.next_diversifier = diversifier_u32(next);
            if encoded != self.unified_address {
                self.unified_address = encoded;
                return Ok(self.unified_address.clone());
            }
        }
        Err(EngineError::Message(
            "could not find a new unified address".into(),
        ))
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn transparent_scope_cursor(&self) -> u32 {
        self.next_transparent_diversifier
            .max(self.next_internal_taddr_index)
            .max(self.next_ephemeral_index)
    }

    /// Rotate to the next external transparent P2PKH address independently of shielded UAs.
    /// Enforces a BIP-44 external gap limit of 20 consecutive unused addresses so repeated
    /// rotations cannot strand future receives outside standard restore discovery windows;
    /// once the gap limit is reached, safely reuses the newest issued unused address rather
    /// than hard-failing swaps or checkouts.
    #[cfg(feature = "transparent-inputs")]
    pub fn next_transparent_address(&mut self) -> Result<String> {
        use transparent::{
            address::TransparentAddress,
            keys::{NonHardenedChildIndex, TransparentKeyScope},
        };
        use zcash_keys::encoding::AddressCodec;
        const EXTERNAL_GAP_LIMIT: u32 = 20;
        let ufvk = self.decode_ufvk()?;
        let key = ufvk
            .transparent()
            .ok_or_else(|| EngineError::Message("account has no transparent viewing key".into()))?;
        // Find the highest external index with observed activity so we never exceed
        // `highest_used + EXTERNAL_GAP_LIMIT` consecutive unused addresses.
        let used_addrs: std::collections::BTreeSet<&str> =
            self.utxos.iter().map(|u| u.address.as_str()).collect();
        let mut max_allowed = EXTERNAL_GAP_LIMIT;
        if !used_addrs.is_empty() {
            for i in 0..self.next_transparent_diversifier {
                let Some(child) = NonHardenedChildIndex::from_index(i) else {
                    break;
                };
                if let Ok(pk) = key.derive_address_pubkey(TransparentKeyScope::EXTERNAL, child) {
                    let addr = TransparentAddress::from_pubkey(&pk).encode(&self.network);
                    if used_addrs.contains(addr.as_str()) {
                        max_allowed = i.saturating_add(1).saturating_add(EXTERNAL_GAP_LIMIT);
                    }
                }
            }
        }
        let reuse_newest = |this: &mut Self| -> Result<String> {
            if let Some(existing) = this.transparent_address.clone() {
                return Ok(existing);
            }
            let fallback_idx = this.next_transparent_diversifier.saturating_sub(1);
            let child = NonHardenedChildIndex::from_index(fallback_idx).ok_or_else(|| {
                EngineError::Message("transparent diversifier space exhausted".into())
            })?;
            let pubkey = key
                .derive_address_pubkey(TransparentKeyScope::EXTERNAL, child)
                .map_err(|e| EngineError::Message(format!("next transparent address: {e}")))?;
            let encoded = TransparentAddress::from_pubkey(&pubkey).encode(&this.network);
            this.transparent_address = Some(encoded.clone());
            Ok(encoded)
        };
        let mut idx = self.next_transparent_diversifier;
        if idx >= max_allowed {
            return reuse_newest(self);
        }
        for _ in 0..32 {
            if idx >= max_allowed {
                return reuse_newest(self);
            }
            let child = NonHardenedChildIndex::from_index(idx).ok_or_else(|| {
                EngineError::Message("transparent diversifier space exhausted".into())
            })?;
            let pubkey = key
                .derive_address_pubkey(TransparentKeyScope::EXTERNAL, child)
                .map_err(|e| EngineError::Message(format!("next transparent address: {e}")))?;
            let encoded = TransparentAddress::from_pubkey(&pubkey).encode(&self.network);
            idx = idx
                .checked_add(1)
                .ok_or_else(|| EngineError::Message("transparent diversifier overflow".into()))?;
            self.next_transparent_diversifier = idx;
            self.transparent_scripts = None;
            if self.transparent_address.as_deref() != Some(encoded.as_str()) {
                self.transparent_address = Some(encoded.clone());
                return Ok(encoded);
            }
        }
        reuse_newest(self)
    }

    fn snapshot_ref(&self, b: &Balance) -> Result<SnapshotRef<'_>> {
        self.ensure_scan_healthy()?;
        Ok(SnapshotRef {
            magic: SNAPSHOT_MAGIC,
            network: self.network.as_str(),
            account_index: self.account_index,
            ufvk: &self.ufvk,
            unified_address: &self.unified_address,
            transparent_address: &self.transparent_address,
            birthday: self.birthday,
            scanned_height: self.scanned_height,
            orchard_available: b.orchard_available,
            orchard_pending: b.orchard_pending,
            total_available: b.total_available,
            total_pending: b.total_pending,
            // Ahead of `notes` so a header peek uses these totals while a queue
            // remains. Hydration recomputes the flag from the queue itself.
            verification_pending: b.verification_pending,
            sapling_available: b.sapling_available,
            ironwood_available: b.ironwood_available,
            transparent_available: b.transparent_available,
            next_diversifier: self.next_diversifier,
            next_transparent_diversifier: self.next_transparent_diversifier,
            next_internal_taddr_index: self.next_internal_taddr_index,
            next_ephemeral_index: self.next_ephemeral_index,
            prior: &self.prior,
            notes: &self.notes,
            txs: &self.txs,
            spend_notes: &self.spend_notes,
            private_enhance: &self.private_enhance,
            sapling_leaves: SnapshotLeaves {
                retained: &self.sapling_leaves,
                buffered: self
                    .offload
                    .as_ref()
                    .map(|o| o.sapling.buffer_kept())
                    .unwrap_or_default(),
            },
            orchard_leaves: SnapshotLeaves {
                retained: &self.orchard_leaves,
                buffered: self
                    .offload
                    .as_ref()
                    .map(|o| o.orchard.buffer_kept())
                    .unwrap_or_default(),
            },
            ironwood_leaves: SnapshotLeaves {
                retained: &self.ironwood_leaves,
                buffered: self
                    .offload
                    .as_ref()
                    .map(|o| o.ironwood.buffer_kept())
                    .unwrap_or_default(),
            },
            utxos: &self.utxos,
            transparent_scan: &self.transparent_scan,
            transparent_scan_required: self.transparent_scan_required,
            #[cfg(feature = "transparent-pir")]
            transparent_pir: &self.transparent_pir,
            memo_scan: &self.memo_scan,
            pq_ledger: &self.pq_ledger,
            block_hashes: &self.block_hashes,
            view_only: self.view_only,
            hardware: &self.hardware,
            recent_recipients: &self.recent_recipients,
            birthday_trees: &self.birthday_trees,
            sapling_roots: &self.sapling_roots,
            orchard_roots: &self.orchard_roots,
            ironwood_roots: &self.ironwood_roots,
            sapling_base: self.sapling_base,
            orchard_base: self.orchard_base,
            ironwood_base: self.ironwood_base,
            sapling_next: self.sapling_next,
            orchard_next: self.orchard_next,
            ironwood_next: self.ironwood_next,
            trees_ready: self.trees_ready,
            version: if self.deferred.is_empty() {
                SNAPSHOT_VERSION_PLAIN
            } else {
                SNAPSHOT_VERSION
            },
            tree_sizes: &self.tree_sizes,
            pending_txs: self
                .retained_signed_txs()
                .map(|(key, raw)| (key, to_hex(raw)))
                .collect(),
            deferred_outputs: &self.deferred,
            live_trees: self.stored_live_trees()?,
        })
    }

    pub fn to_snapshot(&self) -> Result<Vec<u8>> {
        let snap = self.snapshot_ref(&self.balance())?;
        serde_json::to_vec(&snap).map_err(|e| EngineError::Message(format!("snapshot: {e}")))
    }

    /// Versioned CBOR wallet body with a bounded, display-only JSON preview.
    pub fn to_binary_snapshot(&self) -> Result<Vec<u8>> {
        let balance = self.balance();
        let snap = self.snapshot_ref(&balance)?;
        let preview = serde_json::to_vec(&serde_json::json!({
            "magic": snap.magic,
            "network": snap.network,
            "ufvk": snap.ufvk,
            "unifiedAddress": snap.unified_address,
            "transparentAddress": snap.transparent_address,
            "hardware": snap.hardware,
            "birthday": snap.birthday,
            "scannedHeight": snap.scanned_height,
            "treesReady": snap.trees_ready,
            "viewOnly": snap.view_only,
            "saplingAvailable": balance.sapling_available,
            "orchardAvailable": balance.orchard_available,
            "ironwoodAvailable": balance.ironwood_available,
            "transparentAvailable": balance.transparent_available,
            "totalAvailable": balance.total_available,
            "totalPending": balance.total_pending,
            "verificationPending": balance.verification_pending,
        }))
        .map_err(|e| EngineError::Message(format!("snapshot preview: {e}")))?;
        if preview.len() > MAX_SNAPSHOT_PREVIEW {
            return Err(EngineError::Message(
                "snapshot preview exceeds its limit".into(),
            ));
        }
        let mut bytes = BINARY_SNAPSHOT_PREFIX.to_vec();
        bytes.extend_from_slice(&(preview.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&preview);
        ciborium::into_writer(&snap, &mut bytes)
            .map_err(|e| EngineError::Message(format!("binary snapshot: {e}")))?;
        Ok(bytes)
    }

    pub fn from_snapshot(bytes: &[u8]) -> Result<Self> {
        let mut snap: Snapshot = if let Some(frame) = bytes.strip_prefix(BINARY_SNAPSHOT_PREFIX) {
            let invalid = || EngineError::Message("invalid binary snapshot frame".into());
            let (length, tail) = frame.split_first_chunk::<4>().ok_or_else(invalid)?;
            let size = u32::from_le_bytes(*length) as usize;
            if size == 0 || size > MAX_SNAPSHOT_PREVIEW || size >= tail.len() {
                return Err(invalid());
            }
            let identity: BinarySnapshotIdentity<'_> =
                serde_json::from_slice(&tail[..size]).map_err(|_| invalid())?;
            let mut body = &tail[size..];
            let value: ciborium::Value =
                ciborium::de::from_reader_with_recursion_limit(&mut body, 64)
                    .map_err(|e| EngineError::Message(format!("binary snapshot parse: {e}")))?;
            if !body.is_empty() {
                return Err(invalid());
            }
            let Some(map) = value.as_map() else {
                return Err(invalid());
            };
            let has_key = |name: &str| map.iter().any(|(key, _)| key.as_text() == Some(name));
            if !has_key("spendNotes") || !has_key("pendingTxs") {
                return Err(EngineError::Message(
                    "binary snapshot omits required state".into(),
                ));
            }
            #[cfg(feature = "transparent-pir")]
            if !has_key("transparentPir") {
                return Err(EngineError::Message(
                    "binary snapshot omits required state".into(),
                ));
            }
            let snap: Snapshot = value
                .deserialized()
                .map_err(|e| EngineError::Message(format!("binary snapshot parse: {e}")))?;
            if identity.magic != snap.magic
                || identity.network != snap.network
                || identity.ufvk != snap.ufvk
                || identity.unified_address != snap.unified_address
                || identity.birthday != snap.birthday
                || identity.scanned_height != snap.scanned_height
            {
                return Err(invalid());
            }
            snap
        } else {
            serde_json::from_slice(bytes)
                .map_err(|e| EngineError::Message(format!("snapshot parse: {e}")))?
        };
        if snap.magic != SNAPSHOT_MAGIC {
            return Err(EngineError::Message(format!(
                "unknown snapshot magic {}",
                snap.magic
            )));
        }
        if snap.version > SNAPSHOT_VERSION {
            return Err(EngineError::Message(format!(
                "unsupported snapshot version {}",
                snap.version
            )));
        }
        // Version 5 exists only to keep a nonempty queue. An empty or omitted
        // queue would resume as fully verified and skip those outputs.
        if snap.version == SNAPSHOT_VERSION && snap.deferred_outputs.is_empty() {
            return Err(EngineError::Message(
                "snapshot version 5 requires deferred outputs".into(),
            ));
        }
        for leaves in [
            &snap.sapling_leaves,
            &snap.orchard_leaves,
            &snap.ironwood_leaves,
        ] {
            if leaves.iter().any(|leaf| leaf.kind > 3) {
                return Err(EngineError::Message("unknown commitment leaf kind".into()));
            }
        }
        let legacy_positions = snap.version < 2;
        let live_trees = snap.live_trees.take();
        let network = Network::parse(&snap.network)
            .ok_or_else(|| EngineError::InvalidNetwork(snap.network.clone()))?;
        // Strip any legacy embedded transparent P2PKH receiver from a loaded default UA
        // while preserving its shielded receivers and rotated diversifier.
        let unified_address =
            match zcash_address::ZcashAddress::try_from_encoded(&snap.unified_address)
                .ok()
                .and_then(|z| {
                    z.convert_if_network::<zcash_keys::address::Address>(network.network_type())
                        .ok()
                }) {
                Some(zcash_keys::address::Address::Unified(ua)) if ua.has_transparent() => {
                    zcash_keys::address::UnifiedAddress::from_receivers(
                        ua.orchard().cloned(),
                        ua.sapling().cloned(),
                        None,
                        None,
                        None,
                    )
                    .map(|stripped| stripped.encode(&network))
                    .unwrap_or(snap.unified_address)
                }
                _ => snap.unified_address,
            };
        let mut w = Self {
            network,
            account_index: snap.account_index,
            ufvk: snap.ufvk,
            unified_address,
            transparent_address: snap.transparent_address,
            birthday: snap.birthday,
            scanned_height: snap.scanned_height,
            next_diversifier: snap.next_diversifier,
            next_transparent_diversifier: if snap.version >= 3
                || snap.next_transparent_diversifier > 0
            {
                snap.next_transparent_diversifier
            } else {
                // Preserve the full historical issuance range from pre-v3 snapshots
                // so previously handed-out high-index receivers are never lost or reissued.
                snap.next_diversifier
            },
            next_internal_taddr_index: snap.next_internal_taddr_index,
            next_ephemeral_index: snap.next_ephemeral_index,
            prior: snap.prior,
            notes: snap.notes,
            txs: snap.txs,
            legacy_history_keys: false,
            note_scan_index: None,
            tx_scan_index: None,
            spend_notes: snap.spend_notes,
            private_enhance: snap.private_enhance,
            sapling_leaves: snap.sapling_leaves,
            orchard_leaves: snap.orchard_leaves,
            ironwood_leaves: snap.ironwood_leaves,
            sapling_tree: empty_sapling_tree(),
            orchard_tree: empty_orchard_tree(),
            ironwood_tree: empty_orchard_tree(),
            next_note_id: 1,
            pending_txs: snap
                .pending_txs
                .iter()
                .filter_map(|(key, raw)| {
                    Some((Self::txid_from_hex(key).ok()?, super::from_hex(raw).ok()?))
                })
                .collect(),
            utxos: snap.utxos,
            transparent_scan: snap.transparent_scan,
            transparent_scan_required: snap.transparent_scan_required,
            #[cfg(feature = "transparent-pir")]
            transparent_pir: snap.transparent_pir,
            memo_scan: snap.memo_scan,
            pq_ledger: snap.pq_ledger,
            block_hashes: snap.block_hashes,
            view_only: snap.view_only,
            hardware: snap.hardware,
            // Reservations belong to PCZTs in the page's memory, which a
            // reload drops; persisting them would only strand the notes.
            output_locks: Vec::new(),
            recent_recipients: snap.recent_recipients,
            birthday_trees: snap.birthday_trees,
            sapling_roots: snap.sapling_roots,
            orchard_roots: snap.orchard_roots,
            ironwood_roots: snap.ironwood_roots,
            sapling_base: snap.sapling_base,
            orchard_base: snap.orchard_base,
            ironwood_base: snap.ironwood_base,
            sapling_next: if snap.sapling_next > 0 {
                snap.sapling_next
            } else {
                snap.sapling_base
            },
            orchard_next: if snap.orchard_next > 0 {
                snap.orchard_next
            } else {
                snap.orchard_base
            },
            ironwood_next: if snap.ironwood_next > 0 {
                snap.ironwood_next
            } else {
                snap.ironwood_base
            },
            trees_ready: snap.trees_ready || snap.birthday <= 1,
            tree_sizes: snap.tree_sizes,
            sinsemilla_live: false,
            live_pools: 0,
            spend_pools: 0,
            offload: None,
            leaf_validation: Default::default(),
            scan_error: None,
            reorg_probe: None,
            cached_scan_keys: None,
            transparent_scripts: None,
            defer_large_outputs: false,
            scan_continues: false,
            deferred: VecDeque::from(snap.deferred_outputs),
            history_totals_stale: false,
        };
        w.restore_birthday_hash()?;
        for coverage in [&w.transparent_scan, &w.memo_scan].into_iter().flatten() {
            if coverage.height < w.birthday
                || coverage.height > w.scanned_height
                || coverage.hash.len() != 64
                || !coverage.hash.bytes().all(|b| b.is_ascii_hexdigit())
                || w.hash_at(coverage.height)
                    .is_some_and(|hash| hash != coverage.hash)
            {
                return Err(EngineError::Message(
                    "invalid public scan coverage in snapshot".into(),
                ));
            }
        }
        // Unlike the coverage above, bad PQ coverage only costs another PQ read.
        let hashes = &w.block_hashes;
        if let Some(ledger) = &mut w.pq_ledger {
            if ledger.coverage().is_some_and(|c| {
                c.height > w.scanned_height
                    || hashes.get(&c.height).is_some_and(|hash| *hash != c.hash)
            }) {
                ledger.reset();
            }
        }
        if legacy_positions {
            w.sapling_next = migrate_legacy_leaf_positions(
                &mut w.sapling_leaves,
                w.sapling_base,
                w.sapling_next,
            );
            w.orchard_next = migrate_legacy_leaf_positions(
                &mut w.orchard_leaves,
                w.orchard_base,
                w.orchard_next,
            );
            w.ironwood_next = migrate_legacy_leaf_positions(
                &mut w.ironwood_leaves,
                w.ironwood_base,
                w.ironwood_next,
            );
        }
        w.assert_consistent_leaf_hashes()?;
        w.repair_tree_cursors();
        // Older pending receipts lack an explicit accounting marker. Restore it
        // only from a completed full-transaction receipt or exact retained saved
        // transaction bytes, never from a generic spend/receipt count alone.
        let note_txids: std::collections::BTreeSet<_> =
            w.notes.iter().map(|n| n.txid.as_str()).collect();
        for (id, agg) in &mut w.txs {
            if agg.mined_height.is_none()
                && agg.history_metadata_complete
                && agg.enhancement_complete
                && agg.memo_recovered == Some(true)
                && agg.received_notes > 0
                && !note_txids.contains(id.as_str())
            {
                agg.receipt_totals_recorded = true;
            }
        }
        let branch = zcash_protocol::consensus::BranchId::for_height(
            &w.network,
            BlockHeight::from_u32(w.scanned_height.saturating_add(1)),
        );
        for (id, raw) in &w.pending_txs {
            let Some(agg) = w
                .txs
                .get_mut(&to_hex(id.as_ref()))
                .filter(|agg| !agg.receipt_totals_recorded && agg.received_notes > 0)
            else {
                continue;
            };
            let mut bytes = raw.as_slice();
            if Transaction::read(&mut bytes, branch)
                .is_ok_and(|tx| tx.txid() == *id && bytes.is_empty())
            {
                agg.receipt_totals_recorded = true;
            }
        }
        w.reconcile_mined_spends();
        w.prune_settled_shards();
        w.next_note_id = w
            .spend_notes
            .iter()
            .map(|n| n.id)
            .max()
            .unwrap_or(0)
            .saturating_add(1);
        // Do not replay shardtrees here — 60MB snapshots spent tens of seconds
        // in rebuild_trees while the overlay said Restoring snapshot. Saved
        // hashed trees load instead; without them catch-up hashes live
        // (selective shard scanning) and finalize_scan_trees / prove rebuilds.
        if let Some(live) = live_trees {
            w.restore_live_trees(&live)?;
        }
        #[cfg(feature = "transparent-pir")]
        {
            w.transparent_pir.durable = w.transparent_pir.checkpoint_id.is_some();
        }
        w.recompute_pool_fields();
        w.legacy_history_keys |= w.txs.keys().any(|id| !history::canonical_key(id));
        Ok(w)
    }

    fn stored_live_trees(&self) -> Result<Option<StoredLiveTrees>> {
        if !self.sinsemilla_live {
            return Ok(None);
        }
        Ok(Some(StoredLiveTrees {
            pools: self.live_pools,
            scanned_height: self.scanned_height,
            sapling_next: self.sapling_next,
            orchard_next: self.orchard_next,
            ironwood_next: self.ironwood_next,
            sapling: live_trees::save_tree(&self.sapling_tree)?,
            orchard: live_trees::save_tree(&self.orchard_tree)?,
            ironwood: live_trees::save_tree(&self.ironwood_tree)?,
        }))
    }

    /// Use saved hashed trees when they belong to this scan position. A position
    /// mismatch leaves the wallet to re-hash at its next finalize. A shard that
    /// cannot be decoded is an error: dropping it would let the next save erase
    /// the unreadable trees.
    fn restore_live_trees(&mut self, live: &StoredLiveTrees) -> Result<bool> {
        if live.scanned_height != self.scanned_height
            || live.sapling_next != self.sapling_next
            || live.orchard_next != self.orchard_next
            || live.ironwood_next != self.ironwood_next
        {
            return Ok(false);
        }
        let sapling = live_trees::load_tree(&live.sapling, TREE_CHECKPOINTS, self.sapling_next)?;
        let orchard = live_trees::load_tree(&live.orchard, TREE_CHECKPOINTS, self.orchard_next)?;
        let ironwood = live_trees::load_tree(&live.ironwood, TREE_CHECKPOINTS, self.ironwood_next)?;
        // Every live pool must answer a root at the scanned height.
        let at = BlockHeight::from_u32(self.scanned_height);
        let answers = |bit: u8, root: bool| live.pools & bit == 0 || root;
        if !(answers(
            SAPLING_LIVE,
            matches!(sapling.root_at_checkpoint_id(&at), Ok(Some(_))),
        ) && answers(
            ORCHARD_LIVE,
            matches!(orchard.root_at_checkpoint_id(&at), Ok(Some(_))),
        ) && answers(
            IRONWOOD_LIVE,
            matches!(ironwood.root_at_checkpoint_id(&at), Ok(Some(_))),
        )) {
            return Ok(false);
        }
        self.sapling_tree = sapling;
        self.orchard_tree = orchard;
        self.ironwood_tree = ironwood;
        self.live_pools = live.pools;
        self.sinsemilla_live = true;
        Ok(true)
    }

    pub fn history(&self, limit: usize) -> Vec<HistoryEntry> {
        self.history_matching(limit, None, None)
    }

    /// Filter completion before limiting, so older transactions eventually get
    /// enhanced after the newest page has been processed.
    /// Transactions completed via Enhance PIR set `enhancement_complete = true`
    /// (with `history_metadata_complete = false`) and must NOT be re-queued for
    /// single-block / raw-tx memo fetches.
    pub fn memo_enhancement_txids(&self, limit: usize) -> Vec<String> {
        let mut pending: Vec<_> = self
            .txs
            .iter()
            .filter(|(_, agg)| !agg.enhancement_complete && agg.has_shielded_activity())
            .collect();
        pending.sort_by(|(a_id, a), (b_id, b)| {
            b.mined_height
                .unwrap_or(u32::MAX)
                .cmp(&a.mined_height.unwrap_or(u32::MAX))
                .then_with(|| b_id.cmp(a_id))
        });
        pending
            .into_iter()
            .take(limit.min(500))
            .map(|(txid, _)| Self::display_txid(txid))
            .collect()
    }

    pub fn history_matching(
        &self,
        limit: usize,
        status: Option<crate::HistoryStatusFilter>,
        txid: Option<&str>,
    ) -> Vec<HistoryEntry> {
        let transparent_scanned = self
            .transparent_scan
            .as_ref()
            .filter(|scan| {
                scan.height <= self.scanned_height
                    && self.hash_at(scan.height) == Some(scan.hash.as_str())
            })
            .map(|scan| scan.height);
        history::entries(
            &self.txs,
            limit,
            self.scanned_height,
            transparent_scanned,
            status,
            txid,
            self.legacy_history_keys,
        )
    }

    pub fn history_json(&self, limit: usize) -> serde_json::Value {
        serde_json::Value::Array(self.history(limit).iter().map(|e| e.to_json()).collect())
    }

    pub fn history_query_json(
        &self,
        limit: usize,
        status: Option<&str>,
        txid: Option<&str>,
    ) -> serde_json::Value {
        let status = status.and_then(crate::HistoryStatusFilter::parse);
        serde_json::Value::Array(
            self.history_matching(limit, status, txid)
                .iter()
                .map(|e| e.to_json())
                .collect(),
        )
    }

    pub fn balance(&self) -> Balance {
        self.balance_for_policy(&crate::confirmations_policy(self.network))
    }

    pub(crate) fn legacy_transparent_receipt_accounting(&self) -> bool {
        self.pending_txs.keys().any(|id| {
            self.txs
                .get(&to_hex(id.as_ref()))
                .is_some_and(|agg| agg.shielded_input_origins.0.is_none())
        }) || self.txs.values().any(|agg| {
            agg.accounted_transparent_receipts.values().any(|receipt| {
                receipt
                    .spent_in
                    .as_ref()
                    .is_some_and(|spent| !spent.accounted)
            }) || agg.receipt_accounting_legacy
                && (agg.transparent_received > 0
                    || !agg.accounted_transparent_receipts.is_empty()
                    || agg.received_zat
                        > agg
                            .sapling_received
                            .saturating_add(agg.orchard_received)
                            .saturating_add(agg.ironwood_received))
        })
    }

    pub(crate) fn preflight_transparent_receipts(
        &self,
        receipts: &[(String, u32, u64)],
    ) -> Result<()> {
        if receipts.is_empty() {
            return Ok(());
        }
        self.ensure_current_transparent_receipts()?;
        let mut seen = std::collections::HashMap::new();
        for (txid, index, value) in receipts {
            if let Some(agg) = self.txs.get(txid) {
                if agg.receipt_accounting_legacy
                    && (agg.received_zat > 0 || !agg.accounted_transparent_receipts.is_empty())
                {
                    return Err(EngineError::Message(
                        "transparent_pir_rescan_required".into(),
                    ));
                }
                if agg
                    .accounted_transparent_receipts
                    .get(index)
                    .is_some_and(|receipt| receipt.value_zat != *value)
                {
                    return Err(EngineError::Message("transparent_receipt_conflict".into()));
                }
            }
            if seen
                .insert((txid.as_str(), *index), *value)
                .is_some_and(|prior| prior != *value)
            {
                return Err(EngineError::Message("transparent_receipt_conflict".into()));
            }
        }
        Ok(())
    }

    pub(crate) fn ensure_current_transparent_receipts(&self) -> Result<()> {
        if self.legacy_transparent_receipt_accounting() {
            return Err(EngineError::Message(
                "transparent_pir_rescan_required".into(),
            ));
        }
        #[cfg(feature = "transparent-pir")]
        if self.transparent_pir_rescan_required() {
            return Err(EngineError::Message(
                "transparent_pir_rescan_required".into(),
            ));
        }
        Ok(())
    }

    pub(crate) fn credit_transparent_receipt(
        &mut self,
        txid: &str,
        index: u32,
        value: u64,
        observed_height: Option<u32>,
        builder: bool,
    ) {
        // All producers preflight their complete batch before any wallet writes.
        let spent_in = self
            .utxos
            .iter()
            .find(|u| u.txid == txid && u.index == index && u.spent)
            .and_then(|u| u.spent_in.clone())
            .filter(|spender| {
                #[cfg(feature = "transparent-pir")]
                {
                    let prefix = format!("s:{spender}:");
                    let suffix = format!(":{txid}:{index}");
                    return !self
                        .transparent_pir
                        .projected_spends
                        .iter()
                        .any(|claim| claim.starts_with(&prefix) && claim.ends_with(&suffix));
                }
                #[cfg(not(feature = "transparent-pir"))]
                {
                    let _ = spender;
                    true
                }
            })
            .map(|txid| TransparentReceiptSpend {
                height: self.txs.get(&txid).and_then(|agg| agg.mined_height),
                txid,
                accounted: true,
            });
        if let Some(spent) = &spent_in {
            self.txs
                .entry(spent.txid.clone())
                .or_default()
                .accounted_transparent_spends
                .entry(txid.to_owned())
                .or_default()
                .insert(index, value);
        }
        let agg = self.track_tx(txid);
        agg.receipt_accounting_legacy = false;
        let receipt = agg
            .accounted_transparent_receipts
            .entry(index)
            .or_insert_with(|| {
                agg.received_zat = agg.received_zat.saturating_add(value);
                agg.received_notes = agg.received_notes.saturating_add(1);
                TransparentReceipt {
                    value_zat: value,
                    ..Default::default()
                }
            });
        receipt.builder |= builder;
        if let Some(height) = observed_height {
            receipt.observed_height = Some(receipt.observed_height.unwrap_or(0).max(height));
        }
        if let Some(spent) = spent_in {
            if receipt.spent_in.is_none() || spent.height.is_some() {
                receipt.spent_in = Some(spent);
            }
        }
    }

    pub(crate) fn preflight_transparent_spends(
        &self,
        spends: &[(String, u32, String, Option<u32>)],
    ) -> Result<()> {
        let mut seen = std::collections::HashMap::new();
        let mut checked_current = false;
        for (previous, index, spender, height) in spends {
            let receipt = self
                .txs
                .get(previous)
                .and_then(|agg| agg.accounted_transparent_receipts.get(index));
            if receipt.is_none()
                && !self
                    .utxos
                    .iter()
                    .any(|u| u.txid == *previous && u.index == *index)
            {
                continue;
            }
            if !checked_current {
                self.ensure_current_transparent_receipts()?;
                checked_current = true;
            }
            let prior = seen.entry((previous.as_str(), *index)).or_insert_with(|| {
                receipt.and_then(|receipt| {
                    receipt
                        .spent_in
                        .as_ref()
                        .map(|spent| (spent.txid.as_str(), spent.height))
                })
            });
            if prior.is_some_and(|(prior, old_height)| {
                prior != spender
                    && (height.is_none() || old_height.is_some_and(|height| height > 0))
            }) {
                return Err(EngineError::Message("transparent_receipt_conflict".into()));
            }
            if prior.is_none_or(|(_, old_height)| height.is_some() || old_height.is_none()) {
                *prior = Some((spender.as_str(), *height));
            }
        }
        Ok(())
    }

    pub(crate) fn credit_transparent_debit(
        &mut self,
        spender: &str,
        previous: &str,
        index: u32,
        value: u64,
    ) {
        #[cfg(feature = "transparent-pir")]
        self.release_pir_spend_ownership(spender, previous, index);
        let agg = self.track_tx(spender);
        if let std::collections::btree_map::Entry::Vacant(entry) = agg
            .accounted_transparent_spends
            .entry(previous.to_owned())
            .or_default()
            .entry(index)
        {
            entry.insert(value);
            agg.spent_zat = agg.spent_zat.saturating_add(value);
            agg.spent_notes = agg.spent_notes.saturating_add(1);
        }
    }

    pub(crate) fn record_transparent_receipt_spend(
        &mut self,
        previous: &str,
        index: u32,
        spender: &str,
        height: Option<u32>,
    ) -> Option<u64> {
        let receipt = self
            .txs
            .get_mut(previous)?
            .accounted_transparent_receipts
            .get_mut(&index)?;
        let value = receipt.value_zat;
        // The complete operation was preflighted before any wallet writes.
        if height.is_some()
            || receipt
                .spent_in
                .as_ref()
                .is_none_or(|spent| spent.height.is_none_or(|height| height == 0))
        {
            receipt.spent_in = Some(TransparentReceiptSpend {
                txid: spender.to_owned(),
                height,
                accounted: true,
            });
        }
        let included_height = receipt
            .spent_in
            .as_ref()
            .and_then(|spent| spent.height)
            .filter(|height| *height > 0);
        self.credit_transparent_debit(spender, previous, index, value);
        if let Some(height) = included_height {
            self.track_tx(spender).mined_height = Some(height);
        }
        Some(value)
    }

    pub(crate) fn ineligible_pending_transactions(&self) -> std::collections::HashSet<String> {
        // Debit keys preserve intent history. Only current independently mined
        // input ownership can disqualify that intent from submission or change.
        let mut included = std::collections::HashMap::new();
        for (previous, agg) in &self.txs {
            for (index, receipt) in &agg.accounted_transparent_receipts {
                if let Some(spent) = receipt
                    .spent_in
                    .as_ref()
                    .filter(|spent| spent.height.is_some_and(|height| height > 0))
                {
                    included.insert((previous.as_str(), *index), spent.txid.as_str());
                }
            }
        }
        for output in &self.utxos {
            let Some(spender) = output.spent_in.as_ref().filter(|spender| {
                output.spent
                    && self
                        .txs
                        .get(*spender)
                        .is_some_and(|agg| agg.mined_height.is_some_and(|height| height > 0))
            }) else {
                continue;
            };
            #[cfg(feature = "transparent-pir")]
            {
                let prefix = format!("s:{spender}:");
                let suffix = format!(":{}:{}", output.txid, output.index);
                if self
                    .transparent_pir
                    .projected_spends
                    .range(prefix.clone()..)
                    .take_while(|claim| claim.starts_with(&prefix))
                    .any(|claim| claim.ends_with(&suffix))
                {
                    continue;
                }
            }
            included
                .entry((output.txid.as_str(), output.index))
                .or_insert(spender.as_str());
        }
        let mut conflicts: std::collections::HashSet<_> = self
            .txs
            .iter()
            .filter(|(id, agg)| {
                agg.mined_height.is_none()
                    && agg
                        .accounted_transparent_spends
                        .iter()
                        .any(|(previous, outputs)| {
                            outputs.keys().any(|index| {
                                included
                                    .get(&(previous.as_str(), *index))
                                    .is_some_and(|spender| *spender != id.as_str())
                            })
                        })
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut children = std::collections::HashMap::<&str, Vec<&str>>::new();
        for id in self.pending_txs.keys() {
            let id = to_hex(id.as_ref());
            if self.txs.get(&id).is_some_and(|agg| {
                agg.mined_height.is_none() && agg.shielded_input_origins.0.is_none()
            }) {
                conflicts.insert(id);
            }
        }
        for (child, agg) in &self.txs {
            if agg.mined_height.is_none() {
                for parent in agg.accounted_transparent_spends.keys() {
                    children
                        .entry(parent.as_str())
                        .or_default()
                        .push(child.as_str());
                }
                if let Some(parents) = &agg.shielded_input_origins.0 {
                    for parent in parents {
                        children
                            .entry(parent.as_str())
                            .or_default()
                            .push(child.as_str());
                    }
                }
            }
        }
        for (parent, child) in self
            .notes
            .iter()
            .filter_map(|note| {
                note.spent_in
                    .as_deref()
                    .map(|child| (note.txid.as_str(), child))
            })
            .chain(self.spend_notes.iter().filter_map(|note| {
                note.spent_in
                    .as_deref()
                    .map(|child| (note.txid.as_str(), child))
            }))
        {
            if self
                .txs
                .get(child)
                .is_some_and(|agg| agg.mined_height.is_none())
            {
                children.entry(parent).or_default().push(child);
            }
        }
        let mut queue: std::collections::VecDeque<_> = conflicts.iter().cloned().collect();
        while let Some(parent) = queue.pop_front() {
            for child in children.get(parent.as_str()).into_iter().flatten() {
                if conflicts.insert((*child).to_owned()) {
                    queue.push_back((*child).to_owned());
                }
            }
        }
        conflicts
    }

    fn restore_pending_transparent_claims(&mut self) {
        // Retained signed intents keep their exact known input reservations
        // even when submission or pending change is ineligible. Restore only
        // existing claims, never funding rows or values.
        let claims: Vec<_> = self
            .retained_signed_txs()
            .filter_map(|(id, _)| {
                self.txs
                    .get(&id)
                    .filter(|agg| agg.mined_height.is_none())
                    .map(|agg| (id, agg.accounted_transparent_spends.clone()))
            })
            .collect();
        for (spender, inputs) in claims {
            for (previous, outputs) in inputs {
                for index in outputs.keys() {
                    let receipt = self
                        .txs
                        .get(&previous)
                        .and_then(|agg| agg.accounted_transparent_receipts.get(index));
                    if receipt
                        .and_then(|receipt| receipt.spent_in.as_ref())
                        .is_some_and(|spent| spent.txid != spender)
                        || self.utxos.iter().any(|output| {
                            output.txid == previous
                                && output.index == *index
                                && output.spent
                                && output.spent_in.as_deref() != Some(spender.as_str())
                        })
                    {
                        continue;
                    }
                    if let Some(receipt) = self
                        .txs
                        .get_mut(&previous)
                        .and_then(|agg| agg.accounted_transparent_receipts.get_mut(index))
                    {
                        receipt
                            .spent_in
                            .get_or_insert_with(|| TransparentReceiptSpend {
                                txid: spender.clone(),
                                height: None,
                                accounted: true,
                            });
                    }
                    for output in &mut self.utxos {
                        if output.txid == previous && output.index == *index {
                            output.spent = true;
                            output.spent_in = Some(spender.clone());
                        }
                    }
                }
            }
        }
    }

    /// Current unspent balance under an explicit minimum for both change and received notes.
    pub fn balance_with_confirmations(&self, confirmations: u32) -> Result<Balance> {
        Ok(self.balance_for_policy(&super::explicit_confirmations_policy(confirmations)?))
    }

    fn balance_for_policy(
        &self,
        policy: &zcash_client_backend::data_api::wallet::ConfirmationsPolicy,
    ) -> Balance {
        use zcash_client_backend::data_api::wallet::TargetHeight;
        let target = TargetHeight::from(self.scanned_height.saturating_add(1));
        let mut sapling = 0u64;
        let mut orchard = 0u64;
        let mut ironwood = 0u64;
        let mut t = 0u64;
        let mut sapling_p = 0u64;
        let mut orchard_p = 0u64;
        let mut ironwood_p = 0u64;
        let mut t_p = 0u64;
        let conflicts = self.ineligible_pending_transactions();
        let deferred_txids: HashSet<&str> = self
            .deferred
            .iter()
            .map(|item| item.txid.as_str())
            .collect();
        let add = |avail: &mut u64, pend: &mut u64, v: u64, ready: bool| {
            if ready {
                *avail = avail.saturating_add(v);
            } else {
                *pend = pend.saturating_add(v);
            }
        };
        for u in &self.utxos {
            if u.spent || conflicts.contains(&u.txid) {
                continue;
            }
            add(
                &mut t,
                &mut t_p,
                u.value_zat,
                self.utxo_ready(u, target, policy, &conflicts),
            );
        }
        for n in &self.notes {
            if n.spent || conflicts.contains(&n.txid) {
                continue;
            }
            let ready =
                self.note_ready(n, target, policy) && !deferred_txids.contains(n.txid.as_str());
            match n.pool.as_str() {
                "sapling" => add(&mut sapling, &mut sapling_p, n.value_zat, ready),
                "ironwood" => add(&mut ironwood, &mut ironwood_p, n.value_zat, ready),
                _ => add(&mut orchard, &mut orchard_p, n.value_zat, ready),
            }
        }
        let represented_transparent: std::collections::HashSet<_> = self
            .utxos
            .iter()
            .map(|u| (u.txid.as_str(), u.index))
            .collect();
        // Unmined sends/shields: change isn't in `notes` until the compact block is scanned.
        let mut note_txids = None;
        // Spent notes count here too. The note loop below skips them, so the
        // receipt must not add that value back while later outputs are queued.
        let noted_values = if deferred_txids.is_empty() {
            None
        } else {
            let mut noted: HashMap<&str, [u64; 3]> = HashMap::new();
            for note in &self.notes {
                if !deferred_txids.contains(note.txid.as_str()) {
                    continue;
                }
                let slot = match note.pool.as_str() {
                    "sapling" => 0,
                    "ironwood" => 2,
                    _ => 1,
                };
                let entry = noted.entry(note.txid.as_str()).or_default();
                entry[slot] = entry[slot].saturating_add(note.value_zat);
            }
            Some(noted)
        };
        for (txid, agg) in &self.txs {
            if conflicts.contains(txid) {
                continue;
            }
            if !self.expired_unmined(agg) {
                for (index, receipt) in &agg.accounted_transparent_receipts {
                    if receipt.builder
                        && receipt.observed_height.is_none_or(|height| height == 0)
                        && receipt.spent_in.is_none()
                        && !represented_transparent.contains(&(txid.as_str(), *index))
                    {
                        t_p = t_p.saturating_add(receipt.value_zat);
                    }
                }
            }
            let still_deferred = deferred_txids.contains(txid.as_str());
            if agg.received_zat == 0 || self.expired_unmined(agg) {
                continue;
            }
            // A mined receipt normally lives in note rows. While its outputs
            // are still queued, an amount already known from the mempool stays
            // pending. A note row subtracts only the value it already holds, so
            // a still-queued output of the same transaction stays pending.
            if !still_deferred {
                if agg.mined_height.is_some() {
                    continue;
                }
                let has_note = if let Some(index) = &self.note_scan_index {
                    index.outputs.contains_key(txid)
                } else {
                    note_txids
                        .get_or_insert_with(|| {
                            self.notes
                                .iter()
                                .map(|note| note.txid.as_str())
                                .collect::<HashSet<_>>()
                        })
                        .contains(txid.as_str())
                };
                if has_note {
                    continue;
                }
            }
            let [sapling_noted, orchard_noted, ironwood_noted] = if still_deferred {
                noted_values
                    .as_ref()
                    .and_then(|noted| noted.get(txid.as_str()).copied())
                    .unwrap_or([0; 3])
            } else {
                [0; 3]
            };
            sapling_p =
                sapling_p.saturating_add(agg.sapling_received.saturating_sub(sapling_noted));
            ironwood_p =
                ironwood_p.saturating_add(agg.ironwood_received.saturating_sub(ironwood_noted));
            // Old snapshots did not classify unmined change by pool. Preserve
            // their Orchard fallback only for the still-unclassified amount;
            // transparent UTXOs have already contributed above. Combine that
            // fallback with the Orchard receipt before subtracting note rows,
            // or a snapshot that only set `received_zat` is counted twice.
            let classified = agg
                .sapling_received
                .saturating_add(agg.orchard_received)
                .saturating_add(agg.ironwood_received)
                .saturating_add(agg.transparent_received);
            // `push_note` adds a Sapling or Ironwood output to `received_zat`
            // without filling that pool. The note row already holds it, so the
            // unclassified remainder must not count it again as Orchard.
            let notes_outside_pools = sapling_noted
                .saturating_sub(agg.sapling_received)
                .saturating_add(orchard_noted.saturating_sub(agg.orchard_received))
                .saturating_add(ironwood_noted.saturating_sub(agg.ironwood_received));
            let unclassified = agg
                .received_zat
                .saturating_sub(classified)
                .saturating_sub(notes_outside_pools);
            orchard_p = orchard_p
                .saturating_add(agg.orchard_received.saturating_sub(orchard_noted))
                .saturating_add(unclassified);
        }
        let total_available = sapling
            .saturating_add(orchard)
            .saturating_add(ironwood)
            .saturating_add(t);
        let total_pending = sapling_p
            .saturating_add(orchard_p)
            .saturating_add(ironwood_p)
            .saturating_add(t_p);
        Balance {
            sapling_available: sapling,
            orchard_available: orchard,
            ironwood_available: ironwood,
            transparent_available: t,
            total_available,
            sapling_pending: sapling_p,
            orchard_pending: orchard_p,
            ironwood_pending: ironwood_p,
            transparent_pending: t_p,
            total_pending,
            verification_pending: !self.deferred.is_empty(),
        }
    }

    fn note_ready(
        &self,
        n: &TrackedNote,
        target: zcash_client_backend::data_api::wallet::TargetHeight,
        policy: &zcash_client_backend::data_api::wallet::ConfirmationsPolicy,
    ) -> bool {
        let need = if n.is_change {
            u32::from(policy.trusted())
        } else {
            u32::from(policy.untrusted())
        };
        n.mined_height.saturating_add(need) <= u32::from(target)
    }

    pub(crate) fn utxo_ready(
        &self,
        u: &StoredUtxo,
        target: zcash_client_backend::data_api::wallet::TargetHeight,
        policy: &zcash_client_backend::data_api::wallet::ConfirmationsPolicy,
        conflicts: &std::collections::HashSet<String>,
    ) -> bool {
        if conflicts.contains(&u.txid) {
            return false;
        }
        #[cfg(feature = "transparent-pir")]
        if self.pir_funding_unverified(&u.txid, u.index) {
            return false;
        }
        if self.transparent_scan_required
            && self
                .transparent_scan
                .as_ref()
                .is_none_or(|s| s.height != self.scanned_height)
        {
            return false;
        }
        if u.coinbase != CoinbaseStatus::NonCoinbase {
            return u.height > 0 && u.height.saturating_add(100) <= u32::from(target);
        }
        #[cfg(feature = "transparent-inputs")]
        if policy.allow_zero_conf_shielding() {
            return true;
        }
        let need = u32::from(policy.untrusted());
        let tip = u32::from(target);
        tip > u.height && tip.saturating_sub(u.height) >= need
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn pir_funding_unverified(&self, txid: &str, index: u32) -> bool {
        let key = format!("r:{txid}:{index}");
        self.transparent_pir
            .unverified_outputs
            .as_ref()
            .map_or_else(
                || {
                    self.transparent_pir.records.contains_key(&key)
                        || self.transparent_pir.projected_outputs.contains(&key)
                },
                |outputs| outputs.contains(&key),
            )
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn pir_receipt_unaccounted(&self, txid: &str, index: u32) -> bool {
        self.transparent_pir
            .projected_outputs
            .contains(&format!("r:{txid}:{index}"))
            && !self
                .txs
                .get(txid)
                .is_some_and(|agg| agg.accounted_transparent_receipts.contains_key(&index))
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn record_public_transparent_output(&mut self, txid: &str, index: u32) {
        // Publicly observed canonical rows no longer belong to PIR's deletion
        // ownership. This alone does not discharge their funding block.
        self.transparent_pir
            .projected_outputs
            .remove(&format!("r:{txid}:{index}"));
        self.transparent_pir.projected_transactions.remove(txid);
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn confirm_public_transparent_output(&mut self, txid: &str, index: u32) {
        self.record_public_transparent_output(txid, index);
        if let Some(unverified) = &mut self.transparent_pir.unverified_outputs {
            unverified.remove(&format!("r:{txid}:{index}"));
        }
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn confirm_complete_public_transparent_outputs(&mut self) {
        if self
            .transparent_scan
            .as_ref()
            .is_none_or(|scan| scan.height != self.scanned_height)
        {
            return;
        }
        let state = &mut self.transparent_pir;
        if let Some(unverified) = &mut state.unverified_outputs {
            for output in &self.utxos {
                let key = format!("r:{}:{}", output.txid, output.index);
                // A public prefix already transferred deletion ownership. Full
                // contiguous coverage to this tip now also validates its unspent state.
                if output.height > 0 && !state.projected_outputs.contains(&key) {
                    unverified.remove(&key);
                }
            }
        }
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn record_public_transparent_spend(
        &mut self,
        txid: &str,
        previous: &str,
        index: u32,
    ) {
        let Some(value) = self
            .utxos
            .iter()
            .find(|u| {
                u.txid == previous
                    && u.index == index
                    && u.spent
                    && u.spent_in.as_deref() == Some(txid)
            })
            .map(|u| u.value_zat)
        else {
            return;
        };
        if self.release_pir_spend_ownership(txid, previous, index) {
            self.credit_transparent_debit(txid, previous, index, value);
        }
    }

    #[cfg(feature = "transparent-pir")]
    pub(crate) fn release_pir_spend_ownership(
        &mut self,
        txid: &str,
        previous: &str,
        index: u32,
    ) -> bool {
        // The canonical identity excludes the publisher's claimed input position.
        let prefix = format!("s:{txid}:");
        let suffix = format!(":{previous}:{index}");
        let claims: Vec<_> = self
            .transparent_pir
            .projected_spends
            .range(prefix.clone()..)
            .take_while(|key| key.starts_with(&prefix))
            .filter(|key| key.ends_with(&suffix))
            .cloned()
            .collect();
        let owned = !claims.is_empty();
        for claim in claims {
            self.transparent_pir.projected_spends.remove(&claim);
        }
        self.transparent_pir.projected_transactions.remove(txid);
        owned
    }

    fn transparent_pir_snapshot_status(&self) -> serde_json::Value {
        #[cfg(feature = "transparent-pir")]
        {
            return self.transparent_pir_status();
        }
        #[cfg(not(feature = "transparent-pir"))]
        serde_json::Value::Null
    }

    pub fn wallet_snapshot(&self, server: &str) -> serde_json::Value {
        let mut summary = self.wallet_summary(server);
        summary["transactions"] = self.history_json(40);
        summary
    }

    pub fn wallet_summary(&self, server: &str) -> serde_json::Value {
        let b = self.balance();
        let zip = zip321_uri(&self.unified_address, None).unwrap_or_default();
        let policy = crate::confirmations_policy(self.network);
        #[cfg(feature = "transparent-inputs")]
        let zero_conf_shield = policy.allow_zero_conf_shielding();
        #[cfg(not(feature = "transparent-inputs"))]
        let zero_conf_shield = false;
        serde_json::json!({
            "network": self.network.as_str(),
            "server": server,
            "birthdayHeight": self.birthday,
            "unifiedAddress": self.unified_address,
            "transparentAddress": self.transparent_address,
            "zip321": zip,
            "scannedHeight": self.scanned_height,
            "transparentPir": self.transparent_pir_snapshot_status(),
            "transparentScanHeight": self.transparent_scan.as_ref().map(|s| s.height),
            "transparentScanComplete": self.transparent_scan.as_ref().is_some_and(|s| s.height == self.scanned_height),
            "memoScanHeight": self.memo_scan.as_ref().map(|s| s.height),
            "treesReady": self.trees_ready,
            // Witnesses exist AND there is an unspent orchard/ironwood note. Empty
            // catch-up (no owned notes) stays false even when treesReady is true.
            // A note whose transaction is still queued cannot be spent, even
            // when an earlier output from that transaction is already recorded.
            "spendReady": self.scan_error.is_none() && self.trees_ready
                && self.spend_notes.iter().any(|n| {
                    !n.spent && n.pool != "sapling" && !self.has_deferred_txid(&n.txid)
                }),
            // A hardware wallet spends through its device, so it is not view-only.
            "viewOnly": self.view_only && self.hardware.is_none(),
            "hardware": self.hardware,
            "ufvk": self.ufvk,
            "recentRecipients": self.recent_recipients,
            "maxSendZat": crate::max_send_zat(b.orchard_available + b.ironwood_available),
            "maxSendZec": format_zatoshis(crate::max_send_zat(
                b.orchard_available + b.ironwood_available
            )),
            "confirmations": {
                "trusted": u32::from(policy.trusted()),
                "untrusted": u32::from(policy.untrusted()),
                "zeroConfShield": zero_conf_shield,
            },
            "balance": {
                "saplingAvailable": b.sapling_available,
                "orchardAvailable": b.orchard_available,
                "ironwoodAvailable": b.ironwood_available,
                "transparentAvailable": b.transparent_available,
                "totalAvailable": b.total_available,
                "saplingPending": b.sapling_pending,
                "orchardPending": b.orchard_pending,
                "ironwoodPending": b.ironwood_pending,
                "transparentPending": b.transparent_pending,
                "totalPending": b.total_pending,
                "saplingZec": format_zatoshis(b.sapling_available),
                "orchardZec": format_zatoshis(b.orchard_available),
                "ironwoodZec": format_zatoshis(b.ironwood_available),
                "transparentZec": format_zatoshis(b.transparent_available),
                "totalZec": format_zatoshis(b.total_available),
                "pendingZec": format_zatoshis(b.total_pending),
                "orchardPendingZec": format_zatoshis(b.orchard_pending),
                "transparentPendingZec": format_zatoshis(b.transparent_pending),
                "verificationPending": b.verification_pending,
            }
        })
    }

    pub(crate) fn notes(&self) -> &[TrackedNote] {
        &self.notes
    }

    pub(crate) fn txs(&self) -> &BTreeMap<String, TxAgg> {
        &self.txs
    }

    #[cfg(test)]
    pub(crate) fn notes_mut(&mut self) -> &mut Vec<TrackedNote> {
        self.note_scan_index = None;
        &mut self.notes
    }

    /// Callers may change spend status. Note identities and ordering are immutable.
    pub(crate) fn note_status_mut(&mut self) -> &mut [TrackedNote] {
        &mut self.notes
    }

    pub(crate) fn tracked_note_index(&mut self, nf: &[u8; 32]) -> Option<usize> {
        self.note_index().nullifiers.get(nf).copied()
    }

    fn note_index(&mut self) -> &mut NoteScanIndex {
        self.note_scan_index.get_or_insert_with(|| {
            let mut index = NoteScanIndex::default();
            for (position, note) in self.notes.iter().enumerate() {
                index.insert(position, note);
            }
            index
        })
    }

    pub(crate) fn has_tracked_note(&mut self, note: &TrackedNote) -> bool {
        self.note_index()
            .outputs
            .get(&note.txid)
            .and_then(|pools| pools.get(&note.pool))
            .is_some_and(|outputs| outputs.contains(&note.output_index))
    }

    pub(crate) fn append_tracked_note(&mut self, note: TrackedNote) {
        let position = self.notes.len();
        if let Some(index) = &mut self.note_scan_index {
            index.insert(position, &note);
        }
        self.notes.push(note);
    }

    pub(crate) fn prepare_tx_scan_index(&mut self) {
        self.tx_scan_index
            .get_or_insert_with(|| self.txs.keys().filter_map(|id| scan_key(id)).collect());
    }

    pub(crate) fn is_tracked_tx(&self, txid: &[u8]) -> bool {
        if let (Some(index), Ok(raw)) = (&self.tx_scan_index, <&[u8; 32]>::try_from(txid)) {
            return index.contains(raw);
        }
        self.txs.contains_key(&to_hex(txid))
    }

    /// Finalize omits unused pools. The first owned output in such a pool needs
    /// its previously retained siblings rebuilt before it can have a witness.
    pub(crate) fn prepare_received_pool(&mut self, pool: &str) {
        let bit = match pool {
            "sapling" => SAPLING_LIVE,
            "orchard" => ORCHARD_LIVE,
            "ironwood" => IRONWOOD_LIVE,
            _ => 0,
        };
        if self.sinsemilla_live && self.live_pools & bit == 0 {
            self.invalidate_live_trees();
        }
    }

    fn invalidate_live_trees(&mut self) {
        self.sinsemilla_live = false;
        self.live_pools = 0;
    }

    fn used_pools(&self) -> u8 {
        [
            (SAPLING_LIVE, "sapling"),
            (ORCHARD_LIVE, "orchard"),
            (IRONWOOD_LIVE, "ironwood"),
        ]
        .into_iter()
        .filter(|(_, pool)| self.pool_needed(pool))
        .fold(0, |mask, (bit, _)| mask | bit)
    }

    /// The pool that receives payments to Orchard receivers and shielded change
    /// at the next height: Ironwood once NU6.3 is active, Orchard before. The
    /// builder needs its root at the anchor even without a note of ours there.
    fn output_pool(&self) -> &'static str {
        let next = BlockHeight::from_u32(self.scanned_height.saturating_add(1));
        if self.network.is_nu_active(NetworkUpgrade::Nu6_3, next) {
            "ironwood"
        } else {
            "orchard"
        }
    }

    /// Trees built, checkpointed and required at the spend anchor: pools with
    /// our notes, plus the output pool while a transaction is being built.
    fn pool_needed(&self, pool: &str) -> bool {
        let (bit, leaves) = match pool {
            "sapling" => (SAPLING_LIVE, &self.sapling_leaves),
            "orchard" => (ORCHARD_LIVE, &self.orchard_leaves),
            _ => (IRONWOOD_LIVE, &self.ironwood_leaves),
        };
        self.spend_pools & bit != 0 || pool_used(leaves, &self.notes, &self.spend_notes, pool)
    }

    /// Finalize before building a transaction. Scanning keeps deferring pools
    /// without our notes; a spend also needs the output pool's anchor root.
    pub(crate) fn finalize_for_spend(&mut self) -> Result<()> {
        self.spend_pools = match self.output_pool() {
            "ironwood" => IRONWOOD_LIVE,
            _ => ORCHARD_LIVE,
        };
        let result = self.finalize_scan_trees();
        self.spend_pools = 0;
        result
    }

    #[cfg(test)]
    pub(crate) fn txs_mut(&mut self) -> &mut BTreeMap<String, TxAgg> {
        self.legacy_history_keys = true;
        self.tx_scan_index = None;
        &mut self.txs
    }

    pub(crate) fn tracked_tx_mut(&mut self, txid: &str) -> Option<&mut TxAgg> {
        self.txs.get_mut(txid)
    }

    pub(crate) fn track_tx(&mut self, txid: &str) -> &mut TxAgg {
        self.legacy_history_keys = self.legacy_history_keys || !history::canonical_key(txid);
        if let Some(index) = &mut self.tx_scan_index {
            if let Some(raw) = scan_key(txid) {
                index.insert(raw);
            }
        }
        self.txs.entry(txid.to_owned()).or_default()
    }

    pub(crate) fn set_scanned(&mut self, height: u32, prior: PriorMeta) -> Result<()> {
        self.scanned_height = height;
        self.block_hashes.insert(height, prior.hash.clone());
        while self.block_hashes.len() > HASH_KEEP {
            if let Some(k) = self.block_hashes.keys().next().copied() {
                self.block_hashes.remove(&k);
            } else {
                break;
            }
        }
        self.prior = Some(prior);
        self.record_tree_size(height);
        self.release_expired_spends();
        if let Some(offload) = &mut self.offload {
            // Keep the authentic buffered boundary needed by this height,
            // including empty blocks, before a later feed can drop its shard.
            // The leaf's mined height remains unchanged for snapshot rewind.
            let height = BlockHeight::from_u32(height);
            offload.sapling.retain_scanned_boundary(height);
            offload.orchard.retain_scanned_boundary(height);
            offload.ironwood.retain_scanned_boundary(height);
        }
        // Empty heights are real anchors too. Retain their exact boundary
        // before the next append can compact it into a larger terminal node.
        if self.sinsemilla_live {
            let height = BlockHeight::from_u32(height);
            if self.live_pools & SAPLING_LIVE != 0 {
                checkpoint_required(&mut self.sapling_tree, height, self.sapling_next)?;
            }
            if self.live_pools & ORCHARD_LIVE != 0 {
                checkpoint_required(&mut self.orchard_tree, height, self.orchard_next)?;
            }
            if self.live_pools & IRONWOOD_LIVE != 0 {
                checkpoint_required(&mut self.ironwood_tree, height, self.ironwood_next)?;
            }
        }
        Ok(())
    }

    pub(crate) fn prepare_scan_window(&mut self, last_height: u32) {
        if self.ensure_offload() {
            self.offload
                .as_mut()
                .expect("just ensured")
                .retain_checkpoints_from(offload::keep_from_height(last_height));
        }
    }

    fn recent_boundaries(&self, pool: &str) -> BTreeMap<u64, BlockHeight> {
        let floor = u32::from(offload::keep_from_height(self.scanned_height));
        self.tree_sizes
            .iter()
            .filter(|mark| mark.height >= floor && mark.height <= self.scanned_height)
            .filter_map(|mark| {
                let size = match pool {
                    "sapling" => mark.sapling,
                    "orchard" => mark.orchard,
                    _ => mark.ironwood,
                };
                size.checked_sub(1)
                    .map(|position| (position, BlockHeight::from_u32(mark.height)))
            })
            .collect()
    }

    pub(crate) fn spend_anchor_height(&self, maximum: BlockHeight) -> Option<BlockHeight> {
        if !self.sinsemilla_live || self.scan_error.is_some() {
            return None;
        }
        let used = self.live_pools;
        let floor = u32::from(offload::keep_from_height(self.scanned_height)).max(self.birthday);
        (floor..=u32::from(maximum)).rev().find_map(|height| {
            let h = BlockHeight::from_u32(height);
            let available = (used & SAPLING_LIVE == 0
                || self
                    .sapling_tree
                    .root_at_checkpoint_id(&h)
                    .ok()
                    .flatten()
                    .is_some())
                && (used & ORCHARD_LIVE == 0
                    || self
                        .orchard_tree
                        .root_at_checkpoint_id(&h)
                        .ok()
                        .flatten()
                        .is_some())
                && (used & IRONWOOD_LIVE == 0
                    || self
                        .ironwood_tree
                        .root_at_checkpoint_id(&h)
                        .ok()
                        .flatten()
                        .is_some());
            // Shielding needs a target/confirmation height but no shielded
            // input root. Keep unused nonempty pools deferred in that case.
            let known = used != 0
                || height == self.scanned_height
                || self.tree_sizes.iter().any(|m| m.height == height);
            (available && known).then_some(h)
        })
    }

    pub(crate) fn private_enhance_tree_size(&self, height: u32) -> Option<u64> {
        self.tree_sizes
            .iter()
            .find(|m| m.height == height)
            .map(|m| m.ironwood)
    }

    fn record_tree_size(&mut self, height: u32) {
        let mark = TreeSizeMark {
            height,
            sapling: self.sapling_next,
            orchard: self.orchard_next,
            ironwood: self.ironwood_next,
        };
        if let Some(last) = self.tree_sizes.last_mut() {
            if last.height == height {
                *last = mark;
                return;
            }
        }
        self.tree_sizes.push(mark);
        let extra = self.tree_sizes.len().saturating_sub(HASH_KEEP);
        if extra > 0 {
            self.tree_sizes.drain(..extra);
        }
    }

    fn absorb_offload_buffer(&mut self) {
        let Some(off) = self.offload.take() else {
            return;
        };
        self.sapling_leaves
            .extend(off.sapling.buffer_kept().into_iter().map(kept_to_tree_leaf));
        self.orchard_leaves
            .extend(off.orchard.buffer_kept().into_iter().map(kept_to_tree_leaf));
        self.ironwood_leaves.extend(
            off.ironwood
                .buffer_kept()
                .into_iter()
                .map(kept_to_tree_leaf),
        );
    }

    /// A complete shard's leaves only witness its unspent notes and let a
    /// rewind land inside it. Rewinds stop at the oldest saved block hash or
    /// restart from the birthday, so once the shard's subtree root is known,
    /// every leaf is older than that hash and every note in it was spent below
    /// it, the root alone stands in for the shard. Otherwise a restore carries
    /// shards of long-spent notes and shards that completed near a blob's end
    /// in every snapshot, and finalize hashes the spent-note ones.
    pub(crate) fn prune_settled_shards(&mut self) {
        let Some(&floor) = self.block_hashes.keys().next() else {
            return;
        };
        let notes = &self.notes;
        // Sapling notes carry no position, so a marked leaf is matched by pool
        // and height: every note of that pool mined there must be settled.
        let settled_at = |pool: &str, height: u32| {
            let mut found = false;
            for n in notes
                .iter()
                .filter(|n| n.pool == pool && n.mined_height == height)
            {
                if !(n.spent && n.spent_height.is_some_and(|h| h < floor)) {
                    return false;
                }
                found = true;
            }
            found
        };
        let pools = [
            (
                settled_shards(
                    &self.sapling_leaves,
                    &self.sapling_roots,
                    self.sapling_next,
                    floor,
                    |h| settled_at("sapling", h),
                ),
                0,
            ),
            (
                settled_shards(
                    &self.orchard_leaves,
                    &self.orchard_roots,
                    self.orchard_next,
                    floor,
                    |h| settled_at("orchard", h),
                ),
                1,
            ),
            (
                settled_shards(
                    &self.ironwood_leaves,
                    &self.ironwood_roots,
                    self.ironwood_next,
                    floor,
                    |h| settled_at("ironwood", h),
                ),
                2,
            ),
        ];
        for (shards, i) in pools {
            if shards.is_empty() {
                continue;
            }
            let leaves = match i {
                0 => &mut self.sapling_leaves,
                1 => &mut self.orchard_leaves,
                _ => &mut self.ironwood_leaves,
            };
            let before = leaves.len();
            leaves
                .retain(|l| l.hash.is_empty() || !shards.contains(&offload::shard_of(l.position)));
            // Removal keeps order, so a fully validated prefix stays validated.
            let validation = &mut self.leaf_validation[i];
            if validation.len == before {
                validation.len = leaves.len();
            } else {
                *validation = LeafValidation::default();
            }
        }
    }

    fn selective_scan_sparse(&self) -> bool {
        offload::is_sparse_leaves(
            hashed_leaf_count(&self.sapling_leaves),
            self.sapling_base,
            self.sapling_next,
        ) || offload::is_sparse_leaves(
            hashed_leaf_count(&self.orchard_leaves),
            self.orchard_base,
            self.orchard_next,
        ) || offload::is_sparse_leaves(
            hashed_leaf_count(&self.ironwood_leaves),
            self.ironwood_base,
            self.ironwood_next,
        )
    }

    fn rewind_keep_height(&self, requested: u32, birthday_bound: u32) -> u32 {
        if requested < self.birthday {
            return birthday_bound;
        }
        if self.block_hashes.contains_key(&requested) {
            return requested;
        }
        self.block_hashes
            .keys()
            .rev()
            .copied()
            .find(|&h| h <= requested && h >= self.birthday)
            .unwrap_or(birthday_bound)
    }

    /// GetTreeState / `install_frontiers` used to clobber `*_next` back to the
    /// birthday frontier after a long scan. Later compact apply and prove
    /// then hashed tip commitments on top of birthday leaves (level-0 conflict).
    fn repair_tree_cursors(&mut self) {
        if let Some(m) = self.tree_sizes.last() {
            self.sapling_next = self.sapling_next.max(m.sapling);
            self.orchard_next = self.orchard_next.max(m.orchard);
            self.ironwood_next = self.ironwood_next.max(m.ironwood);
        }
        if let Some(p) = max_hashed_position(&self.sapling_leaves) {
            self.sapling_next = self.sapling_next.max(p.saturating_add(1));
        }
        if let Some(p) = max_hashed_position(&self.orchard_leaves) {
            self.orchard_next = self.orchard_next.max(p.saturating_add(1));
        }
        if let Some(p) = max_hashed_position(&self.ironwood_leaves) {
            self.ironwood_next = self.ironwood_next.max(p.saturating_add(1));
        }
    }

    pub(crate) fn assert_consistent_leaf_hashes(&mut self) -> Result<()> {
        let result = (|| {
            self.leaf_validation[0].validate(&mut self.sapling_leaves, "sapling")?;
            self.leaf_validation[1].validate(&mut self.orchard_leaves, "orchard")?;
            self.leaf_validation[2].validate(&mut self.ironwood_leaves, "ironwood")?;
            Ok(())
        })();
        self.finish_scan_update(result)
    }

    pub(crate) fn ensure_scan_healthy(&self) -> Result<()> {
        match &self.scan_error {
            Some(error) => Err(EngineError::Message(format!(
                "scan state is invalid after: {error}; reload the last saved wallet or wipe scan and resync"
            ))),
            None => Ok(()),
        }
    }

    pub(crate) fn finish_scan_update<T>(&mut self, result: Result<T>) -> Result<T> {
        // A reorg is reported only after a completed rewind, before anything
        // of the rejected block was applied: the wallet is consistent at the
        // restart height. A fork below every saved hash poisons explicitly.
        if let Err(error) = &result {
            if !matches!(error, EngineError::Reorg { .. }) {
                self.scan_error = Some(error.to_string());
                self.invalidate_live_trees();
            }
        }
        result
    }

    /// Poison the session after a fork deeper than the saved block hashes.
    /// The wording avoids "reorg": the sync treats that as a restart request,
    /// and this state can only be left by reloading or wiping the scan.
    pub(crate) fn fail_close_deep_fork(&mut self, height: u32) {
        self.scan_error = Some(format!(
            "chain fork at {height} is below every saved block hash"
        ));
        self.invalidate_live_trees();
    }

    /// Only a pre-scan wallet should take tree sizes from GetTreeState.
    fn should_adopt_frontier_sizes(&self) -> bool {
        self.scanned_height < self.birthday
            && hashed_leaf_count(&self.sapling_leaves) == 0
            && hashed_leaf_count(&self.orchard_leaves) == 0
            && hashed_leaf_count(&self.ironwood_leaves) == 0
    }

    fn restore_next_after_rewind(&mut self, keep: u32) {
        if keep < self.birthday {
            self.sapling_next = self.sapling_base;
            self.orchard_next = self.orchard_base;
            self.ironwood_next = self.ironwood_base;
            self.tree_sizes.clear();
            return;
        }
        self.tree_sizes.retain(|m| m.height <= keep);
        if let Some(m) = self.tree_sizes.last() {
            self.sapling_next = m.sapling;
            self.orchard_next = m.orchard;
            self.ironwood_next = m.ironwood;
            return;
        }
        if self.selective_scan_sparse() {
            self.sapling_next = self.sapling_base;
            self.orchard_next = self.orchard_base;
            self.ironwood_next = self.ironwood_base;
            return;
        }
        self.sapling_next = self.sapling_base + hashed_leaf_count(&self.sapling_leaves);
        self.orchard_next = self.orchard_base + hashed_leaf_count(&self.orchard_leaves);
        self.ironwood_next = self.ironwood_base + hashed_leaf_count(&self.ironwood_leaves);
    }

    pub(crate) fn hash_at(&self, height: u32) -> Option<&str> {
        self.block_hashes.get(&height).map(String::as_str)
    }

    /// Verify that an exact retained checkpoint exists before changing any scanned state.
    pub fn rewind_to_height_checked(&mut self, height: u32) -> Result<u32> {
        if height > self.scanned_height || !self.block_hashes.contains_key(&height) {
            return Err(EngineError::Message("reorg checkpoint is outside the retained history; retry with a current light server".into()));
        }
        self.rewind_to_height(height)
    }

    /// Drop scanned state above `max_height` (inclusive keep). Trees rebuild from remaining leaves.
    pub fn rewind_to_height(&mut self, max_height: u32) -> Result<u32> {
        // A successful rewind discards the failed suffix and reconstructs every
        // tree. Only this and reset may recover without reloading a snapshot.
        self.scan_error = None;
        self.invalidate_live_trees();
        let result = self.rewind_to_height_inner(max_height);
        self.finish_scan_update(result)
    }

    fn rewind_to_height_inner(&mut self, max_height: u32) -> Result<u32> {
        let requested = max_height.min(self.scanned_height);
        let birthday_bound = self.birthday.saturating_sub(1);
        self.absorb_offload_buffer();
        // Nearest stored hash at or below the request. HASH_KEEP is ~2k blocks —
        // fail-closing to birthday from a missing mark used to drop ~100k and
        // persist that as a new snapshot.
        let keep = self.rewind_keep_height(requested, birthday_bound);
        // Our own sends mined above `keep` left this chain but may still be
        // in the mempool and mine again. Like SQLite wallets, un-mine them:
        // they stay pending and keep their inputs until expiry releases them.
        // Without a known expiry nothing could release those inputs, so other
        // spends above `keep` are forgotten and rediscovered by the rescan.
        let unmined_sends: BTreeSet<String> = self
            .txs
            .iter()
            .filter(|(_, agg)| {
                agg.mined_height.is_some_and(|h| h > keep)
                    && agg.expiry_height.is_some_and(|expiry| expiry > 0)
                    && (agg.spent_notes > 0 || agg.is_shielding)
            })
            .map(|(txid, _)| txid.clone())
            .collect();
        let stays_pending =
            |txid: &Option<String>| txid.as_ref().is_some_and(|t| unmined_sends.contains(t));
        for agg in self.txs.values_mut() {
            for receipt in agg.accounted_transparent_receipts.values_mut() {
                if receipt.observed_height.is_some_and(|height| height > keep) {
                    receipt.observed_height = None;
                }
                if let Some(spent) = &mut receipt.spent_in {
                    if spent.height.is_some_and(|height| height > keep) {
                        if unmined_sends.contains(&spent.txid) {
                            spent.height = None;
                        } else {
                            receipt.spent_in = None;
                        }
                    }
                }
            }
        }
        self.note_scan_index = None;
        self.tx_scan_index = None;
        self.notes.retain(|n| n.mined_height <= keep);
        self.deferred.retain(|item| item.height <= keep);
        for n in &mut self.notes {
            if n.spent_height.is_some_and(|h| h > keep) {
                n.spent_height = None;
                if !stays_pending(&n.spent_in) {
                    n.spent = false;
                    n.spent_in = None;
                }
            }
        }
        self.spend_notes.retain(|n| n.mined_height <= keep);
        self.private_enhance.retain(|a| a.height() <= keep);
        for n in &mut self.spend_notes {
            if n.spent && !stays_pending(&n.spent_in) {
                if let Some(txid) = &n.spent_in {
                    let mined = self.txs.get(txid).and_then(|t| t.mined_height);
                    if mined.is_some_and(|h| h > keep) {
                        n.spent = false;
                        n.spent_in = None;
                    }
                }
            }
        }
        self.utxos.retain(|u| u.height == 0 || u.height <= keep);
        for u in &mut self.utxos {
            u.scanned_spend.take_if(|spend| spend.height > keep);
            if u.spent && !stays_pending(&u.spent_in) {
                if let Some(txid) = &u.spent_in {
                    let mined = self.txs.get(txid).and_then(|t| t.mined_height);
                    if mined.is_none_or(|h| h > keep) && mined.is_some() {
                        u.spent = false;
                        u.spent_in = None;
                    }
                }
            }
        }
        for txid in &unmined_sends {
            if let Some(agg) = self.txs.get_mut(txid) {
                agg.mined_height = None;
                agg.block_time = None;
            }
        }
        for agg in self.txs.values_mut() {
            agg.scanned_mined_height.take_if(|h| *h > keep);
            agg.transparent_scanned_height.take_if(|h| *h > keep);
        }
        self.txs
            .retain(|_, agg| agg.mined_height.map(|h| h <= keep).unwrap_or(true));
        self.sapling_leaves.retain(|l| l.height <= keep);
        self.orchard_leaves.retain(|l| l.height <= keep);
        self.ironwood_leaves.retain(|l| l.height <= keep);
        self.leaf_validation = Default::default();
        self.restore_next_after_rewind(keep);
        self.repair_tree_cursors();
        self.block_hashes.retain(|&h, _| h <= keep);
        let txs = &self.txs;
        let scanned_height = self.scanned_height;
        self.pending_txs.retain(|id, _| {
            txs.get(&to_hex(id.as_ref())).is_some_and(|agg| {
                agg.mined_height
                    .is_none_or(|h| (scanned_height.saturating_sub(h) as usize) <= HASH_KEEP)
            })
        });
        if keep < self.birthday {
            self.scanned_height = birthday_bound;
            self.prior = None;
        } else if let Some(hash) = self.block_hashes.get(&keep).cloned() {
            self.scanned_height = keep;
            let sapling_sz = self.sapling_next as u32;
            let orchard_sz = self.orchard_next as u32;
            let ironwood_sz = self.ironwood_next as u32;
            self.prior = Some(PriorMeta {
                height: keep,
                hash,
                sapling_tree_size: sapling_sz,
                orchard_tree_size: orchard_sz,
                ironwood_tree_size: ironwood_sz,
            });
        } else {
            self.scanned_height = birthday_bound;
            self.prior = None;
            self.restore_next_after_rewind(birthday_bound);
        }
        self.rewind_public_coverage();
        #[cfg(feature = "transparent-pir")]
        self.transparent_pir.rewind(keep);
        self.restore_pending_transparent_claims();
        self.rebuild_trees()?;
        Ok(self.scanned_height)
    }

    /// Start from an earlier birthday without changing account identity. Build the
    /// replacement first, so validation failure leaves the current wallet intact.
    pub fn rescan_from(&mut self, birthday: u32) -> Result<()> {
        if birthday == 0 {
            return Err(EngineError::Message("invalid birthday height".into()));
        }
        if birthday > self.birthday {
            return Err(EngineError::Message("rescan later birthday".into()));
        }
        if self.pending_txs.keys().any(|id| {
            self.txs
                .get(&to_hex(id.as_ref()))
                .is_some_and(|agg| agg.mined_height.is_none() && !self.expired_unmined(agg))
        }) {
            return Err(EngineError::Message("rescan pending payment".into()));
        }
        if self
            .output_locks
            .iter()
            .any(|lock| lock.expiry >= self.next_height())
        {
            return Err(EngineError::Message(
                "rescan active output reservation".into(),
            ));
        }
        let mut fresh = Self::from_ufvk(self.network, &self.ufvk, birthday, self.account_index)?;
        fresh.unified_address = self.unified_address.clone();
        fresh.transparent_address = self.transparent_address.clone();
        fresh.next_diversifier = self.next_diversifier;
        fresh.next_transparent_diversifier = self.next_transparent_diversifier;
        fresh.next_internal_taddr_index = self.next_internal_taddr_index;
        fresh.next_ephemeral_index = self.next_ephemeral_index;
        fresh.view_only = self.view_only;
        fresh.hardware = self.hardware.clone();
        fresh.recent_recipients = self.recent_recipients.clone();
        fresh.transparent_scan_required = self.transparent_scan_required;
        fresh.pq_ledger = self.pq_ledger.clone();
        if let Some(ledger) = &mut fresh.pq_ledger {
            ledger.reset();
        }
        #[cfg(feature = "transparent-pir")]
        {
            fresh.transparent_pir = self.transparent_pir.clone();
            fresh.transparent_pir.invalidate_projection();
        }
        *self = fresh;
        Ok(())
    }

    /// Drop notes, trees, UTXOs, and history. Keep UFVK, birthday, and addresses.
    /// Next `sync` trial-decrypts from birthday.
    pub fn reset_scan(&mut self) {
        #[cfg(feature = "transparent-pir")]
        self.transparent_pir.invalidate_projection();
        self.scan_error = None;
        self.invalidate_live_trees();
        self.leaf_validation = Default::default();
        self.scanned_height = self.birthday.saturating_sub(1);
        self.prior = None;
        self.notes.clear();
        self.deferred.clear();
        self.txs.clear();
        self.legacy_history_keys = false;
        self.note_scan_index = None;
        self.tx_scan_index = None;
        self.spend_notes.clear();
        self.private_enhance.clear();
        self.sapling_leaves.clear();
        self.orchard_leaves.clear();
        self.ironwood_leaves.clear();
        self.sapling_tree = empty_sapling_tree();
        self.orchard_tree = empty_orchard_tree();
        self.ironwood_tree = empty_orchard_tree();
        self.sapling_next = self.sapling_base;
        self.orchard_next = self.orchard_base;
        self.ironwood_next = self.ironwood_base;
        self.next_note_id = 1;
        self.pending_txs.clear();
        self.utxos.clear();
        self.transparent_scan = None;
        self.memo_scan = None;
        if let Some(ledger) = &mut self.pq_ledger {
            ledger.reset();
        }
        self.block_hashes.clear();
        self.tree_sizes.clear();
        self.offload = None;
        let _ = self.rebuild_trees();
        // Empty rebuilt trees are not a historic Merkle; next sync should defer.
        self.invalidate_live_trees();
    }

    /// Undo a send/shield that never mined (broadcast failed or we never submitted).
    /// Unmined, with a nonzero expiry height the scanned chain has passed: it
    /// can no longer be mined (zero never expires).
    /// Raw bytes of our sends still waiting to be mined, keyed like `txs`.
    fn unmined_pending_txs(&self) -> impl Iterator<Item = (TxId, &Vec<u8>)> + '_ {
        let conflicts = self.ineligible_pending_transactions();
        self.pending_txs.iter().filter_map(move |(id, raw)| {
            let key = to_hex(id.as_ref());
            let agg = self.txs.get(&key)?;
            (agg.mined_height.is_none() && !self.expired_unmined(agg) && !conflicts.contains(&key))
                .then_some((*id, raw))
        })
    }

    // A recently mined send can leave the chain after this wallet has closed.
    // Keep its original signed bytes through the retained checkpoint horizon,
    // without treating it as pending or rebroadcasting while it remains mined.
    fn retained_signed_txs(&self) -> impl Iterator<Item = (String, &Vec<u8>)> + '_ {
        self.pending_txs.iter().filter_map(|(id, raw)| {
            let key = to_hex(id.as_ref());
            let agg = self.txs.get(&key)?;
            let retain = agg.mined_height.map_or_else(
                || !self.expired_unmined(agg),
                |height| (self.scanned_height.saturating_sub(height) as usize) <= HASH_KEEP,
            );
            retain.then_some((key, raw))
        })
    }

    /// Retained unmined bytes for deletion/rescan guards, including intents
    /// that cannot currently be submitted. See `pending_submissions` for eligibility.
    pub fn pending_raw_txs(&self) -> Vec<String> {
        self.retained_signed_txs()
            .filter(|(id, _)| {
                self.txs
                    .get(id)
                    .is_some_and(|agg| agg.mined_height.is_none())
            })
            .map(|(_, raw)| to_hex(raw))
            .collect()
    }

    /// The exact saved bytes and their display-order ID from the Rust wallet,
    /// topologically ordered so parent transactions always precede dependent
    /// child transactions (e.g. ZIP 320 TEX step 1 -> step 2).
    pub fn pending_submissions(&self) -> Vec<PendingSubmission> {
        let items: Vec<(TxId, &Vec<u8>)> = self.unmined_pending_txs().collect();
        if items.len() <= 1 {
            return items
                .into_iter()
                .map(|(txid, raw)| PendingSubmission {
                    txid: txid.to_string(),
                    hex: to_hex(raw),
                })
                .collect();
        }
        let id_set: BTreeSet<TxId> = items.iter().map(|(id, _)| *id).collect();
        let mut deps: BTreeMap<TxId, Vec<TxId>> = BTreeMap::new();
        for (id, raw) in &items {
            let mut parent_ids = Vec::new();
            let branch = self
                .txs
                .get(&to_hex(id.as_ref()))
                .and_then(|agg| agg.expiry_height)
                .map(|h| {
                    zcash_protocol::consensus::BranchId::for_height(
                        &self.network,
                        BlockHeight::from_u32(h.max(1)),
                    )
                })
                .unwrap_or_else(|| {
                    zcash_protocol::consensus::BranchId::for_height(
                        &self.network,
                        BlockHeight::from_u32(self.scanned_height.max(1)),
                    )
                });
            let mut slice = raw.as_slice();
            if let Ok(tx) = Transaction::read(&mut slice, branch) {
                if let Some(bundle) = tx.transparent_bundle() {
                    for vin in &bundle.vin {
                        let prev = TxId::from_bytes(*vin.prevout().hash());
                        if prev != *id && id_set.contains(&prev) {
                            parent_ids.push(prev);
                        }
                    }
                }
                if let Some(parts) = tx.pq_parts() {
                    for input in parts.inputs() {
                        let prev = TxId::from_bytes(*input.prevout().hash());
                        if prev != *id && id_set.contains(&prev) && !parent_ids.contains(&prev) {
                            parent_ids.push(prev);
                        }
                    }
                }
            }
            deps.insert(*id, parent_ids);
        }
        // Kahn / DFS topological emit: parents strictly before children.
        let mut emitted = BTreeSet::new();
        let mut ordered = Vec::with_capacity(items.len());
        let raw_by_id: BTreeMap<TxId, &Vec<u8>> = items.into_iter().collect();
        fn visit(
            id: TxId,
            deps: &BTreeMap<TxId, Vec<TxId>>,
            raw_by_id: &BTreeMap<TxId, &Vec<u8>>,
            emitted: &mut BTreeSet<TxId>,
            visiting: &mut BTreeSet<TxId>,
            ordered: &mut Vec<PendingSubmission>,
        ) {
            if emitted.contains(&id) || !visiting.insert(id) {
                return;
            }
            if let Some(parents) = deps.get(&id) {
                for &p in parents {
                    visit(p, deps, raw_by_id, emitted, visiting, ordered);
                }
            }
            visiting.remove(&id);
            if emitted.insert(id) {
                if let Some(raw) = raw_by_id.get(&id) {
                    ordered.push(PendingSubmission {
                        txid: id.to_string(),
                        hex: to_hex(raw),
                    });
                }
            }
        }
        let mut visiting = BTreeSet::new();
        for &id in raw_by_id.keys() {
            visit(
                id,
                &deps,
                &raw_by_id,
                &mut emitted,
                &mut visiting,
                &mut ordered,
            );
        }
        ordered
    }

    fn expired_unmined(&self, agg: &TxAgg) -> bool {
        agg.expired_unmined(self.scanned_height)
    }

    /// Return inputs reserved by our transactions that expired unmined, as
    /// SQLite wallets do. Otherwise a rejected or evicted send locks its notes
    /// forever. The history row stays and shows the transaction as expired.
    fn release_expired_spends(&mut self) {
        let scanned_height = self.scanned_height;
        let txs = &self.txs;
        self.pending_txs.retain(|id, _| {
            txs.get(&to_hex(id.as_ref())).is_some_and(|agg| {
                agg.mined_height.is_none_or(|height| {
                    (scanned_height.saturating_sub(height) as usize) <= HASH_KEEP
                })
            })
        });
        let expired: Vec<String> = self
            .txs
            .iter()
            .filter(|(_, agg)| self.expired_unmined(agg))
            .map(|(txid, _)| txid.clone())
            .collect();
        if expired.is_empty() {
            return;
        }
        // Spent on chain by another transaction: never spendable again.
        let mined_spent: BTreeSet<String> = self
            .notes
            .iter()
            .filter(|n| n.spent_height.is_some() && !n.nf.is_empty())
            .map(|n| n.nf.clone())
            .collect();
        for txid in expired {
            let id = Some(txid.as_str());
            for agg in self.txs.values_mut() {
                for receipt in agg.accounted_transparent_receipts.values_mut() {
                    if receipt.spent_in.as_ref().is_some_and(|spent| {
                        Some(spent.txid.as_str()) == id
                            && spent.height.is_none_or(|height| height == 0)
                    }) {
                        receipt.spent_in = None;
                    }
                }
            }
            for n in &mut self.notes {
                if n.spent_in.as_deref() == id && n.spent_height.is_none() {
                    n.spent = false;
                    n.spent_in = None;
                }
            }
            for n in &mut self.spend_notes {
                if n.spent_in.as_deref() == id && !mined_spent.contains(&n.nf) {
                    n.spent = false;
                    n.spent_in = None;
                }
            }
            for u in &mut self.utxos {
                if u.spent_in.as_deref() == id {
                    u.spent = false;
                    u.spent_in = None;
                }
            }
            if let Ok(tx) = Self::txid_from_hex(&txid) {
                self.pending_txs.remove(&tx);
            }
        }
    }

    pub fn abandon_unmined(&mut self, txid: &str) -> Result<bool> {
        // Public IDs use node/explorer display order; existing snapshots and
        // spend references keep wire order. Convert exactly once: a fallback
        // lookup of the public string could abandon a different transaction.
        let id = TxId::from_hex(txid.trim())
            .ok_or_else(|| EngineError::Message("txid must be 64 hexadecimal digits".into()))?;
        let wire = to_hex(id.as_ref());
        let txid = wire.as_str();
        let Some(agg) = self.txs.get(txid) else {
            return Ok(false);
        };
        if agg.mined_height.is_some()
            || self.txs.values().any(|agg| {
                agg.accounted_transparent_receipts.values().any(|receipt| {
                    receipt.spent_in.as_ref().is_some_and(|spent| {
                        spent.txid == txid && spent.height.is_some_and(|height| height > 0)
                    })
                })
            })
        {
            return Err(EngineError::Message(
                "cannot abandon a mined transaction".into(),
            ));
        }
        for n in &mut self.notes {
            if n.spent_in.as_deref() == Some(txid) {
                n.spent = false;
                n.spent_in = None;
                n.spent_height = None;
            }
        }
        for n in &mut self.spend_notes {
            if n.spent_in.as_deref() == Some(txid) {
                n.spent = false;
                n.spent_in = None;
            }
        }
        for u in &mut self.utxos {
            if u.spent_in.as_deref() == Some(txid) {
                u.spent = false;
                u.spent_in = None;
            }
        }
        for agg in self.txs.values_mut() {
            for receipt in agg.accounted_transparent_receipts.values_mut() {
                if receipt.spent_in.as_ref().map(|spent| spent.txid.as_str()) == Some(txid) {
                    receipt.spent_in = None;
                }
            }
        }
        if let Ok(id) = Self::txid_from_hex(txid) {
            self.pending_txs.remove(&id);
        }
        self.tx_scan_index = None;
        self.txs.remove(txid);
        Ok(true)
    }

    /// Delete one expired, unmined activity row.
    ///
    /// `abandon_unmined` remains the hardware-rollback primitive and can drop a
    /// still-pending send. This path is the activity control: confirmed and
    /// pending rows stay, and so does a payment whose output another saved
    /// payment spends.
    pub fn abandon_expired(&mut self, txid: &str) -> Result<bool> {
        let id = TxId::from_hex(txid.trim())
            .ok_or_else(|| EngineError::Message("invalid_txid".into()))?;
        let wire = to_hex(id.as_ref());
        let Some(agg) = self.txs.get(&wire) else {
            return Ok(false);
        };
        if agg.mined_height.is_some()
            || !self.expired_unmined(agg)
            || self.recorded_as_mined_spender(&wire)
        {
            return Err(EngineError::Message("history_remove_refused".into()));
        }
        if self.payment_output_spent_elsewhere(&wire) {
            return Err(EngineError::Message("history_remove_spent".into()));
        }
        self.abandon_unmined(&id.to_string())
    }

    fn recorded_as_mined_spender(&self, txid: &str) -> bool {
        self.txs.values().any(|agg| {
            agg.accounted_transparent_receipts.values().any(|receipt| {
                receipt.spent_in.as_ref().is_some_and(|spent| {
                    spent.txid == txid && spent.height.is_some_and(|height| height > 0)
                })
            })
        })
    }

    fn payment_output_spent_elsewhere(&self, txid: &str) -> bool {
        let spent_by_other = |created: &str, spender: Option<&str>| {
            created == txid && spender.is_some_and(|spender| spender != txid)
        };
        self.notes
            .iter()
            .any(|note| spent_by_other(&note.txid, note.spent_in.as_deref()))
            || self
                .spend_notes
                .iter()
                .any(|note| spent_by_other(&note.txid, note.spent_in.as_deref()))
            || self
                .utxos
                .iter()
                .any(|utxo| spent_by_other(&utxo.txid, utxo.spent_in.as_deref()))
            || self.txs.get(txid).is_some_and(|agg| {
                agg.accounted_transparent_receipts.values().any(|receipt| {
                    receipt
                        .spent_in
                        .as_ref()
                        .is_some_and(|spent| spent.txid != txid)
                })
            })
    }

    pub(crate) fn prior_metadata(&self) -> Result<Option<BlockMetadata>> {
        let Some(p) = &self.prior else {
            return Ok(None);
        };
        let hash_bytes = from_hex(&p.hash).map_err(EngineError::Message)?;
        if hash_bytes.len() != 32 {
            return Err(EngineError::Message("prior hash must be 32 bytes".into()));
        }
        let mut hash = [0u8; 32];
        hash.copy_from_slice(&hash_bytes);
        Ok(Some(BlockMetadata::from_parts(
            BlockHeight::from_u32(p.height),
            BlockHash(hash),
            Some(p.sapling_tree_size),
            Some(p.orchard_tree_size),
            Some(p.ironwood_tree_size),
        )))
    }

    pub(crate) fn make_prior(
        height: u32,
        hash: BlockHash,
        sapling: u32,
        orchard: u32,
        ironwood: u32,
    ) -> PriorMeta {
        PriorMeta {
            height,
            hash: to_hex(&hash.0),
            sapling_tree_size: sapling,
            orchard_tree_size: orchard,
            ironwood_tree_size: ironwood,
        }
    }

    pub(crate) fn push_spend_note(
        &mut self,
        pool: ShieldedPool,
        txid: &str,
        output_index: u16,
        position: Position,
        mined_height: u32,
        scope: Option<Scope>,
        note: &OrchardNote,
        nf: Option<&OrchardNullifier>,
        is_change: bool,
    ) -> Result<()> {
        let id = self.next_note_id;
        self.next_note_id = self.next_note_id.saturating_add(1);
        let pool_s = match pool {
            ShieldedPool::Ironwood => "ironwood",
            ShieldedPool::Sapling => "sapling",
            _ => "orchard",
        };
        self.spend_notes.push(StoredNote {
            id,
            pool: pool_s.into(),
            txid: txid.into(),
            output_index,
            position: u64::from(position),
            mined_height,
            scope: match scope {
                Some(Scope::Internal) => 1,
                _ => 0,
            },
            recipient: to_hex(&note.recipient().to_raw_address_bytes()),
            value_zat: note.value().inner(),
            rho: to_hex(&note.rho().to_bytes()),
            rseed: to_hex(note.rseed().as_bytes()),
            version: match note.version() {
                NoteVersion::V3 => 3,
                NoteVersion::V2 => 2,
            },
            nf: nf.map(|n| to_hex(&n.to_bytes())).unwrap_or_default(),
            is_change,
            spent: false,
            spent_in: None,
        });
        Ok(())
    }

    /// Record a spend the scanned chain mined. It replaces any reservation
    /// by one of our unmined transactions: when that one expires, releasing
    /// its inputs must not make this note spendable again.
    pub(crate) fn mark_spend_nf(&mut self, nf_hex: &str, spent_in: Option<&str>) {
        for n in &mut self.spend_notes {
            if n.nf == nf_hex {
                n.spent = true;
                if let Some(spent_in) = spent_in {
                    n.spent_in = Some(spent_in.to_string());
                }
            }
        }
    }

    /// Snapshots written before [`Self::mark_spend_nf`] kept the reserving
    /// transaction, so an expiry could release a note the chain had spent.
    fn reconcile_mined_spends(&mut self) {
        let mined: BTreeMap<String, Option<String>> = self
            .notes
            .iter()
            .filter(|n| n.spent_height.is_some() && !n.nf.is_empty())
            .map(|n| (n.nf.clone(), n.spent_in.clone()))
            .collect();
        if mined.is_empty() {
            return;
        }
        for n in &mut self.spend_notes {
            if let Some(spender) = mined.get(&n.nf) {
                n.spent = true;
                if spender.is_some() {
                    n.spent_in = spender.clone();
                }
            }
        }
    }

    fn ensure_offload(&mut self) -> bool {
        if self.offload.is_some() {
            return true;
        }
        let s = root_range(&self.sapling_roots);
        let o = root_range(&self.orchard_roots);
        let i = root_range(&self.ironwood_roots);
        if s.1 + o.1 + i.1 == 0 {
            return false;
        }
        let mut off = Offload::new(0, 0, 0, OffloadOutput::EncodedLeaves);
        off.sapling.roots_available(s.0, s.1);
        off.orchard.roots_available(o.0, o.1);
        off.ironwood.roots_available(i.0, i.1);
        self.offload = Some(off);
        true
    }

    pub(crate) fn append_sapling(
        &mut self,
        height: u32,
        commitments: &[(sapling::Node, Retention<BlockHeight>)],
    ) -> Result<()> {
        let defer = !self.sinsemilla_live || self.live_pools & SAPLING_LIVE == 0;
        if defer && self.ensure_offload() {
            let off = self.offload.as_mut().expect("just ensured");
            off.sapling.feed(self.sapling_next, commitments, height);
            self.sapling_next = self.sapling_next.saturating_add(commitments.len() as u64);
            self.sapling_leaves
                .extend(off.sapling.drain_kept().into_iter().map(kept_to_tree_leaf));
            return Ok(());
        }
        Self::append_sapling_into(
            &mut self.sapling_tree,
            &mut self.sapling_leaves,
            &mut self.sapling_next,
            height,
            commitments,
            defer,
        )
    }

    pub(crate) fn append_orchard(
        &mut self,
        height: u32,
        commitments: &[(MerkleHashOrchard, Retention<BlockHeight>)],
    ) -> Result<()> {
        let defer = !self.sinsemilla_live || self.live_pools & ORCHARD_LIVE == 0;
        if defer && self.ensure_offload() {
            let off = self.offload.as_mut().expect("just ensured");
            off.orchard.feed(self.orchard_next, commitments, height);
            self.orchard_next = self.orchard_next.saturating_add(commitments.len() as u64);
            self.orchard_leaves
                .extend(off.orchard.drain_kept().into_iter().map(kept_to_tree_leaf));
            return Ok(());
        }
        Self::append_orchard_into(
            &mut self.orchard_tree,
            &mut self.orchard_leaves,
            &mut self.orchard_next,
            height,
            commitments,
            defer,
        )
    }

    pub(crate) fn append_ironwood(
        &mut self,
        height: u32,
        commitments: &[(MerkleHashOrchard, Retention<BlockHeight>)],
    ) -> Result<()> {
        let defer = !self.sinsemilla_live || self.live_pools & IRONWOOD_LIVE == 0;
        if defer && self.ensure_offload() {
            let off = self.offload.as_mut().expect("just ensured");
            off.ironwood.feed(self.ironwood_next, commitments, height);
            self.ironwood_next = self.ironwood_next.saturating_add(commitments.len() as u64);
            self.ironwood_leaves
                .extend(off.ironwood.drain_kept().into_iter().map(kept_to_tree_leaf));
            return Ok(());
        }
        Self::append_orchard_into(
            &mut self.ironwood_tree,
            &mut self.ironwood_leaves,
            &mut self.ironwood_next,
            height,
            commitments,
            defer,
        )
    }

    /// Drop the witness mark on a compact output the wallet does not own.
    /// A checkpoint boundary at that position stays, and an owned note is not passed here.
    pub(crate) fn release_temporary_mark(&mut self, pool: &str, position: u64) -> Result<()> {
        let live = self.sinsemilla_live
            && match pool {
                "sapling" => self.live_pools & SAPLING_LIVE != 0,
                "orchard" => self.live_pools & ORCHARD_LIVE != 0,
                "ironwood" => self.live_pools & IRONWOOD_LIVE != 0,
                _ => return Err(EngineError::Message("compact output".into())),
            };
        let found = {
            let leaves = match pool {
                "sapling" => &self.sapling_leaves,
                "orchard" => &self.orchard_leaves,
                "ironwood" => &self.ironwood_leaves,
                _ => return Err(EngineError::Message("compact output".into())),
            };
            retained_nonempty_leaf(leaves, position)
        };
        let (checkpoint, index) = match found {
            RetainedLeaf::Unmarked => return Ok(()),
            RetainedLeaf::Missing => {
                // A root-covered pool keeps the open shard in the offload buffer
                // until the shard completes. The leaf vec does not have it yet.
                if let Some(offload) = self.offload.as_mut() {
                    offload.release_mark(pool, position);
                }
                return Ok(());
            }
            RetainedLeaf::Marked { checkpoint, index } => (checkpoint, index),
        };
        if live {
            let at = Position::from(position);
            let removed = match pool {
                "sapling" => self.sapling_tree.remove_mark(at, Some(&checkpoint)),
                "orchard" => self.orchard_tree.remove_mark(at, Some(&checkpoint)),
                "ironwood" => self.ironwood_tree.remove_mark(at, Some(&checkpoint)),
                _ => return Err(EngineError::Message("compact output".into())),
            };
            removed.map_err(|err| EngineError::Message(format!("commitment tree: {err}")))?;
        }
        let leaves = match pool {
            "sapling" => &mut self.sapling_leaves,
            "orchard" => &mut self.orchard_leaves,
            "ironwood" => &mut self.ironwood_leaves,
            _ => return Err(EngineError::Message("compact output".into())),
        };
        leaves[index].kind &= !1;
        Ok(())
    }

    fn append_sapling_into(
        tree: &mut SaplingTree,
        leaves: &mut Vec<TreeLeaf>,
        next: &mut u64,
        height: u32,
        commitments: &[(sapling::Node, Retention<BlockHeight>)],
        defer: bool,
    ) -> Result<()> {
        if !commitments.is_empty() {
            if !defer {
                tree.batch_insert(Position::from(*next), commitments.iter().cloned())
                    .map_err(|e| EngineError::Message(format!("sapling tree: {e}")))?;
            }
            for (h, r) in commitments {
                leaves.push(leaf_from_ret(&h.to_bytes(), r, height, *next));
                *next = next.saturating_add(1);
            }
        }
        if should_checkpoint(leaves, height, commitments.is_empty()) {
            if !defer {
                // An omitted unused pool may not have its scanned prefix yet.
                // Never substitute a future seeded shard for that prefix.
                checkpoint_tree_at_size(tree, BlockHeight::from_u32(height), *next)?;
            }
            if commitments.is_empty() {
                leaves.push(TreeLeaf {
                    hash: LeafHash::empty(),
                    kind: 2,
                    height,
                    position: *next,
                });
            }
        }
        Ok(())
    }

    fn append_orchard_into(
        tree: &mut OrchardTree,
        leaves: &mut Vec<TreeLeaf>,
        next: &mut u64,
        height: u32,
        commitments: &[(MerkleHashOrchard, Retention<BlockHeight>)],
        defer: bool,
    ) -> Result<()> {
        if !commitments.is_empty() {
            if !defer {
                tree.batch_insert(Position::from(*next), commitments.iter().cloned())
                    .map_err(|e| EngineError::Message(format!("orchard tree: {e}")))?;
            }
            for (h, r) in commitments {
                leaves.push(leaf_from_ret(&h.to_bytes(), r, height, *next));
                *next = next.saturating_add(1);
            }
        }
        if should_checkpoint(leaves, height, commitments.is_empty()) {
            if !defer {
                checkpoint_tree_at_size(tree, BlockHeight::from_u32(height), *next)?;
            }
            if commitments.is_empty() {
                leaves.push(TreeLeaf {
                    hash: LeafHash::empty(),
                    kind: 2,
                    height,
                    position: *next,
                });
            }
        }
        Ok(())
    }

    pub fn rebuild_trees(&mut self) -> Result<()> {
        self.ensure_scan_healthy()?;
        let result = self.rebuild_trees_inner();
        self.finish_scan_update(result)
    }

    fn rebuild_trees_inner(&mut self) -> Result<()> {
        self.invalidate_live_trees();
        self.assert_consistent_leaf_hashes()?;
        let sap_next = self.sapling_next;
        let orch_next = self.orchard_next;
        let iron_next = self.ironwood_next;
        let sap_sparse = offload::is_sparse_leaves(
            hashed_leaf_count(&self.sapling_leaves),
            self.sapling_base,
            sap_next,
        );
        let orch_sparse = offload::is_sparse_leaves(
            hashed_leaf_count(&self.orchard_leaves),
            self.orchard_base,
            orch_next,
        );
        let iron_sparse = offload::is_sparse_leaves(
            hashed_leaf_count(&self.ironwood_leaves),
            self.ironwood_base,
            iron_next,
        );
        let selective_scan = sap_sparse || orch_sparse || iron_sparse;
        let built_pools = self.used_pools();
        let sap_used = built_pools & SAPLING_LIVE != 0;
        let orch_used = built_pools & ORCHARD_LIVE != 0;
        let iron_used = built_pools & IRONWOOD_LIVE != 0;
        self.sapling_tree = empty_sapling_tree();
        self.orchard_tree = empty_orchard_tree();
        self.ironwood_tree = empty_orchard_tree();
        let sap_boundaries = self.recent_boundaries("sapling");
        let orch_boundaries = self.recent_boundaries("orchard");
        let iron_boundaries = self.recent_boundaries("ironwood");
        let sap_skip = shards_to_hash_retained(
            &self.sapling_leaves,
            self.sapling_roots.len() as u64,
            sap_used,
            &sap_boundaries,
        );
        let orch_skip = shards_to_hash_retained(
            &self.orchard_leaves,
            self.orchard_roots.len() as u64,
            orch_used,
            &orch_boundaries,
        );
        let iron_skip = shards_to_hash_retained(
            &self.ironwood_leaves,
            self.ironwood_roots.len() as u64,
            iron_used,
            &iron_boundaries,
        );
        put_pool_roots(
            &mut self.sapling_tree,
            &self.sapling_roots,
            0,
            SAPLING_SHARD_HEIGHT,
            &sap_skip,
        )?;
        put_pool_roots(
            &mut self.orchard_tree,
            &self.orchard_roots,
            0,
            ORCHARD_SHARD_HEIGHT,
            &orch_skip,
        )?;
        put_pool_roots(
            &mut self.ironwood_tree,
            &self.ironwood_roots,
            0,
            ORCHARD_SHARD_HEIGHT,
            &iron_skip,
        )?;
        if selective_scan {
            if sap_used {
                replay_selective_scan(
                    &mut self.sapling_tree,
                    &self.sapling_leaves,
                    |leaf| retained_boundary_leaf(leaf, sapling_from_leaf, &sap_boundaries),
                    self.sapling_base,
                    self.sapling_roots.len() as u64,
                    self.scanned_height,
                    true,
                )?;
            }
            if orch_used {
                replay_selective_scan(
                    &mut self.orchard_tree,
                    &self.orchard_leaves,
                    |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &orch_boundaries),
                    self.orchard_base,
                    self.orchard_roots.len() as u64,
                    self.scanned_height,
                    true,
                )?;
            }
            if iron_used {
                replay_selective_scan(
                    &mut self.ironwood_tree,
                    &self.ironwood_leaves,
                    |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &iron_boundaries),
                    self.ironwood_base,
                    self.ironwood_roots.len() as u64,
                    self.scanned_height,
                    true,
                )?;
            }
        }
        if let Some(bt) = self.birthday_trees.clone() {
            self.install_frontiers(&bt)?;
        }
        if selective_scan {
            if sap_used {
                replay_selective_scan(
                    &mut self.sapling_tree,
                    &self.sapling_leaves,
                    |leaf| retained_boundary_leaf(leaf, sapling_from_leaf, &sap_boundaries),
                    self.sapling_base,
                    self.sapling_roots.len() as u64,
                    self.scanned_height,
                    false,
                )?;
            }
            if orch_used {
                replay_selective_scan(
                    &mut self.orchard_tree,
                    &self.orchard_leaves,
                    |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &orch_boundaries),
                    self.orchard_base,
                    self.orchard_roots.len() as u64,
                    self.scanned_height,
                    false,
                )?;
            }
            if iron_used {
                replay_selective_scan(
                    &mut self.ironwood_tree,
                    &self.ironwood_leaves,
                    |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &iron_boundaries),
                    self.ironwood_base,
                    self.ironwood_roots.len() as u64,
                    self.scanned_height,
                    false,
                )?;
            }
            self.sapling_next = sap_next;
            self.orchard_next = orch_next;
            self.ironwood_next = iron_next;
            if sap_used {
                verify_marked_shard_roots(
                    &self.sapling_tree,
                    &self.sapling_roots,
                    &self.sapling_leaves,
                    "sapling",
                    sap_next,
                )?;
            }
            if orch_used {
                verify_marked_shard_roots(
                    &self.orchard_tree,
                    &self.orchard_roots,
                    &self.orchard_leaves,
                    "orchard",
                    orch_next,
                )?;
            }
            if iron_used {
                verify_marked_shard_roots(
                    &self.ironwood_tree,
                    &self.ironwood_roots,
                    &self.ironwood_leaves,
                    "ironwood",
                    iron_next,
                )?;
            }
        } else {
            let keep_from = offload::keep_from_height(self.scanned_height);
            if sap_used {
                replay_tree(
                    &mut self.sapling_tree,
                    &self.sapling_leaves,
                    |leaf| retained_boundary_leaf(leaf, sapling_from_leaf, &sap_boundaries),
                    "sapling",
                    self.sapling_base,
                    keep_from,
                )?;
            }
            if orch_used {
                replay_tree(
                    &mut self.orchard_tree,
                    &self.orchard_leaves,
                    |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &orch_boundaries),
                    "orchard",
                    self.orchard_base,
                    keep_from,
                )?;
            }
            if iron_used {
                replay_tree(
                    &mut self.ironwood_tree,
                    &self.ironwood_leaves,
                    |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &iron_boundaries),
                    "ironwood",
                    self.ironwood_base,
                    keep_from,
                )?;
            }
            self.sapling_next = self.sapling_base + hashed_leaf_count(&self.sapling_leaves);
            self.orchard_next = self.orchard_base + hashed_leaf_count(&self.orchard_leaves);
            self.ironwood_next = self.ironwood_base + hashed_leaf_count(&self.ironwood_leaves);
        }
        self.checkpoint_live_trees()?;
        self.live_pools = built_pools;
        self.sinsemilla_live = true;
        Ok(())
    }

    /// After a cold/rescan apply: flush selective shard scanning, hash kept shards once.
    /// No-op when incremental catch-up already hashed live.
    ///
    /// Reload (`from_snapshot` skips shardtree replay) must **not** rehash every
    /// completed unmarked shard. Seeded `GetSubtreeRoots` already sit in the cap.
    /// Finalize hashes the open tip shard plus any shard with a marked (note) leaf
    /// so spends keep witnesses. Balance is note-derived and does not wait for this.
    pub fn finalize_scan_trees(&mut self) -> Result<()> {
        self.finalize_scan_trees_ticking(|_| {})
    }

    pub fn finalize_scan_trees_ticking(
        &mut self,
        tick: impl FnMut(TreeFinalizeTick),
    ) -> Result<()> {
        self.ensure_scan_healthy()?;
        let result = self.finalize_scan_trees_inner(tick);
        self.finish_scan_update(result)
    }

    fn finalize_scan_trees_inner(&mut self, mut tick: impl FnMut(TreeFinalizeTick)) -> Result<()> {
        if let Some(mut off) = self.offload.take() {
            off.flush();
            self.sapling_leaves
                .extend(off.sapling.drain_kept().into_iter().map(kept_to_tree_leaf));
            self.orchard_leaves
                .extend(off.orchard.drain_kept().into_iter().map(kept_to_tree_leaf));
            self.ironwood_leaves
                .extend(off.ironwood.drain_kept().into_iter().map(kept_to_tree_leaf));
        }
        self.prune_settled_shards();
        self.assert_consistent_leaf_hashes()?;
        // A newly needed pool (for example Ironwood from NU6.3 on) was left
        // unbuilt by the previous finalize.
        if self.sinsemilla_live && self.used_pools() & !self.live_pools != 0 {
            self.invalidate_live_trees();
        }
        if self.sinsemilla_live {
            self.recompute_pool_fields();
            tick(TreeFinalizeTick {
                done: true,
                hashed: 0,
                total: 0,
                message: "trees already live".into(),
            });
            return Ok(());
        }
        self.repair_tree_cursors();
        let sap_sparse = offload::is_sparse_leaves(
            hashed_leaf_count(&self.sapling_leaves),
            self.sapling_base,
            self.sapling_next,
        );
        let orch_sparse = offload::is_sparse_leaves(
            hashed_leaf_count(&self.orchard_leaves),
            self.orchard_base,
            self.orchard_next,
        );
        let iron_sparse = offload::is_sparse_leaves(
            hashed_leaf_count(&self.ironwood_leaves),
            self.ironwood_base,
            self.ironwood_next,
        );
        let selective_scan = sap_sparse || orch_sparse || iron_sparse;
        if selective_scan {
            // Sparse catch-up: seed GetSubtreeRoots caps (or empty) and hash only
            // note-bearing + open shards. Never replay unused sapling/ironwood or
            // walk every leaf because completed==0.
            tick(TreeFinalizeTick {
                done: false,
                hashed: 0,
                total: 1,
                message: "seeding subtree roots".into(),
            });
            self.seed_tree_caps()?;
            self.hash_incomplete_shards_ticking(&mut tick)?;
            self.checkpoint_live_trees()?;
            self.live_pools = self.used_pools();
            self.sinsemilla_live = true;
        } else {
            tick(TreeFinalizeTick {
                done: false,
                hashed: 0,
                total: 1,
                message: "rebuilding commitment trees".into(),
            });
            self.rebuild_trees()?;
        }
        self.recompute_pool_fields();
        tick(TreeFinalizeTick {
            done: true,
            hashed: 1,
            total: 1,
            message: "commitment trees ready".into(),
        });
        Ok(())
    }

    fn seed_tree_caps(&mut self) -> Result<()> {
        let sap_used = self.pool_needed("sapling");
        let orch_used = self.pool_needed("orchard");
        let iron_used = self.pool_needed("ironwood");
        let sap_boundaries = self.recent_boundaries("sapling");
        let orch_boundaries = self.recent_boundaries("orchard");
        let iron_boundaries = self.recent_boundaries("ironwood");
        let sap_skip = shards_to_hash_retained(
            &self.sapling_leaves,
            self.sapling_roots.len() as u64,
            sap_used,
            &sap_boundaries,
        );
        let orch_skip = shards_to_hash_retained(
            &self.orchard_leaves,
            self.orchard_roots.len() as u64,
            orch_used,
            &orch_boundaries,
        );
        let iron_skip = shards_to_hash_retained(
            &self.ironwood_leaves,
            self.ironwood_roots.len() as u64,
            iron_used,
            &iron_boundaries,
        );
        self.sapling_tree = empty_sapling_tree();
        self.orchard_tree = empty_orchard_tree();
        self.ironwood_tree = empty_orchard_tree();
        put_pool_roots(
            &mut self.sapling_tree,
            &self.sapling_roots,
            0,
            SAPLING_SHARD_HEIGHT,
            &sap_skip,
        )?;
        put_pool_roots(
            &mut self.orchard_tree,
            &self.orchard_roots,
            0,
            ORCHARD_SHARD_HEIGHT,
            &orch_skip,
        )?;
        put_pool_roots(
            &mut self.ironwood_tree,
            &self.ironwood_roots,
            0,
            ORCHARD_SHARD_HEIGHT,
            &iron_skip,
        )?;
        if let Some(bt) = self.birthday_trees.clone() {
            self.install_frontiers(&bt)?;
        }
        Ok(())
    }

    fn checkpoint_live_trees(&mut self) -> Result<()> {
        let floor = u32::from(offload::keep_from_height(self.scanned_height));
        for (used, size, pool) in [
            (self.pool_needed("sapling"), self.sapling_next, "sapling"),
            (self.pool_needed("orchard"), self.orchard_next, "orchard"),
            (self.pool_needed("ironwood"), self.ironwood_next, "ironwood"),
        ] {
            // Finalize intentionally omits unused nonempty pools. A later first
            // receipt requests their rebuild before they can supply witnesses.
            if !used && size > 0 {
                continue;
            }
            let mut checkpoints: Vec<_> = self
                .tree_sizes
                .iter()
                .filter(|m| m.height >= floor && m.height < self.scanned_height)
                .map(|m| {
                    (
                        BlockHeight::from_u32(m.height),
                        match pool {
                            "sapling" => m.sapling,
                            "orchard" => m.orchard,
                            _ => m.ironwood,
                        },
                    )
                })
                .collect();
            checkpoints.push((BlockHeight::from_u32(self.scanned_height), size));
            match pool {
                "sapling" => checkpoint_recent_prefixes(&mut self.sapling_tree, &checkpoints)?,
                "orchard" => checkpoint_recent_prefixes(&mut self.orchard_tree, &checkpoints)?,
                _ => checkpoint_recent_prefixes(&mut self.ironwood_tree, &checkpoints)?,
            }
        }
        Ok(())
    }

    fn hash_incomplete_shards_ticking(
        &mut self,
        tick: &mut impl FnMut(TreeFinalizeTick),
    ) -> Result<()> {
        let keep_from = offload::keep_from_height(self.scanned_height);
        let sap_used = self.pool_needed("sapling");
        let orch_used = self.pool_needed("orchard");
        let iron_used = self.pool_needed("ironwood");
        let sap_boundaries = self.recent_boundaries("sapling");
        let orch_boundaries = self.recent_boundaries("orchard");
        let iron_boundaries = self.recent_boundaries("ironwood");
        let sap_shards = shards_to_hash_retained(
            &self.sapling_leaves,
            self.sapling_roots.len() as u64,
            sap_used,
            &sap_boundaries,
        );
        let orch_shards = shards_to_hash_retained(
            &self.orchard_leaves,
            self.orchard_roots.len() as u64,
            orch_used,
            &orch_boundaries,
        );
        let iron_shards = shards_to_hash_retained(
            &self.ironwood_leaves,
            self.ironwood_roots.len() as u64,
            iron_used,
            &iron_boundaries,
        );
        let total = count_leaves_in_shards(&self.sapling_leaves, &sap_shards)
            .saturating_add(count_leaves_in_shards(&self.orchard_leaves, &orch_shards))
            .saturating_add(count_leaves_in_shards(&self.ironwood_leaves, &iron_shards))
            .max(1);
        let mut hashed = 0u64;
        tick(TreeFinalizeTick {
            done: false,
            hashed,
            total,
            message: if orch_used && !sap_used && !iron_used {
                "hashing orchard commitment trees".into()
            } else {
                "hashing commitment trees".into()
            },
        });
        if sap_used {
            hash_incomplete_pool(
                &mut self.sapling_tree,
                &self.sapling_leaves,
                |leaf| retained_boundary_leaf(leaf, sapling_from_leaf, &sap_boundaries),
                &sap_shards,
                keep_from,
                "sapling",
                self.sapling_base,
                &mut hashed,
                total,
                tick,
            )?;
        }
        if orch_used {
            hash_incomplete_pool(
                &mut self.orchard_tree,
                &self.orchard_leaves,
                |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &orch_boundaries),
                &orch_shards,
                keep_from,
                "orchard",
                self.orchard_base,
                &mut hashed,
                total,
                tick,
            )?;
        }
        if iron_used {
            hash_incomplete_pool(
                &mut self.ironwood_tree,
                &self.ironwood_leaves,
                |leaf| retained_boundary_leaf(leaf, orchard_from_leaf, &iron_boundaries),
                &iron_shards,
                keep_from,
                "ironwood",
                self.ironwood_base,
                &mut hashed,
                total,
                tick,
            )?;
        }
        Ok(())
    }

    /// Import the exact birthday-1 GetTreeState. Transport authentication belongs
    /// to the application; height, network and frontier decoding stay in Rust.
    pub fn apply_tree_state_json(&mut self, json: &str) -> Result<()> {
        self.ensure_scan_healthy()?;
        let bt = self.parse_birthday_trees(json)?;
        if self.birthday_trees.as_ref() == Some(&bt) {
            return Ok(());
        }
        if self.scanned_height >= self.birthday || self.birthday_trees.is_some() {
            return Err(EngineError::Message(
                "birthday tree state cannot replace scanned commitment trees".into(),
            ));
        }
        let result = self.apply_tree_state_inner(bt);
        self.finish_scan_update(result)
    }

    fn parse_birthday_trees(&self, json: &str) -> Result<BirthdayTrees> {
        let v: serde_json::Value = serde_json::from_str(json)
            .map_err(|e| EngineError::Message(format!("tree state json: {e}")))?;
        let height = v
            .get("height")
            .and_then(|x| x.as_u64())
            .and_then(|h| u32::try_from(h).ok())
            .ok_or_else(|| EngineError::Message("invalid birthday tree state height".into()))?;
        if height != self.birthday.saturating_sub(1) {
            return Err(EngineError::Message(
                "tree state must precede the wallet birthday".into(),
            ));
        }
        if let Some(network) = v.get("network") {
            let network = match network.as_str() {
                Some("main") => Some(Network::Mainnet),
                Some("test") => Some(Network::Testnet),
                Some(name) => Network::parse(name),
                None => None,
            };
            if network != Some(self.network) {
                return Err(EngineError::Message(
                    "birthday tree state network mismatch".into(),
                ));
            }
        }
        let str_field = |k: &str, alt: &str| -> Result<String> {
            match v.get(k).or_else(|| v.get(alt)) {
                None => Ok(String::new()),
                Some(value) => value
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| EngineError::Message(format!("invalid tree state {k}"))),
            }
        };
        Ok(BirthdayTrees {
            height,
            hash: str_field("hash", "hash")?,
            sapling: str_field("saplingTree", "sapling_tree")?,
            orchard: str_field("orchardTree", "orchard_tree")?,
            ironwood: str_field("ironwoodTree", "ironwood_tree")?,
        })
    }

    fn apply_tree_state_inner(&mut self, bt: BirthdayTrees) -> Result<()> {
        self.install_frontiers(&bt)?;
        self.birthday_trees = Some(bt);
        self.trees_ready = true;
        Ok(())
    }

    fn birthday_chain_state(bt: &BirthdayTrees) -> Result<ChainState> {
        let ts = TreeState {
            network: String::new(),
            height: u64::from(bt.height),
            hash: bt.hash.clone(),
            time: 0,
            sapling_tree: bt.sapling.clone(),
            orchard_tree: bt.orchard.clone(),
            ironwood_tree: bt.ironwood.clone(),
        };
        ts.to_chain_state()
            .map_err(|e| EngineError::Message(format!("tree state: {e}")))
    }

    fn restore_birthday_hash(&mut self) -> Result<()> {
        let Some(bt) = &self.birthday_trees else {
            if self.birthday > 1 && self.scanned_height < self.birthday && self.trees_ready {
                return Err(EngineError::Message(
                    "cold snapshot is missing birthday tree state".into(),
                ));
            }
            return Ok(());
        };
        if bt.height != self.birthday.saturating_sub(1) {
            return Err(EngineError::Message(
                "snapshot birthday tree height mismatch".into(),
            ));
        }
        let state = Self::birthday_chain_state(bt)?;
        let hash = to_hex(&state.block_hash().0);
        if self
            .block_hashes
            .get(&bt.height)
            .is_some_and(|stored| stored != &hash)
        {
            return Err(EngineError::Message(
                "snapshot birthday tree hash mismatch".into(),
            ));
        }
        // Older cold snapshots saved the frontier without its hash map entry.
        // Add only that evidence; leave identities, balances and scan history.
        if self.scanned_height < self.birthday {
            self.block_hashes.insert(bt.height, hash);
        }
        Ok(())
    }

    fn install_frontiers(&mut self, bt: &BirthdayTrees) -> Result<()> {
        let state = Self::birthday_chain_state(bt)?;
        let h = state.block_height();
        let sap = state.final_sapling_tree();
        self.sapling_tree
            .insert_frontier(
                sap.clone(),
                Retention::Checkpoint {
                    id: h,
                    marking: Marking::Reference,
                },
            )
            .map_err(|e| EngineError::Message(format!("sapling frontier: {e}")))?;
        let orch = state.final_orchard_tree();
        self.orchard_tree
            .insert_frontier(
                orch.clone(),
                Retention::Checkpoint {
                    id: h,
                    marking: Marking::Reference,
                },
            )
            .map_err(|e| EngineError::Message(format!("orchard frontier: {e}")))?;
        let iron = state.final_ironwood_tree();
        self.ironwood_tree
            .insert_frontier(
                iron.clone(),
                Retention::Checkpoint {
                    id: h,
                    marking: Marking::Reference,
                },
            )
            .map_err(|e| EngineError::Message(format!("ironwood frontier: {e}")))?;
        if self.should_adopt_frontier_sizes() {
            self.sapling_base = sap.tree_size();
            self.sapling_next = self.sapling_base;
            self.orchard_base = orch.tree_size();
            self.orchard_next = self.orchard_base;
            self.ironwood_base = iron.tree_size();
            self.ironwood_next = self.ironwood_base;
        }
        // Bind the first compact block's prev_hash to the decoded frontier's
        // block hash. TreeState uses display order; ChainState owns conversion.
        self.block_hashes
            .insert(bt.height, to_hex(&state.block_hash().0));
        Ok(())
    }

    /// Import `{roots:[{completingHeight,rootHash}]}` for sapling|orchard|ironwood.
    pub fn apply_subtree_roots_json(&mut self, protocol: &str, json: &str) -> Result<u32> {
        self.ensure_scan_healthy()?;
        let result = self.apply_subtree_roots_json_inner(protocol, json);
        self.finish_scan_update(result)
    }

    fn apply_subtree_roots_json_inner(&mut self, protocol: &str, json: &str) -> Result<u32> {
        let v: serde_json::Value = serde_json::from_str(json)
            .map_err(|e| EngineError::Message(format!("subtree roots json: {e}")))?;
        let arr = v
            .get("roots")
            .and_then(|x| x.as_array())
            .ok_or_else(|| EngineError::Message("roots array required".into()))?;
        let mut roots = Vec::with_capacity(arr.len());
        for item in arr {
            let height = item
                .get("completingHeight")
                .or_else(|| item.get("completing_height"))
                .and_then(|x| x.as_u64())
                .unwrap_or(0);
            let hash = item
                .get("rootHash")
                .or_else(|| item.get("root_hash"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            if hash.is_empty() {
                continue;
            }
            roots.push(StoredSubtreeRoot {
                completing_height: height,
                root_hash: hash,
            });
        }
        let start = v
            .get("startIndex")
            .or_else(|| v.get("start_index"))
            .and_then(|x| x.as_u64())
            .unwrap_or(0) as usize;
        let n = roots.len() as u32;
        if n == 0 {
            return Ok(0);
        }
        let end = start as u64 + u64::from(n);
        let place = |stored: &mut Vec<StoredSubtreeRoot>, roots: Vec<StoredSubtreeRoot>| {
            stored.truncate(start);
            stored.resize(start, StoredSubtreeRoot::placeholder());
            stored.extend(roots);
        };
        match protocol {
            "sapling" => {
                put_pool_roots(
                    &mut self.sapling_tree,
                    &roots,
                    start as u64,
                    SAPLING_SHARD_HEIGHT,
                    &shards_with_hashed_leaves(&self.sapling_leaves),
                )?;
                place(&mut self.sapling_roots, roots);
                if let Some(off) = self.offload.as_mut() {
                    off.sapling.roots_available(start as u64, end);
                }
            }
            "orchard" => {
                put_pool_roots(
                    &mut self.orchard_tree,
                    &roots,
                    start as u64,
                    ORCHARD_SHARD_HEIGHT,
                    &shards_with_hashed_leaves(&self.orchard_leaves),
                )?;
                place(&mut self.orchard_roots, roots);
                if let Some(off) = self.offload.as_mut() {
                    off.orchard.roots_available(start as u64, end);
                }
            }
            "ironwood" => {
                put_pool_roots(
                    &mut self.ironwood_tree,
                    &roots,
                    start as u64,
                    ORCHARD_SHARD_HEIGHT,
                    &shards_with_hashed_leaves(&self.ironwood_leaves),
                )?;
                place(&mut self.ironwood_roots, roots);
                if let Some(off) = self.offload.as_mut() {
                    off.ironwood.roots_available(start as u64, end);
                }
            }
            other => {
                return Err(EngineError::Message(format!(
                    "unknown shielded protocol {other}"
                )))
            }
        }
        self.prune_settled_shards();
        Ok(n)
    }

    pub(crate) fn decode_spend_note(n: &StoredNote) -> Result<OrchardNote> {
        let rec = bytes32_n(&n.recipient, 43)?;
        let mut rec43 = [0u8; 43];
        rec43.copy_from_slice(&rec);
        let recipient = Option::from(OrchardAddress::from_raw_address_bytes(&rec43))
            .ok_or_else(|| EngineError::Message("orchard address".into()))?;
        let rho_b = bytes32(&n.rho)?;
        let rho = Option::from(Rho::from_bytes(&rho_b))
            .ok_or_else(|| EngineError::Message("rho".into()))?;
        let rseed_b = bytes32(&n.rseed)?;
        let rseed = Option::from(RandomSeed::from_bytes(rseed_b, &rho))
            .ok_or_else(|| EngineError::Message("rseed".into()))?;
        let version = if n.version == 3 {
            NoteVersion::V3
        } else {
            NoteVersion::V2
        };
        Option::from(OrchardNote::from_parts(
            recipient,
            NoteValue::from_raw(n.value_zat),
            rho,
            rseed,
            version,
        ))
        .ok_or_else(|| EngineError::Message("orchard note".into()))
    }

    /// Check the live trees against `GetTreeState` JSON for a checkpointed
    /// height: each built pool's root must match, and every unspent Orchard or
    /// Ironwood note must have a witness that hashes to that root. Returns the
    /// number of witnesses checked. `examples/web_replay.rs` runs this against
    /// mainnet data.
    pub fn verify_trees_against(&self, tree_state_json: &str) -> Result<usize> {
        let v: serde_json::Value = serde_json::from_str(tree_state_json)
            .map_err(|e| EngineError::Message(format!("tree state json: {e}")))?;
        let field = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
        let height = v.get("height").and_then(|x| x.as_u64()).unwrap_or(0);
        let state = TreeState {
            network: String::new(),
            height,
            hash: field("hash"),
            time: 0,
            sapling_tree: field("saplingTree"),
            orchard_tree: field("orchardTree"),
            ironwood_tree: field("ironwoodTree"),
        }
        .to_chain_state()
        .map_err(|e| EngineError::Message(format!("tree state: {e}")))?;
        let id = BlockHeight::from_u32(height as u32);
        let mismatch =
            |pool: &str| EngineError::Message(format!("{pool} root differs at {height}"));
        if self.live_pools & SAPLING_LIVE != 0 {
            let built = self.sapling_tree.root_at_checkpoint_id(&id).ok().flatten();
            if built != Some(state.final_sapling_tree().root()) {
                return Err(mismatch("sapling"));
            }
        }
        let orchard_root = state.final_orchard_tree().root();
        let ironwood_root = state.final_ironwood_tree().root();
        for (bit, tree, want, pool) in [
            (ORCHARD_LIVE, &self.orchard_tree, orchard_root, "orchard"),
            (
                IRONWOOD_LIVE,
                &self.ironwood_tree,
                ironwood_root,
                "ironwood",
            ),
        ] {
            if self.live_pools & bit != 0
                && tree.root_at_checkpoint_id(&id).ok().flatten() != Some(want)
            {
                return Err(mismatch(pool));
            }
        }
        let mut checked = 0;
        for n in self.spend_notes.iter().filter(|n| !n.spent) {
            let (tree, root) = if n.pool == "ironwood" {
                (&self.ironwood_tree, ironwood_root)
            } else {
                (&self.orchard_tree, orchard_root)
            };
            let leaf =
                MerkleHashOrchard::from_cmx(&Self::decode_spend_note(n)?.commitment().into());
            let witness = tree
                .witness_at_checkpoint_id(Position::from(n.position), &id)
                .map_err(|e| EngineError::Message(format!("witness {}: {e}", n.position)))?;
            if !witness.is_some_and(|w| w.root(leaf) == root) {
                return Err(EngineError::Message(format!(
                    "{} note at {} has no valid witness at {height}",
                    n.pool, n.position
                )));
            }
            checked += 1;
        }
        Ok(checked)
    }

    /// Snapshot keys, note references and bridge UTXOs use wire-order bytes.
    /// Keep that legacy representation internal; public history uses Display.
    pub(crate) fn txid_from_hex(s: &str) -> Result<TxId> {
        let b = bytes32(s)?;
        Ok(TxId::from_bytes(b))
    }

    pub(super) fn display_txid(wire_hex: &str) -> String {
        Self::txid_from_hex(wire_hex)
            .map(|id| id.to_string())
            .unwrap_or_else(|_| wire_hex.to_owned())
    }

    pub(super) fn pure_ironwood_fee(tx: &Transaction) -> Option<u64> {
        if tx.transparent_bundle().is_some()
            || tx.sapling_bundle().is_some()
            || tx.orchard_bundle().is_some()
            || tx.sprout_bundle().is_some()
            || tx
                .pq_parts()
                .is_some_and(|parts| !parts.inputs().is_empty() || !parts.outputs().is_empty())
        {
            return None;
        }
        tx.ironwood_bundle()
            .and_then(|bundle| u64::try_from(i64::from(*bundle.value_balance())).ok())
    }

    pub(crate) fn store_pending_tx(&mut self, tx: &Transaction) -> Result<()> {
        let mut data = Vec::new();
        tx.write(&mut data)
            .map_err(|e| EngineError::Message(format!("serialize tx: {e}")))?;
        self.pending_txs.insert(tx.txid(), data);
        // Only complete pure-Ironwood bytes supply the pool-local value balance.
        let fee = Self::pure_ironwood_fee(tx);
        let agg = self.track_tx(&to_hex(tx.txid().as_ref()));
        agg.ironwood_fee_from_full_transaction = fee;
        if let Some(fee) = fee {
            agg.fee_zat = Some(fee);
            agg.fee_from_full_transaction = true;
        }
        Ok(())
    }

    pub fn apply_utxos_json(&mut self, json: &str) -> Result<u32> {
        // The loopback GetAddressUtxos transport exposes the protocol's wire
        // txid bytes as hex, matching StoredUtxo and transparent OutPoint. Do
        // not apply public history's display-order conversion to this input.
        let v: serde_json::Value = serde_json::from_str(json)
            .map_err(|e| EngineError::Message(format!("utxos json: {e}")))?;
        let arr = v
            .get("utxos")
            .and_then(|x| x.as_array())
            .ok_or_else(|| EngineError::Message("utxos array required".into()))?;
        let pending_spent: std::collections::HashMap<(String, u32), Option<String>> = self
            .utxos
            .iter()
            .filter(|u| u.spent)
            .map(|u| ((u.txid.clone(), u.index), u.spent_in.clone()))
            .collect();
        let prior_coinbase: std::collections::HashMap<_, _> = self
            .utxos
            .iter()
            .map(|u| ((u.txid.clone(), u.index), u.coinbase))
            .collect();
        let mut next = Vec::with_capacity(arr.len());
        for item in arr {
            let txid = item
                .get("txid")
                .and_then(|x| x.as_str())
                .ok_or_else(|| EngineError::Message("utxo.txid".into()))?;
            let index = item
                .get("index")
                .and_then(|x| x.as_u64())
                .ok_or_else(|| EngineError::Message("utxo.index".into()))?
                as u32;
            let spent_in = pending_spent
                .get(&(txid.to_string(), index))
                .cloned()
                .flatten();
            let spent =
                spent_in.is_some() || pending_spent.contains_key(&(txid.to_string(), index));
            next.push(StoredUtxo {
                // Address-UTXO replies do not establish non-coinbase transaction
                // structure. Preserve independently known classification and never
                // clear a conservative coinbase restriction with a missing/false flag.
                coinbase: if item.get("coinbase").and_then(|v| v.as_bool()) == Some(true) {
                    CoinbaseStatus::Coinbase
                } else {
                    prior_coinbase
                        .get(&(txid.to_owned(), index))
                        .copied()
                        .unwrap_or(CoinbaseStatus::Unknown)
                },
                txid: txid.to_string(),
                index,
                script: item
                    .get("script")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
                value_zat: item.get("valueZat").and_then(|x| x.as_u64()).unwrap_or(0),
                height: item.get("height").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
                address: item
                    .get("address")
                    .and_then(|x| x.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .or_else(|| self.transparent_address.clone())
                    .unwrap_or_default(),
                spent,
                spent_in,
                scanned_spend: None,
            });
        }
        let incoming: Vec<_> = next
            .iter()
            .map(|u| (u.txid.clone(), u.index, u.value_zat))
            .collect();
        self.preflight_transparent_receipts(&incoming)?;
        let credited: Vec<_> = next
            .iter()
            .filter(|u| {
                #[cfg(feature = "transparent-pir")]
                {
                    return u.height > 0 || !self.pir_funding_unverified(&u.txid, u.index);
                }
                #[cfg(not(feature = "transparent-pir"))]
                {
                    let _ = u;
                    true
                }
            })
            .map(|u| (u.txid.clone(), u.index, u.value_zat, u.height))
            .collect();
        let n = next.len() as u32;
        // The server lists only unspent outputs. Keep ours that a known wallet
        // transaction spent, so its history still shows the transparent input
        // (a mined shield would otherwise read as a plain receipt).
        let listed: std::collections::HashSet<(String, u32)> =
            next.iter().map(|u| (u.txid.clone(), u.index)).collect();
        let kept: Vec<StoredUtxo> = self
            .utxos
            .iter()
            .filter(|u| {
                let known_spent = u.spent
                    && u.spent_in
                        .as_ref()
                        .is_some_and(|t| self.txs.contains_key(t));
                #[cfg(feature = "transparent-pir")]
                let retained_pir = self.pir_funding_unverified(&u.txid, u.index);
                #[cfg(not(feature = "transparent-pir"))]
                let retained_pir = false;
                (known_spent || retained_pir) && !listed.contains(&(u.txid.clone(), u.index))
            })
            .cloned()
            .collect();
        #[cfg(feature = "transparent-pir")]
        let confirmed: Vec<_> = next
            .iter()
            .filter(|u| u.height > 0)
            .map(|u| (u.txid.clone(), u.index))
            .collect();
        next.extend(kept);
        // The coverage that this evidence rests on is dropped below.
        for u in &mut next {
            u.scanned_spend = None;
        }
        self.utxos = next;
        for (txid, index, value, height) in credited {
            self.credit_transparent_receipt(&txid, index, value, Some(height), false);
        }
        #[cfg(feature = "transparent-pir")]
        for (txid, index) in confirmed {
            self.confirm_public_transparent_output(&txid, index);
        }
        // Explicit compatibility address lookup replaces compact coverage. A
        // future switch back must replay spends missed in this mode.
        for agg in self.txs.values_mut() {
            agg.transparent_scanned_height = None;
        }
        self.transparent_scan_required = false;
        self.transparent_scan = None;
        self.recompute_pool_fields();
        Ok(n)
    }
}

fn should_checkpoint(leaves: &[TreeLeaf], height: u32, empty: bool) -> bool {
    if !empty {
        return true;
    }
    match leaves.last() {
        None => true,
        Some(l) => height.saturating_sub(l.height) >= CHECKPOINT_EVERY,
    }
}

fn put_pool_roots<H, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    roots: &[StoredSubtreeRoot],
    start_index: u64,
    shard_height: u8,
    skip: &BTreeSet<u64>,
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq + HashSer,
{
    for (i, r) in roots.iter().enumerate() {
        let idx = start_index + i as u64;
        if r.is_placeholder() || skip.contains(&idx) {
            continue;
        }
        let bytes = from_hex(&r.root_hash).map_err(EngineError::Message)?;
        let hash = H::read(&bytes[..])
            .map_err(|e| EngineError::Message(format!("subtree root hash: {e}")))?;
        let addr = MerkleAddress::from_parts(shard_height.into(), idx);
        if let Ok(Some(existing)) = tree.store().get_shard(addr) {
            let stored = if existing.root().is_leaf() {
                existing.root().leaf_value().cloned()
            } else {
                existing
                    .root()
                    .annotation()
                    .and_then(|ann| ann.as_deref().cloned())
            };
            if let Some(got) = stored {
                if got != hash {
                    return Err(tree_conflict(
                        "subtree",
                        format!("shard {idx} cap disagrees with an already-stored root"),
                    ));
                }
                continue;
            }
            if existing.root().has_computable_root() {
                continue;
            }
        }
        tree.insert(addr, hash).map_err(|e| {
            let msg = format!("{e}");
            if msg.contains("Inserted root conflicts") {
                tree_conflict("subtree", format!("shard {idx} insert: {e}"))
            } else {
                EngineError::Message(format!("subtree root insert: {e}"))
            }
        })?;
    }
    Ok(())
}

/// Checkpoint the scanned prefix, independently of future downloaded roots.
/// `false` means the pool's intentionally omitted prefix is not in this tree.
fn checkpoint_tree_at_size<H, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    height: BlockHeight,
    size: u64,
) -> Result<bool>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq,
{
    use shardtree::{store::Checkpoint, LocatedPrunableTree, RetentionFlags, Tree};
    let expected = size.checked_sub(1).map(Position::from);
    let existing = tree
        .store()
        .get_checkpoint(&height)
        .expect("infallible memory store");
    if existing
        .as_ref()
        .is_some_and(|checkpoint| checkpoint.position() != expected)
    {
        return Err(tree_conflict(
            "checkpoint",
            format!("height {height} disagrees with scanned tree size {size}"),
        ));
    }
    let checkpoint_map = match (existing.is_none(), expected) {
        (true, Some(position)) => BTreeMap::from([(height, position)]),
        _ => BTreeMap::new(),
    };
    let boundary = if let Some(position) = expected {
        let Some((address, hash, flags)) =
            offload::stored_checkpoint_boundary(tree, position).expect("infallible memory store")
        else {
            return Ok(false);
        };
        LocatedPrunableTree::from_parts(
            address,
            Tree::leaf((hash, flags | RetentionFlags::CHECKPOINT)),
        )
        .expect("existing terminal node has a valid address")
    } else {
        if existing.is_none() {
            tree.store_mut()
                .add_checkpoint(height, Checkpoint::tree_empty())
                .expect("infallible memory store");
        }
        LocatedPrunableTree::empty(MerkleAddress::from_parts(SHARD.into(), 0))
    };
    tree.insert_tree(boundary, checkpoint_map)
        .map_err(|e| tree_conflict("checkpoint", format!("height {height}: {e}")))?;
    Ok(true)
}

fn checkpoint_required<H, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    height: BlockHeight,
    size: u64,
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq,
{
    if !checkpoint_tree_at_size(tree, height, size)? {
        return Err(tree_conflict(
            "checkpoint",
            format!("height {height} has no retained boundary at tree size {size}"),
        ));
    }
    Ok(())
}

#[cfg(test)]
fn checkpoint_complete_prefix<H, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    height: BlockHeight,
    size: u64,
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq,
{
    // Validate all witness inputs once at finalize, rather than rehashing the
    // complete root for every historical checkpoint during replay.
    tree.root(
        ShardTree::<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>::root_addr(),
        Position::from(size),
    )
    .map_err(|e| tree_conflict("checkpoint", format!("height {height} prefix {size}: {e}")))?;
    checkpoint_required(tree, height, size)
}

fn checkpoint_recent_prefixes<H, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    checkpoints: &[(BlockHeight, u64)],
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq,
{
    let mut checked = BTreeSet::new();
    for &(height, size) in checkpoints {
        let is_tip = checkpoints.last() == Some(&(height, size));
        if !checked.contains(&size) {
            let covered = tree.root(
                ShardTree::<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>::root_addr(),
                Position::from(size),
            );
            if let Err(error) = covered {
                // Older snapshots may already have compacted this historical
                // boundary. Never invent its hash or return it as an anchor.
                if !is_tip {
                    continue;
                }
                return Err(tree_conflict(
                    "checkpoint",
                    format!("height {height} prefix {size}: {error}"),
                ));
            }
            checked.insert(size);
        }
        if !checkpoint_tree_at_size(tree, height, size)? && is_tip {
            return Err(tree_conflict(
                "checkpoint",
                format!("height {height} has no retained boundary at tree size {size}"),
            ));
        }
    }
    Ok(())
}

fn retained_boundary_leaf<H>(
    leaf: &TreeLeaf,
    parse: impl FnOnce(&TreeLeaf) -> Result<(H, Retention<BlockHeight>)>,
    boundaries: &BTreeMap<u64, BlockHeight>,
) -> Result<(H, Retention<BlockHeight>)> {
    let (hash, retention) = parse(leaf)?;
    let retention = boundaries
        .get(&leaf.position)
        .map(|height| offload::checkpoint_retention(&retention, *height))
        .unwrap_or(retention);
    Ok((hash, retention))
}

/// Rebuild a dense pool (every leaf since `start` retained). Only the last
/// `TIP_CHECKPOINT_BLOCKS` keep checkpoints: the tree holds no more than that,
/// and checkpointing every block evicted one per block, which with serial
/// hashing made this fallback take minutes in the browser. The caller adds the
/// recent empty-block marks through `checkpoint_live_trees`.
fn replay_tree<H, F, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    leaves: &[TreeLeaf],
    parse: F,
    pool: &str,
    start: u64,
    keep_from: BlockHeight,
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq + Send + Sync,
    F: Fn(&TreeLeaf) -> Result<(H, Retention<BlockHeight>)>,
{
    let mut run = Vec::with_capacity(leaves.len());
    for leaf in leaves {
        if !leaf.hash.is_empty() {
            run.push(parse(leaf)?);
        }
    }
    offload::insert_leaf_run(tree, start, &run, false, keep_from)
        .map_err(|e| EngineError::Message(format!("rebuild {pool}: {e}")))?;
    if let Some(last) = leaves.last() {
        checkpoint_required(
            tree,
            BlockHeight::from_u32(last.height),
            start + run.len() as u64,
        )?;
    }
    Ok(())
}

fn hashed_leaf_count(leaves: &[TreeLeaf]) -> u64 {
    leaves.iter().filter(|l| !l.hash.is_empty()).count() as u64
}

fn max_hashed_position(leaves: &[TreeLeaf]) -> Option<u64> {
    leaves
        .iter()
        .filter(|l| !l.hash.is_empty())
        .map(|l| l.position)
        .max()
}

fn shards_with_hashed_leaves(leaves: &[TreeLeaf]) -> BTreeSet<u64> {
    leaves
        .iter()
        .filter(|l| !l.hash.is_empty())
        .map(|l| offload::shard_of(l.position))
        .collect()
}

const TREE_CONFLICT_HINT: &str =
    "Wipe scan & resync (or rewind to last good mark). Do not keep scanning or send until trees rebuild.";

fn tree_conflict(pool: &str, detail: impl core::fmt::Display) -> EngineError {
    EngineError::Message(format!(
        "selective-scan tree conflict ({pool}): {detail}. {TREE_CONFLICT_HINT}"
    ))
}

/// Drop same-hash duplicates. Disagreeing hashes at one leaf fail before insert_tree.
fn coalesce_hashed_leaves(leaves: &mut Vec<TreeLeaf>, pool: &str) -> Result<()> {
    // Validate by reference first. Draining here used to discard the entire
    // retained tree on the first conflict, which a pagehide save could publish.
    let mut seen: BTreeMap<u64, LeafHash> = BTreeMap::new();
    for leaf in leaves.iter().filter(|leaf| !leaf.hash.is_empty()) {
        if seen
            .insert(leaf.position, leaf.hash)
            .is_some_and(|hash| hash != leaf.hash)
        {
            return Err(tree_conflict(
                pool,
                format!(
                    "two hashes at leaf {} (shard {})",
                    leaf.position,
                    offload::shard_of(leaf.position)
                ),
            ));
        }
    }
    drop(seen);
    let mut best: BTreeMap<u64, TreeLeaf> = BTreeMap::new();
    let mut rest = Vec::new();
    for leaf in leaves.drain(..) {
        if leaf.hash.is_empty() {
            rest.push(leaf);
            continue;
        }
        if let Some(existing) = best.get_mut(&leaf.position) {
            // Marking and checkpoint retention are independent bits. Keep the
            // checkpoint's height when a later duplicate only adds marking.
            if existing.kind & 2 == 0 && leaf.kind & 2 != 0 {
                existing.height = leaf.height;
            }
            existing.kind |= leaf.kind;
        } else {
            best.insert(leaf.position, leaf);
        }
    }
    rest.extend(best.into_values());
    *leaves = rest;
    Ok(())
}

impl LeafValidation {
    fn validate(&mut self, leaves: &mut Vec<TreeLeaf>, pool: &str) -> Result<()> {
        // Rewind/reset explicitly clears this cursor; defensively handle an
        // externally shortened vector as well.
        if self.len > leaves.len() {
            *self = Self::default();
        }
        let mut last = self.last_position;
        for leaf in &leaves[self.len..] {
            if leaf.hash.is_empty() {
                continue;
            }
            if last.is_some_and(|position| leaf.position <= position) {
                // Imports/replayed overlaps are rare. Preserve duplicate-hash
                // validation and marked retention without a permanent index
                // proportional to the entire retained history.
                coalesce_hashed_leaves(leaves, pool)?;
                self.len = leaves.len();
                self.last_position = max_hashed_position(leaves);
                return Ok(());
            }
            last = Some(leaf.position);
        }
        self.len = leaves.len();
        self.last_position = last;
        Ok(())
    }
}

/// Pre-selective-scan snapshots stored hashed leaves without positions (`serde` default 0)
/// and omitted `*_next` (falls back to birthday base). That looks sparse to selective shard scanning.
fn migrate_legacy_leaf_positions(leaves: &mut [TreeLeaf], base: u64, next: u64) -> u64 {
    let mut hashed = 0u64;
    let mut all_zero = true;
    let mut any = false;
    for l in leaves.iter() {
        if l.hash.is_empty() {
            continue;
        }
        any = true;
        hashed = hashed.saturating_add(1);
        if l.position != 0 {
            all_zero = false;
        }
    }
    if !any || !all_zero {
        return next;
    }
    let mut i = 0u64;
    for l in leaves.iter_mut() {
        if l.hash.is_empty() {
            continue;
        }
        l.position = base.saturating_add(i);
        i = i.saturating_add(1);
    }
    base.saturating_add(hashed)
}

enum RetainedLeaf {
    Missing,
    Unmarked,
    Marked {
        checkpoint: BlockHeight,
        index: usize,
    },
}

/// First nonempty leaf at `position`. Positions are appended in order.
fn retained_nonempty_leaf(leaves: &[TreeLeaf], position: u64) -> RetainedLeaf {
    let mut index = leaves.partition_point(|leaf| leaf.position < position);
    while index < leaves.len() && leaves[index].position == position {
        if !leaves[index].hash.is_empty() {
            if leaves[index].kind & 1 == 0 {
                return RetainedLeaf::Unmarked;
            }
            return RetainedLeaf::Marked {
                checkpoint: BlockHeight::from_u32(leaves[index].height),
                index,
            };
        }
        index += 1;
    }
    RetainedLeaf::Missing
}

fn kept_to_tree_leaf(k: KeptLeaf) -> TreeLeaf {
    TreeLeaf {
        hash: LeafHash::from_bytes(k.hash),
        kind: k.kind,
        height: k.height,
        position: k.position,
    }
}

fn replay_selective_scan<H, F, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    leaves: &[TreeLeaf],
    parse: F,
    base: u64,
    completed: u64,
    scanned: u32,
    historic_only: bool,
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq + Send + Sync,
    F: Fn(&TreeLeaf) -> Result<(H, Retention<BlockHeight>)>,
{
    let mut entries = Vec::new();
    for leaf in leaves {
        if leaf.hash.is_empty() || leaf.position < base {
            continue;
        }
        let (h, r) = parse(leaf)?;
        entries.push((leaf.position, h, r));
    }
    entries.sort_by_key(|e| e.0);
    let first_shard = offload::shard_of(base);
    let keep_from = offload::keep_from_height(scanned);
    let mut i = 0;
    while i < entries.len() {
        let start_pos = entries[i].0;
        let mut end = i + 1;
        while end < entries.len() && entries[end].0 == entries[end - 1].0 + 1 {
            end += 1;
        }
        let shard = offload::shard_of(start_pos);
        let historic = offload::is_historic_shard(shard, first_shard, completed);
        if historic == historic_only {
            let run: Vec<(H, Retention<BlockHeight>)> = entries[i..end]
                .iter()
                .map(|(_, h, r)| (h.clone(), r.clone()))
                .collect();
            let keeps_recent = run.iter().any(|(_, retention)| {
                matches!(retention, Retention::Checkpoint { id, .. } if *id >= keep_from)
            });
            offload::insert_leaf_run(tree, start_pos, &run, historic && !keeps_recent, keep_from)?;
        }
        i = end;
    }
    Ok(())
}

/// A pool needs its tree only to witness notes we can still spend. Spent notes
/// alone leave it unbuilt; a note arriving later, or a pending spend expiring,
/// makes the next finalize build it from the retained leaves.
fn pool_used(leaves: &[TreeLeaf], notes: &[TrackedNote], spend: &[StoredNote], pool: &str) -> bool {
    notes.iter().any(|n| n.pool == pool && !n.spent)
        || spend.iter().any(|n| n.pool == pool && !n.spent)
        || leaves
            .iter()
            .any(|l| !l.hash.is_empty() && (l.kind == 1 || l.kind == 3))
}

/// Complete, root-covered shards whose every leaf is below `floor` and whose
/// marked leaves are all `settled` (see `WebWallet::prune_settled_shards`).
fn settled_shards(
    leaves: &[TreeLeaf],
    roots: &[StoredSubtreeRoot],
    next: u64,
    floor: u32,
    settled: impl Fn(u32) -> bool,
) -> BTreeSet<u64> {
    let complete = next >> offload::SHARD_HEIGHT;
    let mut ok = BTreeSet::new();
    let mut blocked = BTreeSet::new();
    // Leaves are position-ordered, so decide a shard once per run.
    let mut cur: Option<(u64, bool)> = None;
    let mut close = |cur: Option<(u64, bool)>| {
        if let Some((shard, fine)) = cur {
            if fine {
                ok.insert(shard);
            } else {
                blocked.insert(shard);
            }
        }
    };
    for leaf in leaves {
        if leaf.hash.is_empty() {
            continue;
        }
        let shard = offload::shard_of(leaf.position);
        let fine = match cur {
            Some((s, fine)) if s == shard => fine,
            _ => {
                close(cur);
                shard < complete
                    && roots
                        .get(shard as usize)
                        .is_some_and(|r| !r.is_placeholder())
            }
        };
        let fine = fine && leaf.height < floor && (leaf.kind & 1 == 0 || settled(leaf.height));
        cur = Some((shard, fine));
    }
    close(cur);
    ok.retain(|s| !blocked.contains(s));
    ok
}

/// Note-bearing shards, plus the open tip shard when GetSubtreeRoots marked a boundary.
/// `completed == 0` must **not** mean "hash every leaf from genesis".
fn shards_to_hash(leaves: &[TreeLeaf], completed: u64, used: bool) -> BTreeSet<u64> {
    let mut shards = BTreeSet::new();
    if !used {
        return shards;
    }
    for leaf in leaves {
        if leaf.hash.is_empty() {
            continue;
        }
        let shard = offload::shard_of(leaf.position);
        if leaf.kind == 1 || leaf.kind == 3 {
            shards.insert(shard);
        } else if completed > 0 && shard >= completed {
            shards.insert(shard);
        }
    }
    shards
}

fn shards_to_hash_retained(
    leaves: &[TreeLeaf],
    completed: u64,
    used: bool,
    boundaries: &BTreeMap<u64, BlockHeight>,
) -> BTreeSet<u64> {
    let mut shards = shards_to_hash(leaves, completed, used);
    if used {
        // A complete seeded root supplies a whole-shard boundary directly.
        // Interior boundaries require the actual retained leaves, when present.
        // If completed <= shard, no seeded root exists for this whole-shard boundary either.
        for leaf in leaves {
            if !leaf.hash.is_empty() && boundaries.contains_key(&leaf.position) {
                let shard = offload::shard_of(leaf.position);
                if (leaf.position + 1) % offload::SHARD_SIZE != 0 || completed <= shard {
                    shards.insert(shard);
                }
            }
        }
    }
    shards
}

fn leaf_needs_hash(leaf: &TreeLeaf, shards: &BTreeSet<u64>) -> bool {
    if leaf.hash.is_empty() {
        return false;
    }
    shards.contains(&offload::shard_of(leaf.position))
}

fn count_leaves_in_shards(leaves: &[TreeLeaf], shards: &BTreeSet<u64>) -> u64 {
    leaves.iter().filter(|l| leaf_needs_hash(l, shards)).count() as u64
}

fn hash_incomplete_pool<H, F, const DEPTH: u8, const SHARD: u8>(
    tree: &mut ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    leaves: &[TreeLeaf],
    parse: F,
    shards: &BTreeSet<u64>,
    keep_from: BlockHeight,
    pool: &str,
    skip_before: u64,
    hashed: &mut u64,
    total: u64,
    tick: &mut impl FnMut(TreeFinalizeTick),
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq + Send + Sync,
    F: Fn(&TreeLeaf) -> Result<(H, Retention<BlockHeight>)>,
{
    let mut entries = Vec::new();
    for leaf in leaves {
        if !leaf_needs_hash(leaf, shards) {
            continue;
        }
        if leaf.position < skip_before {
            continue;
        }
        let (h, r) = parse(leaf)?;
        entries.push((leaf.position, h, r));
    }
    entries.sort_by_key(|e| e.0);
    let mut i = 0;
    while i < entries.len() {
        let start_pos = entries[i].0;
        let mut end = i + 1;
        while end < entries.len() && entries[end].0 == entries[end - 1].0 + 1 {
            end += 1;
        }
        let run: Vec<(H, Retention<BlockHeight>)> = entries[i..end]
            .iter()
            .map(|(_, h, r)| (h.clone(), r.clone()))
            .collect();
        for (pos, offset, len) in offload::aligned_batches(start_pos, run.len()) {
            offload::insert_leaf_run(tree, pos, &run[offset..offset + len], false, keep_from)?;
            *hashed = hashed.saturating_add(len as u64);
            tick(TreeFinalizeTick {
                done: false,
                hashed: *hashed,
                total,
                message: format!("hashing {pool} commitment trees"),
            });
        }
        i = end;
    }
    Ok(())
}

fn verify_marked_shard_roots<H, const DEPTH: u8, const SHARD: u8>(
    tree: &ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
    roots: &[StoredSubtreeRoot],
    leaves: &[TreeLeaf],
    pool: &str,
    scanned_size: u64,
) -> Result<()>
where
    H: incrementalmerkletree::Hashable + Clone + PartialEq + HashSer,
{
    let mut shards = BTreeMap::new();
    for leaf in leaves {
        if leaf.hash.is_empty() || (leaf.kind != 1 && leaf.kind != 3) {
            continue;
        }
        let shard = offload::shard_of(leaf.position);
        // Downloaded roots may cover future blocks. A partial scanned shard
        // cannot be compared to its complete future root after rewind.
        if (shard as usize) < roots.len()
            && !roots[shard as usize].is_placeholder()
            && (shard + 1) * (1u64 << SHARD) <= scanned_size
        {
            shards.insert(shard, &roots[shard as usize].root_hash);
        }
    }
    for (shard, want) in shards {
        let addr = MerkleAddress::from_parts(SHARD.into(), shard);
        let got = tree.root(addr, Position::from(u64::MAX)).map_err(|e| {
            EngineError::Message(format!("{pool} selective-scan shard {shard}: {e}"))
        })?;
        let mut buf = Vec::with_capacity(32);
        got.write(&mut buf)
            .map_err(|e| EngineError::Message(format!("{pool} selective-scan encode: {e}")))?;
        let got_hex = to_hex(&buf);
        let want_n = want.trim().trim_start_matches("0x").to_ascii_lowercase();
        if got_hex != want_n {
            return Err(EngineError::Message(format!(
                "{pool} selective-scan shard {shard} root mismatch (built {got_hex}, seeded {want_n}); rescan"
            )));
        }
    }
    Ok(())
}

fn leaf_from_ret(
    hash: &[u8; 32],
    r: &Retention<BlockHeight>,
    height: u32,
    position: u64,
) -> TreeLeaf {
    let (kind, height) = match r {
        Retention::Ephemeral => (0, height),
        Retention::Marked => (1, height),
        Retention::Checkpoint {
            id,
            marking: Marking::None,
        } => (2, u32::from(*id)),
        Retention::Checkpoint { id, marking: _ } => (3, u32::from(*id)),
        Retention::Reference => (0, height),
    };
    TreeLeaf {
        hash: LeafHash::from_bytes(*hash),
        kind,
        height,
        position,
    }
}

fn ret_from_leaf(leaf: &TreeLeaf) -> Result<Retention<BlockHeight>> {
    Ok(match leaf.kind {
        0 => Retention::Ephemeral,
        1 => Retention::Marked,
        2 => Retention::Checkpoint {
            id: BlockHeight::from_u32(leaf.height),
            marking: Marking::None,
        },
        3 => Retention::Checkpoint {
            id: BlockHeight::from_u32(leaf.height),
            marking: Marking::Marked,
        },
        _ => return Err(EngineError::Message("unknown commitment leaf kind".into())),
    })
}

fn sapling_from_leaf(leaf: &TreeLeaf) -> Result<(sapling::Node, Retention<BlockHeight>)> {
    let b = leaf
        .hash
        .as_bytes()
        .ok_or_else(|| EngineError::Message("sapling node".into()))?;
    let node = Option::from(sapling::Node::from_bytes(b))
        .ok_or_else(|| EngineError::Message("sapling node".into()))?;
    Ok((node, ret_from_leaf(leaf)?))
}

fn orchard_from_leaf(leaf: &TreeLeaf) -> Result<(MerkleHashOrchard, Retention<BlockHeight>)> {
    let b = leaf
        .hash
        .as_bytes()
        .ok_or_else(|| EngineError::Message("orchard node".into()))?;
    let node = Option::from(MerkleHashOrchard::from_bytes(&b))
        .ok_or_else(|| EngineError::Message("orchard node".into()))?;
    Ok((node, ret_from_leaf(leaf)?))
}

fn bytes32(s: &str) -> Result<[u8; 32]> {
    let v = from_hex(s).map_err(EngineError::Message)?;
    v.try_into()
        .map_err(|_| EngineError::Message(format!("expected 32 bytes, got {}", s.len() / 2)))
}

fn bytes32_n(s: &str, n: usize) -> Result<Vec<u8>> {
    let v = from_hex(s).map_err(EngineError::Message)?;
    if v.len() != n {
        return Err(EngineError::Message(format!(
            "expected {n} bytes, got {}",
            v.len()
        )));
    }
    Ok(v)
}

fn diversifier_u32(j: DiversifierIndex) -> u32 {
    let b = j.as_bytes();
    u32::from_le_bytes([b[0], b[1], b[2], b[3]])
}

#[cfg(test)]
#[path = "store_tests.rs"]
pub(crate) mod performance_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::{account_from_mnemonic, REGTEST_FAUCET_MNEMONIC};
    use crate::offload::{self, SHARD_SIZE};
    use incrementalmerkletree::{Hashable, Level};
    use prost::Message;
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock};

    fn empty_block(height: u64, prev_hash: Vec<u8>) -> CompactBlock {
        let mut hash = vec![0u8; 32];
        hash[0] = height as u8;
        CompactBlock {
            height,
            hash,
            prev_hash,
            time: 1,
            header: vec![],
            vtx: vec![],
            chain_metadata: Some(ChainMetadata {
                sapling_commitment_tree_size: 0,
                orchard_commitment_tree_size: 0,
                ironwood_commitment_tree_size: 0,
            }),
        }
    }

    fn wallet() -> WebWallet {
        let acct =
            account_from_mnemonic(REGTEST_FAUCET_MNEMONIC, crate::Network::Regtest, 0).unwrap();
        WebWallet::from_account(acct, 1).unwrap()
    }

    #[test]
    fn legacy_cold_snapshot_restores_its_frontier_hash_without_resetting_identity() {
        let acct = account_from_mnemonic(REGTEST_FAUCET_MNEMONIC, Network::Regtest, 0).unwrap();
        let mut w = WebWallet::from_account(acct, 12).unwrap();
        w.next_unified_address().unwrap();
        let tree = serde_json::json!({"height": 11, "hash": format!("01{}", "00".repeat(31)), "network": "regtest"});
        w.apply_tree_state_json(&tree.to_string()).unwrap();
        let mut legacy: serde_json::Value =
            serde_json::from_slice(&w.to_snapshot().unwrap()).unwrap();
        legacy["blockHashes"] = serde_json::json!({});
        let bytes = serde_json::to_vec(&legacy).unwrap();
        let mut restored = WebWallet::from_snapshot(&bytes).unwrap();
        assert_eq!(restored.unified_address, w.unified_address);
        assert_eq!(restored.next_diversifier, w.next_diversifier);
        assert_eq!(restored.scanned_height, 11);
        assert!(restored.trees_ready());
        let expected = format!("{}01", "00".repeat(31));
        assert_eq!(restored.hash_at(11), Some(expected.as_str()));
        let mut wrong = WebWallet::from_snapshot(&bytes).unwrap();
        assert!(wrong
            .apply_compact_block(&empty_block(12, vec![3; 32]).encode_to_vec())
            .is_err());
        assert_eq!(wrong.scanned_height, 11);
        let mut parent = vec![0; 32];
        parent[31] = 1;
        restored
            .apply_compact_block(&empty_block(12, parent).encode_to_vec())
            .unwrap();
        assert_eq!(restored.scanned_height, 12);
        legacy["blockHashes"] = serde_json::json!({"11": "03".repeat(32)});
        assert!(WebWallet::from_snapshot(&serde_json::to_vec(&legacy).unwrap()).is_err());
        legacy["blockHashes"] = serde_json::json!({});
        legacy["birthdayTrees"]["height"] = serde_json::json!(10);
        assert!(WebWallet::from_snapshot(&serde_json::to_vec(&legacy).unwrap()).is_err());
    }

    #[test]
    fn malformed_compact_hashes_cannot_bypass_birthday_frontier_or_mutate_batches() {
        let acct = account_from_mnemonic(REGTEST_FAUCET_MNEMONIC, Network::Regtest, 0).unwrap();
        let mut wallet = WebWallet::from_account(acct, 12).unwrap();
        wallet
            .apply_tree_state_json(
                &serde_json::json!({"height": 11, "hash": "01".repeat(32), "network": "regtest"})
                    .to_string(),
            )
            .unwrap();
        let before = wallet.to_snapshot().unwrap();
        for length in [0, 1, 31, 33] {
            for parent in [false, true] {
                let mut block = empty_block(12, vec![1; 32]);
                if parent {
                    block.prev_hash = vec![1; length];
                } else {
                    block.hash = vec![1; length];
                }
                let mut single = WebWallet::from_snapshot(&before).unwrap();
                assert!(single.apply_compact_block(&block.encode_to_vec()).is_err());
                assert!(single.to_snapshot().unwrap() == before);
                for count in [2, 33] {
                    let mut blocks = Vec::new();
                    let mut previous = vec![1; 32];
                    for index in 0..count {
                        let mut next = empty_block(12 + index, previous);
                        if index == count - 1 {
                            if parent {
                                next.prev_hash = vec![1; length];
                            } else {
                                next.hash = vec![1; length];
                            }
                        }
                        previous = next.hash.clone();
                        blocks.push(next);
                    }
                    let mut batch = WebWallet::from_snapshot(&before).unwrap();
                    assert!(batch
                        .apply_compact_blocks_blob(&super::super::encode_delimited(blocks))
                        .is_err());
                    assert!(batch.to_snapshot().unwrap() == before);
                }
            }
        }
    }

    #[test]
    fn birthday_frontier_rejects_wrong_metadata_without_changing_wallet() {
        let acct = account_from_mnemonic(REGTEST_FAUCET_MNEMONIC, Network::Regtest, 0).unwrap();
        let mut w = WebWallet::from_account(acct, 12).unwrap();
        let before = w.to_snapshot().unwrap();
        for json in [
            serde_json::json!({"height": 10, "hash": "01".repeat(32)}),
            serde_json::json!({"height": u64::from(u32::MAX) + 12, "hash": "01".repeat(32)}),
            serde_json::json!({"hash": "01".repeat(32)}),
            serde_json::json!({"height": 11, "hash": "01".repeat(32), "network": "testnet"}),
            serde_json::json!({"height": 11, "hash": "01".repeat(32), "network": 2}),
            serde_json::json!({"height": 11, "hash": "01".repeat(32), "saplingTree": 2}),
        ] {
            assert!(w.apply_tree_state_json(&json.to_string()).is_err());
            assert_eq!(w.to_snapshot().unwrap(), before);
            assert!(!w.trees_ready());
        }
        let valid = serde_json::json!({"height": 11, "hash": format!("01{}", "00".repeat(31)), "network": "regtest"});
        w.apply_tree_state_json(&valid.to_string()).unwrap();
        assert!(w.trees_ready());
        let seeded = w.to_snapshot().unwrap();
        w.apply_tree_state_json(&valid.to_string()).unwrap();
        assert_eq!(w.to_snapshot().unwrap(), seeded);
        let changed =
            serde_json::json!({"height": 11, "hash": "02".repeat(32), "network": "regtest"});
        assert!(w.apply_tree_state_json(&changed.to_string()).is_err());
        assert_eq!(w.to_snapshot().unwrap(), seeded);
        let mut bad = WebWallet::from_snapshot(&seeded).unwrap();
        let wrong_parent = empty_block(12, vec![3; 32]);
        assert!(bad
            .apply_compact_block(&wrong_parent.encode_to_vec())
            .is_err());
        assert_eq!(bad.scanned_height, 11);
        assert!(bad.notes.is_empty());
        let mut parent = vec![0; 32];
        parent[31] = 1;
        let valid_block = empty_block(12, parent);
        w.apply_compact_block(&valid_block.encode_to_vec()).unwrap();
        assert_eq!(w.scanned_height, 12);
        let scanned = w.to_snapshot().unwrap();
        w.apply_tree_state_json(&valid.to_string()).unwrap();
        assert_eq!(w.to_snapshot().unwrap(), scanned);
        assert!(w.apply_tree_state_json(&changed.to_string()).is_err());
        assert_eq!(w.to_snapshot().unwrap(), scanned);
    }

    #[test]
    fn rescan_preserves_identity_and_reinitializes_birthday_trees() {
        let acct =
            account_from_mnemonic(REGTEST_FAUCET_MNEMONIC, crate::Network::Regtest, 0).unwrap();
        let mut w = WebWallet::from_account(acct, 100).unwrap();
        w.next_unified_address().unwrap();
        let address = w.unified_address.clone();
        let next = w.next_diversifier;
        w.orchard_base = 900;
        w.orchard_next = 901;
        w.scanned_height = 200;
        w.rescan_from(50).unwrap();
        assert_eq!(w.unified_address, address);
        assert_eq!(w.next_diversifier, next);
        assert!(!w.view_only);
        assert_eq!(w.birthday, 50);
        assert_eq!(w.scanned_height, 49);
        assert_eq!(w.orchard_base, 0);
        assert!(!w.trees_ready);
        assert!(w.birthday_trees.is_none());
        let bytes = w.to_snapshot().unwrap();
        assert!(w.rescan_from(0).is_err());
        assert!(w.rescan_from(51).is_err());
        assert_eq!(w.to_snapshot().unwrap(), bytes);
    }

    #[test]
    fn rescan_keeps_view_only_and_hardware_account_metadata() {
        let mut w = wallet();
        w.view_only = true;
        w.hardware = Some(HardwareAccount {
            device: "keystone".into(),
            seed_fingerprint: "07".repeat(32),
            account_index: 0,
        });
        w.rescan_from(1).unwrap();
        assert!(w.view_only);
        let hardware = w.hardware.as_ref().unwrap();
        assert_eq!(hardware.device, "keystone");
        assert_eq!(hardware.seed_fingerprint, "07".repeat(32));
        assert_eq!(hardware.account_index, 0);
        let restored = WebWallet::from_snapshot(&w.to_snapshot().unwrap()).unwrap();
        assert!(restored.view_only);
        assert_eq!(restored.hardware.unwrap().seed_fingerprint, "07".repeat(32));
    }

    #[test]
    fn rescan_refuses_unmined_payment_until_expiry() {
        let mut w = wallet();
        let id = zcash_primitives::transaction::TxId::from_bytes([7; 32]);
        let key = to_hex(id.as_ref());
        w.pending_txs.insert(id, vec![1, 2, 3]);
        w.txs.insert(
            key.clone(),
            TxAgg {
                expiry_height: Some(40),
                ..Default::default()
            },
        );
        let before = w.to_snapshot().unwrap();
        assert!(w
            .rescan_from(1)
            .unwrap_err()
            .to_string()
            .contains("rescan pending payment"));
        assert_eq!(w.to_snapshot().unwrap(), before);
        w.scanned_height = 40;
        w.rescan_from(1).unwrap();
        assert!(w.pending_txs.is_empty());
    }

    #[test]
    fn mined_signed_receipts_are_saved_but_not_broadcast_and_retention_is_bounded() {
        let mut w = wallet();
        let id = TxId::from_bytes([7; 32]);
        w.pending_txs.insert(id, vec![1, 2, 3]);
        w.txs.insert(
            to_hex(id.as_ref()),
            TxAgg {
                mined_height: Some(10),
                expiry_height: Some(20),
                ..Default::default()
            },
        );
        w.scanned_height = 10;
        assert!(w.pending_raw_txs().is_empty());
        let saved: Snapshot = serde_json::from_slice(&w.to_snapshot().unwrap()).unwrap();
        assert_eq!(saved.pending_txs.len(), 1);
        w.scanned_height = 10 + HASH_KEEP as u32 + 1;
        let pruned: Snapshot = serde_json::from_slice(&w.to_snapshot().unwrap()).unwrap();
        assert!(pruned.pending_txs.is_empty());
        w.release_expired_spends();
        assert!(w.pending_txs.is_empty());
    }

    #[test]
    fn migrate_legacy_assigns_dense_positions() {
        let mut leaves = vec![
            TreeLeaf {
                hash: LeafHash::must(&"11".repeat(32)),
                kind: 1,
                height: 10,
                position: 0,
            },
            TreeLeaf {
                hash: LeafHash::empty(),
                kind: 2,
                height: 10,
                position: 0,
            },
            TreeLeaf {
                hash: LeafHash::must(&"22".repeat(32)),
                kind: 0,
                height: 11,
                position: 0,
            },
        ];
        let next = migrate_legacy_leaf_positions(&mut leaves, 5, 5);
        assert_eq!(next, 7);
        assert_eq!(leaves[0].position, 5);
        assert_eq!(leaves[2].position, 6);
        assert!(
            !offload::is_sparse_leaves(2, 5, next),
            "legacy dense must not look like selective shard scanning"
        );
    }

    #[test]
    fn migrate_legacy_leaves_selective_scan_positions_alone() {
        let mut leaves = vec![TreeLeaf {
            hash: LeafHash::must(&"11".repeat(32)),
            kind: 1,
            height: 10,
            position: 70_000,
        }];
        let next = migrate_legacy_leaf_positions(&mut leaves, 0, 80_000);
        assert_eq!(next, 80_000);
        assert_eq!(leaves[0].position, 70_000);
    }

    #[test]
    fn rewind_below_birthday_resets_next_to_base() {
        let mut w = wallet();
        let b1 = empty_block(1, vec![0u8; 32]);
        w.apply_compact_block(&b1.encode_to_vec()).unwrap();
        w.sapling_next = SHARD_SIZE * 3;
        w.tree_sizes.push(TreeSizeMark {
            height: 1,
            sapling: SHARD_SIZE * 3,
            orchard: 0,
            ironwood: 0,
        });
        let h = w.rewind_to_height(0).unwrap();
        assert_eq!(h, 0);
        assert_eq!(w.sapling_next, w.sapling_base);
        assert!(w.tree_sizes.is_empty());
    }

    #[test]
    fn from_snapshot_migrates_pre_selective_scan_zstk1_leaves() {
        let mut w = wallet();
        let b1 = empty_block(1, vec![0u8; 32]);
        w.apply_compact_block(&b1.encode_to_vec()).unwrap();
        let hash = LeafHash::from_bytes(sapling::Node::empty_leaf().to_bytes());
        w.sapling_leaves.push(TreeLeaf {
            hash,
            kind: 1,
            height: 1,
            position: 0,
        });
        let mut v: serde_json::Value = serde_json::from_slice(&w.to_snapshot().unwrap()).unwrap();
        v["saplingNext"] = serde_json::json!(0);
        v["version"] = serde_json::json!(1);
        // Simulate a pre-selective-scan legacy v1 JSON array with zeroed positions.
        let legacy_leaves: Vec<serde_json::Value> = w
            .sapling_leaves
            .iter()
            .map(|l| {
                serde_json::json!({
                    "hash": l.hash.to_hex(),
                    "kind": l.kind,
                    "height": l.height,
                    "position": 0,
                })
            })
            .collect();
        v["saplingLeaves"] = serde_json::Value::Array(legacy_leaves);
        let restored = WebWallet::from_snapshot(&serde_json::to_vec(&v).unwrap()).unwrap();
        let hashed = restored
            .sapling_leaves
            .iter()
            .filter(|l| !l.hash.is_empty())
            .collect::<Vec<_>>();
        assert!(!hashed.is_empty());
        assert_eq!(hashed[0].position, restored.sapling_base);
        assert_eq!(
            restored.sapling_next,
            restored.sapling_base + hashed.len() as u64
        );
        assert!(!offload::is_sparse_leaves(
            hashed.len() as u64,
            restored.sapling_base,
            restored.sapling_next
        ));
    }

    #[test]
    fn rewind_restores_next_from_size_mark_not_hashed_count() {
        let mut w = wallet();
        let b1 = empty_block(1, vec![0u8; 32]);
        let b2 = empty_block(2, b1.hash.clone());
        let b3 = empty_block(3, b2.hash.clone());
        w.apply_compact_block(&b1.encode_to_vec()).unwrap();
        w.apply_compact_block(&b2.encode_to_vec()).unwrap();
        w.apply_compact_block(&b3.encode_to_vec()).unwrap();
        w.sapling_next = 70_010;
        w.tree_sizes = vec![
            TreeSizeMark {
                height: 1,
                sapling: 10,
                orchard: 0,
                ironwood: 0,
            },
            TreeSizeMark {
                height: 2,
                sapling: 70_000,
                orchard: 0,
                ironwood: 0,
            },
            TreeSizeMark {
                height: 3,
                sapling: 70_010,
                orchard: 0,
                ironwood: 0,
            },
        ];
        w.rewind_to_height(2).unwrap();
        assert_eq!(w.scanned_height(), 2);
        assert_eq!(w.sapling_next, 70_000);
        assert_eq!(w.tree_sizes.last().map(|m| m.height), Some(2));
    }

    #[test]
    fn rewind_without_hash_resets_to_birthday() {
        let mut w = wallet();
        let b1 = empty_block(1, vec![0u8; 32]);
        let b2 = empty_block(2, b1.hash.clone());
        w.apply_compact_block(&b1.encode_to_vec()).unwrap();
        w.apply_compact_block(&b2.encode_to_vec()).unwrap();
        w.block_hashes.clear();
        w.sapling_next = 70_000;
        let h = w.rewind_to_height(2).unwrap();
        assert_eq!(h, 0);
        assert_eq!(w.sapling_next, w.sapling_base);
        assert!(w.notes().is_empty());
    }

    #[test]
    fn rewind_sparse_without_marks_keeps_hash_height() {
        let mut w = wallet();
        let b1 = empty_block(1, vec![0u8; 32]);
        let b2 = empty_block(2, b1.hash.clone());
        w.apply_compact_block(&b1.encode_to_vec()).unwrap();
        w.apply_compact_block(&b2.encode_to_vec()).unwrap();
        w.tree_sizes.clear();
        w.sapling_next = 70_000;
        let h = w.rewind_to_height(2).unwrap();
        assert_eq!(h, 2, "hash at 2 must not fail-close to birthday");
        assert_eq!(w.scanned_height(), 2);
    }

    #[test]
    fn rewind_missing_height_uses_nearest_hash() {
        let mut w = wallet();
        let b1 = empty_block(1, vec![0u8; 32]);
        let b2 = empty_block(2, b1.hash.clone());
        w.apply_compact_block(&b1.encode_to_vec()).unwrap();
        w.apply_compact_block(&b2.encode_to_vec()).unwrap();
        w.block_hashes.remove(&2);
        let h = w.rewind_to_height(2).unwrap();
        assert_eq!(h, 1, "walk back to height 1, not birthday");
        assert_eq!(w.scanned_height(), 1);
    }

    #[test]
    fn apply_subtree_roots_incremental_appends() {
        let mut w = wallet();
        let h0 = "11".repeat(32);
        let h1 = "22".repeat(32);
        let n0 = w
            .apply_subtree_roots_json(
                "sapling",
                &format!(r#"{{"roots":[{{"completingHeight":100,"rootHash":"{h0}"}}]}}"#),
            )
            .unwrap();
        assert_eq!(n0, 1);
        assert_eq!(w.subtree_root_count("sapling"), 1);
        let n1 = w
            .apply_subtree_roots_json(
                "sapling",
                &format!(
                    r#"{{"startIndex":1,"roots":[{{"completingHeight":200,"rootHash":"{h1}"}}]}}"#
                ),
            )
            .unwrap();
        assert_eq!(n1, 1);
        assert_eq!(w.subtree_root_count("sapling"), 2);
        assert_eq!(w.sapling_roots[0].root_hash, h0);
        assert_eq!(w.sapling_roots[1].root_hash, h1);
    }

    #[test]
    fn roots_from_birthday_shard_drop_interior_unmarked_shards() {
        let mut w = wallet();
        let base = 3 * SHARD_SIZE + 100;
        w.orchard_base = base;
        w.orchard_next = base;
        assert_eq!(
            w.subtree_roots_start("orchard"),
            3,
            "birthday shard, not shard 0"
        );
        let leaf = MerkleHashOrchard::empty_leaf();
        let hex = to_hex(&leaf.to_bytes());
        w.apply_subtree_roots_json(
            "orchard",
            &format!(
                r#"{{"startIndex":3,"roots":[{{"completingHeight":100,"rootHash":"{hex}"}},{{"completingHeight":200,"rootHash":"{hex}"}}]}}"#
            ),
        )
        .unwrap();
        assert_eq!(w.subtree_root_count("orchard"), 5);
        assert!(w.orchard_roots[..3]
            .iter()
            .all(StoredSubtreeRoot::is_placeholder));
        assert_eq!(w.subtree_roots_start("orchard"), 5);
        // Placeholders are skipped, never parsed as roots.
        w.seed_tree_caps().unwrap();

        // Birthday shard 3 is kept, shard 4 is complete, unmarked and has a
        // root, so it is dropped; shard 5 is still open.
        let fill = |n: u64| vec![(leaf, Retention::Ephemeral); n as usize];
        w.append_orchard(10, &fill(4 * SHARD_SIZE - base)).unwrap();
        w.append_orchard(20, &fill(SHARD_SIZE)).unwrap();
        w.append_orchard(30, &fill(5)).unwrap();
        assert_eq!(w.offload.as_ref().unwrap().dropped_shards(), 1);
        assert!(w
            .orchard_leaves
            .iter()
            .all(|l| offload::shard_of(l.position) == 3));
        assert_eq!(w.orchard_next, 5 * SHARD_SIZE + 5);
    }

    #[test]
    fn settled_shards_are_pruned_once_below_the_rewind_window() {
        let mut w = wallet();
        let hex = to_hex(&MerkleHashOrchard::empty_leaf().to_bytes());
        let root = format!(r#"{{"completingHeight":100,"rootHash":"{hex}"}}"#);
        w.apply_subtree_roots_json(
            "orchard",
            &format!(r#"{{"startIndex":0,"roots":[{root},{root},{root},{root},{root}]}}"#),
        )
        .unwrap();
        let floor = 1_000;
        w.block_hashes = (floor..floor + 3).map(|h| (h, "00".into())).collect();
        w.scanned_height = floor + 2;
        w.orchard_base = 0;
        w.orchard_next = 5 * SHARD_SIZE + 1;
        let leaf = |position: u64, kind: u8, height: u32| TreeLeaf {
            hash: LeafHash::must(&hex),
            kind,
            height,
            position,
        };
        let s = SHARD_SIZE;
        w.orchard_leaves = vec![
            leaf(7, 1, 10),            // note spent below the window: pruned
            leaf(s + 7, 3, 20),        // unspent note
            leaf(2 * s + 7, 1, 30),    // spent inside the window
            leaf(3 * s + 7, 0, 40),    // no notes, but a rewind may land
            leaf(3 * s + 8, 2, floor), // on this checkpoint
            leaf(4 * s + 7, 0, 50),    // no notes, below the window: pruned
            leaf(5 * s, 0, floor + 1), // open tip shard
        ];
        let note = |mined: u32, spent_height: Option<u32>| TrackedNote {
            pool: "orchard".into(),
            txid: format!("{mined:064x}"),
            output_index: 0,
            value_zat: 1,
            nf: String::new(),
            is_change: false,
            spent: spent_height.is_some(),
            spent_in: spent_height.map(|h| format!("{h:064x}")),
            spent_height,
            mined_height: mined,
            diversifier: None,
        };
        w.notes = vec![
            note(10, Some(15)),
            note(20, None),
            note(30, Some(floor + 1)),
        ];
        w.assert_consistent_leaf_hashes().unwrap();

        w.prune_settled_shards();
        let shards: Vec<u64> = w
            .orchard_leaves
            .iter()
            .map(|l| offload::shard_of(l.position))
            .collect();
        assert_eq!(shards, [1, 2, 3, 3, 5]);
        w.assert_consistent_leaf_hashes().unwrap();

        // Unknown roots keep every shard, even a settled one.
        let mut unrooted = wallet();
        unrooted.block_hashes = w.block_hashes.clone();
        unrooted.notes = w.notes.clone();
        unrooted.orchard_next = w.orchard_next;
        unrooted.orchard_leaves = vec![leaf(7, 1, 10), leaf(5 * s, 0, floor + 1)];
        unrooted.prune_settled_shards();
        assert_eq!(unrooted.orchard_leaves.len(), 2);
        // A wallet that originally scanned without server roots is repaired
        // in place when roots become available, including at the same tip.
        unrooted
            .apply_subtree_roots_json("orchard", &format!(r#"{{"roots":[{root}]}}"#))
            .unwrap();
        assert_eq!(unrooted.orchard_leaves.len(), 1);
        assert_eq!(unrooted.orchard_leaves[0].position, 5 * s);
    }

    #[test]
    fn hydrate_finalize_skips_complete_shards() {
        let mut w = wallet();
        let h0 = to_hex(&sapling::Node::empty_leaf().to_bytes());
        w.apply_subtree_roots_json(
            "sapling",
            &format!(r#"{{"roots":[{{"completingHeight":100,"rootHash":"{h0}"}}]}}"#),
        )
        .unwrap();
        w.sapling_next = SHARD_SIZE + 2;
        w.sapling_base = 0;
        w.sapling_leaves = vec![
            TreeLeaf {
                hash: LeafHash::must(&h0),
                kind: 0,
                height: 10,
                position: 0,
            },
            TreeLeaf {
                hash: LeafHash::must(&h0),
                kind: 0,
                height: 20,
                position: SHARD_SIZE,
            },
        ];
        w.scanned_height = 20;
        let bytes = w.to_snapshot().unwrap();
        let mut restored = WebWallet::from_snapshot(&bytes).unwrap();
        assert!(
            !restored.sinsemilla_live,
            "hydrate must not replay shardtrees"
        );
        assert!(offload::is_sparse_leaves(
            hashed_leaf_count(&restored.sapling_leaves),
            restored.sapling_base,
            restored.sapling_next
        ));
        restored.finalize_scan_trees().unwrap();
        assert!(restored.sinsemilla_live);
        restored.finalize_scan_trees().unwrap();
        assert!(restored.sinsemilla_live);
    }

    #[test]
    fn checked_rewind_refuses_missing_checkpoint_without_mutating_snapshot() {
        let mut w = wallet();
        w.scanned_height = 5000;
        w.block_hashes.insert(4999, "aa".repeat(32));
        let before = w.to_snapshot().unwrap();
        assert!(w.rewind_to_height_checked(100).is_err());
        assert_eq!(w.scanned_height, 5000);
        assert_eq!(w.to_snapshot().unwrap(), before);
        assert!(w.rewind_to_height_checked(5001).is_err());
    }

    #[test]
    fn explicit_maturity_counts_only_current_unspent_notes_and_mature_change() {
        let mut w = wallet();
        w.scanned_height = 100;
        for (id, value, height, spent, change) in [
            ("old-spent", 60_000, 80, true, false),
            ("fresh-refill", 60_000, 98, false, false),
            ("fresh-change", 20_000, 100, false, true),
            ("mature-dust", 1_000, 95, false, false),
        ] {
            w.notes.push(TrackedNote {
                pool: "orchard".into(),
                txid: id.into(),
                output_index: 0,
                value_zat: value,
                nf: String::new(),
                is_change: change,
                spent,
                spent_in: None,
                spent_height: None,
                mined_height: height,
                diversifier: None,
            });
        }
        let mature = w.balance_with_confirmations(6).unwrap();
        assert_eq!(mature.orchard_available, 1_000);
        assert_eq!(mature.total_pending, 80_000);
        assert!(w.balance().orchard_available > mature.orchard_available);
        assert!(w.balance_with_confirmations(0).is_err());
        w.scanned_height = 103;
        assert_eq!(
            w.balance_with_confirmations(6).unwrap().orchard_available,
            61_000
        );
        w.scanned_height = 105;
        assert_eq!(
            w.balance_with_confirmations(6).unwrap().orchard_available,
            81_000
        );
        let restored = WebWallet::from_snapshot(&w.to_snapshot().unwrap()).unwrap();
        assert_eq!(
            restored
                .balance_with_confirmations(6)
                .unwrap()
                .orchard_available,
            81_000
        );
    }

    #[test]
    fn hydrate_paints_note_balance_before_sinsemilla() {
        let mut w = wallet();
        w.scanned_height = 3_472_882;
        w.notes.push(TrackedNote {
            pool: "orchard".into(),
            txid: "aa".into(),
            output_index: 0,
            value_zat: 701_929,
            nf: String::new(),
            is_change: false,
            spent: false,
            spent_in: None,
            spent_height: None,
            mined_height: 3_424_719,
            diversifier: None,
        });
        w.recompute_pool_fields();
        assert_eq!(w.balance().orchard_available, 701_929);
        assert_eq!(w.balance().total_pending, 0);
        let bytes = w.to_snapshot().unwrap();
        let restored = WebWallet::from_snapshot(&bytes).unwrap();
        assert!(
            !restored.sinsemilla_live,
            "hydrate must not wait on shard hashing for ZEC"
        );
        assert_eq!(restored.balance().orchard_available, 701_929);
        assert_eq!(restored.balance().total_available, 701_929);
        assert_eq!(restored.balance().total_pending, 0);
        assert_eq!(
            restored.wallet_snapshot("wasm")["balance"]["orchardAvailable"],
            701_929
        );
        let head = String::from_utf8_lossy(&bytes[..bytes.len().min(2048)]);
        assert!(
            head.contains("\"orchardAvailable\":701929"),
            "note totals must sit in the snapshot header for a 512KB peek"
        );
        assert!(
            head.find("orchardAvailable").unwrap() < head.find("\"notes\"").unwrap(),
            "header totals must precede the notes array"
        );
    }

    #[test]
    fn finalize_skips_unused_sapling_and_ironwood() {
        let mut w = wallet();
        let sap = to_hex(&sapling::Node::empty_leaf().to_bytes());
        let orch = to_hex(&MerkleHashOrchard::empty_leaf().to_bytes());
        w.sapling_leaves = (0..2_048)
            .map(|i| TreeLeaf {
                hash: LeafHash::must(&sap),
                kind: 0,
                height: 10,
                position: i,
            })
            .collect();
        w.sapling_next = 4_096; // An unused sparse prefix needs no witness.
        w.ironwood_leaves = (0..2_048)
            .map(|i| TreeLeaf {
                hash: LeafHash::must(&orch),
                kind: 0,
                height: 10,
                position: i,
            })
            .collect();
        w.ironwood_next = 2_048;
        w.orchard_leaves = vec![TreeLeaf {
            hash: LeafHash::must(&orch),
            kind: 1,
            height: 10,
            position: 0,
        }];
        w.orchard_next = 1;
        w.notes.push(TrackedNote {
            pool: "orchard".into(),
            txid: "aa".into(),
            output_index: 0,
            value_zat: 1,
            nf: String::new(),
            is_change: false,
            spent: false,
            spent_in: None,
            spent_height: None,
            mined_height: 10,
            diversifier: None,
        });
        w.scanned_height = 20;
        let mut msgs = Vec::new();
        w.finalize_scan_trees_ticking(|t| msgs.push(t.message.clone()))
            .unwrap();
        assert!(w.sinsemilla_live);
        assert!(
            msgs.iter()
                .all(|m| !m.contains("sapling") && !m.contains("ironwood")),
            "unused pools must not appear in overlay ticks: {msgs:?}"
        );
        assert!(
            shards_to_hash(&w.sapling_leaves, 0, false).is_empty(),
            "unused sapling with completed=0 must not hash the frontier"
        );
    }

    #[test]
    fn finalize_without_roots_hashes_only_note_shards() {
        let mut leaves: Vec<TreeLeaf> = (0..64)
            .map(|i| TreeLeaf {
                hash: LeafHash::must(&"11".repeat(32)),
                kind: 0,
                height: 10,
                position: SHARD_SIZE + i,
            })
            .collect();
        leaves.push(TreeLeaf {
            hash: LeafHash::must(&"22".repeat(32)),
            kind: 1,
            height: 10,
            position: 50,
        });
        let shards = shards_to_hash(&leaves, 0, true);
        assert_eq!(
            shards.len(),
            1,
            "completed=0 must not treat every shard as open"
        );
        assert!(shards.contains(&0));
        assert_eq!(count_leaves_in_shards(&leaves, &shards), 1);
        assert!(shards_to_hash(&leaves[..64], 0, false).is_empty());
    }

    #[test]
    fn finalize_disagrees_on_duplicate_leaf() {
        let mut w = wallet();
        let h0 = to_hex(&sapling::Node::empty_leaf().to_bytes());
        let h1 = to_hex(&sapling::Node::empty_root(Level::from(1)).to_bytes());
        w.sapling_leaves = vec![
            TreeLeaf {
                hash: LeafHash::must(&h0),
                kind: 1,
                height: 10,
                position: 100,
            },
            TreeLeaf {
                hash: LeafHash::must(&h1),
                kind: 0,
                height: 11,
                position: 100,
            },
        ];
        w.sapling_next = 200;
        w.scanned_height = 20;
        let err = w.finalize_scan_trees().unwrap_err().to_string();
        assert!(err.contains("selective-scan tree conflict"), "{err}");
        assert!(err.contains("100"), "{err}");
        assert!(err.contains("Wipe scan"), "{err}");
        assert_eq!(
            w.sapling_leaves.len(),
            2,
            "conflict must not drain retained leaves"
        );
        assert!(
            w.to_snapshot().is_err(),
            "failed rebuild must not be persisted"
        );
        assert!(w.finalize_scan_trees().is_err());
        w.reset_scan();
        assert!(w.to_snapshot().is_ok(), "reset recovers a failed scan");
    }

    #[test]
    fn hydrate_repairs_clobbered_next() {
        let mut w = wallet();
        w.orchard_next = 50_081_105;
        w.orchard_base = 50_081_105;
        w.scanned_height = 20;
        w.tree_sizes.push(TreeSizeMark {
            height: 20,
            sapling: 0,
            orchard: 50_200_000,
            ironwood: 0,
        });
        w.orchard_leaves.push(TreeLeaf {
            hash: LeafHash::from_bytes(MerkleHashOrchard::empty_leaf().to_bytes()),
            kind: 0,
            height: 20,
            position: 50_199_999,
        });
        let restored = WebWallet::from_snapshot(&w.to_snapshot().unwrap()).unwrap();
        assert_eq!(restored.orchard_next, 50_200_000);
    }

    #[test]
    fn apply_subtree_roots_skips_matching_cap() {
        let mut w = wallet();
        let h0 = "11".repeat(32);
        let json = format!(r#"{{"roots":[{{"completingHeight":100,"rootHash":"{h0}"}}]}}"#);
        assert_eq!(w.apply_subtree_roots_json("sapling", &json).unwrap(), 1);
        assert_eq!(w.apply_subtree_roots_json("sapling", &json).unwrap(), 1);
        assert_eq!(w.subtree_root_count("sapling"), 1);
    }

    #[test]
    fn apply_subtree_roots_fails_on_disagreement() {
        let mut w = wallet();
        let h0 = "11".repeat(32);
        let h1 = "22".repeat(32);
        w.apply_subtree_roots_json(
            "sapling",
            &format!(r#"{{"roots":[{{"completingHeight":100,"rootHash":"{h0}"}}]}}"#),
        )
        .unwrap();
        let err = w
            .apply_subtree_roots_json(
                "sapling",
                &format!(r#"{{"roots":[{{"completingHeight":100,"rootHash":"{h1}"}}]}}"#),
            )
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("selective-scan tree conflict") || err.contains("Inserted root conflicts"),
            "{err}"
        );
        assert!(err.contains("Wipe scan") || err.contains("rescan"), "{err}");
        assert!(
            w.to_snapshot().is_err(),
            "failed root import must not be persisted"
        );
    }

    #[test]
    fn finalize_does_not_reset_next_after_scan() {
        let mut w = wallet();
        w.scanned_height = 20;
        w.orchard_next = 50_200_000;
        w.orchard_leaves.push(TreeLeaf {
            hash: LeafHash::from_bytes(MerkleHashOrchard::empty_leaf().to_bytes()),
            kind: 0,
            height: 20,
            position: 50_199_999,
        });
        assert!(!w.should_adopt_frontier_sizes());
        let next = w.orchard_next;
        w.finalize_scan_trees().unwrap();
        assert_eq!(w.orchard_next, next);
    }
}
