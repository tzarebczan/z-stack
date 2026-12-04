//! Hashed shard trees saved in the snapshot.
//!
//! `from_snapshot` used to start with no hashed trees, so the first proposal
//! on a loaded wallet re-hashed every retained leaf (8 s of single-threaded
//! Sinsemilla on a 24 MB mainnet wallet). The prove worker loads a snapshot
//! for every send, and each page reload paid it again. Saving the trees as
//! `zcash_client_sqlite` stores its shards (the same `write_shard` encoding)
//! lets a loaded wallet stay ready to spend.

use super::{from_hex, to_hex};
use crate::error::{EngineError, Result};
use incrementalmerkletree::{Address, Level, Position};
use serde::{Deserialize, Serialize};
use shardtree::store::memory::MemoryShardStore;
use shardtree::store::{Checkpoint, ShardStore, TreeState};
use shardtree::{LocatedTree, ShardTree};
use std::collections::BTreeSet;
use std::convert::Infallible;
use zcash_client_backend::serialization::shardtree::{read_shard, write_shard};
use zcash_primitives::merkle_tree::HashSer;
use zcash_protocol::consensus::BlockHeight;

/// The three pools' trees and the scan position they belong to. A loaded
/// wallet uses them only if its cursors still match.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredLiveTrees {
    /// `live_pools` when saved.
    pub pools: u8,
    pub scanned_height: u32,
    pub sapling_next: u64,
    pub orchard_next: u64,
    pub ironwood_next: u64,
    pub sapling: StoredTree,
    pub orchard: StoredTree,
    pub ironwood: StoredTree,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredTree {
    cap: String,
    shards: Vec<StoredShard>,
    checkpoints: Vec<StoredCheckpoint>,
    #[serde(default)]
    retained: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredShard {
    level: u8,
    index: u64,
    tree: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCheckpoint {
    height: u32,
    /// `None` for a checkpoint of the empty tree.
    #[serde(default)]
    position: Option<u64>,
    #[serde(default)]
    marks_removed: Vec<u64>,
}

fn infallible<T>(r: std::result::Result<T, Infallible>) -> T {
    match r {
        Ok(t) => t,
        Err(e) => match e {},
    }
}

fn io_err(e: std::io::Error) -> EngineError {
    EngineError::Message(format!("saved tree: {e}"))
}

/// `put_shard` fills every missing index with an empty tree and panics if the
/// index does not fit in `usize`. A saved shard list is only adopted when it is
/// a contiguous prefix whose last index is inside this cap.
const MAX_SHARD_INDEX: u64 = 1 << 16;

/// `read_shard` stops at the end of a valid tree and ignores anything after it.
fn read_exact_shard<H: HashSer>(bytes: &[u8]) -> Result<shardtree::PrunableTree<H>> {
    let mut cursor = std::io::Cursor::new(bytes);
    let tree = read_shard(&mut cursor).map_err(io_err)?;
    if cursor.position() != bytes.len() as u64 {
        return Err(EngineError::Message(
            "saved tree: trailing shard bytes".into(),
        ));
    }
    Ok(tree)
}

pub(crate) fn save_tree<H, const DEPTH: u8, const SHARD: u8>(
    tree: &ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>,
) -> Result<StoredTree>
where
    H: HashSer + incrementalmerkletree::Hashable + Clone + PartialEq,
{
    let store = tree.store();
    let mut cap = Vec::new();
    write_shard(&mut cap, &infallible(store.get_cap())).map_err(io_err)?;
    let mut shards = Vec::new();
    for addr in infallible(store.get_shard_roots()) {
        let Some(shard) = infallible(store.get_shard(addr)) else {
            continue;
        };
        let mut bytes = Vec::new();
        write_shard(&mut bytes, shard.root()).map_err(io_err)?;
        shards.push(StoredShard {
            level: u8::from(addr.level()),
            index: addr.index(),
            tree: to_hex(&bytes),
        });
    }
    let mut checkpoints = Vec::new();
    infallible(store.for_each_checkpoint(usize::MAX, |id, c| {
        checkpoints.push(StoredCheckpoint {
            height: u32::from(*id),
            position: match c.tree_state() {
                TreeState::Empty => None,
                TreeState::AtPosition(p) => Some(u64::from(p)),
            },
            marks_removed: c.marks_removed().iter().map(|p| u64::from(*p)).collect(),
        });
        Ok(())
    }));
    let retained = infallible(store.retained_checkpoints())
        .into_iter()
        .map(u32::from)
        .collect();
    Ok(StoredTree {
        cap: to_hex(&cap),
        shards,
        checkpoints,
        retained,
    })
}

pub(crate) fn load_tree<H, const DEPTH: u8, const SHARD: u8>(
    stored: &StoredTree,
    max_checkpoints: usize,
    max_position: u64,
) -> Result<ShardTree<MemoryShardStore<H, BlockHeight>, DEPTH, SHARD>>
where
    H: HashSer + incrementalmerkletree::Hashable + Clone + PartialEq,
{
    let bytes =
        |hex: &str| from_hex(hex).map_err(|e| EngineError::Message(format!("saved tree: {e}")));
    // The note cursor is not a shard bound: a wallet stores subtree roots for
    // shards it has not filled yet. A gap is what makes `put_shard` allocate
    // an empty tree per missing index, so the index set has to be contiguous
    // and inside the address cap.
    let _ = max_position;
    let mut indexes = BTreeSet::new();
    for s in &stored.shards {
        if s.level != SHARD {
            return Err(EngineError::Message(format!(
                "saved tree: shard level {} is not {SHARD}",
                s.level
            )));
        }
        if s.index > MAX_SHARD_INDEX {
            return Err(EngineError::Message(
                "saved tree: shard index is not addressable".into(),
            ));
        }
        if !indexes.insert(s.index) {
            return Err(EngineError::Message("saved tree: duplicate shard".into()));
        }
    }
    if let Some(last) = indexes.iter().next_back().copied() {
        if indexes.len() as u64 != last + 1 {
            return Err(EngineError::Message("saved tree: shard gap".into()));
        }
    }
    let mut store = MemoryShardStore::empty();
    let mut shards = stored.shards.clone();
    shards.sort_by_key(|s| s.index);
    for s in &shards {
        let addr = Address::from_parts(Level::from(s.level), s.index);
        let root = read_exact_shard(&bytes(&s.tree)?)?;
        let shard = LocatedTree::from_parts(addr, root).map_err(|at| {
            EngineError::Message(format!("saved tree: shard {addr:?} overflows at {at:?}"))
        })?;
        infallible(store.put_shard(shard));
    }
    infallible(store.put_cap(read_exact_shard(&bytes(&stored.cap)?)?));
    for c in &stored.checkpoints {
        let state = match c.position {
            None => TreeState::Empty,
            Some(p) => TreeState::AtPosition(Position::from(p)),
        };
        let removed: BTreeSet<Position> =
            c.marks_removed.iter().map(|p| Position::from(*p)).collect();
        infallible(store.add_checkpoint(
            BlockHeight::from_u32(c.height),
            Checkpoint::from_parts(state, removed),
        ));
    }
    for h in &stored.retained {
        infallible(store.add_retained_checkpoint(BlockHeight::from_u32(*h)));
    }
    Ok(ShardTree::new(store, max_checkpoints))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn empty_saved() -> StoredTree {
        let tree = ShardTree::<MemoryShardStore<sapling::Node, BlockHeight>, 32, 16>::new(
            MemoryShardStore::empty(),
            1,
        );
        save_tree(&tree).unwrap()
    }

    fn message<T>(result: Result<T>) -> String {
        match result {
            Ok(_) => panic!("expected an error"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn saved_tree_round_trips_and_rejects_undecodable_shards() {
        let stored = empty_saved();
        load_tree::<sapling::Node, 32, 16>(&stored, 1, 0).unwrap();

        let mut truncated = stored.clone();
        let mut cap = from_hex(&truncated.cap).unwrap();
        cap.pop();
        truncated.cap = to_hex(&cap);
        assert!(
            message(load_tree::<sapling::Node, 32, 16>(&truncated, 1, 0)).contains("saved tree"),
            "a truncated cap must not load"
        );

        let mut trailing = stored.clone();
        let mut cap = from_hex(&trailing.cap).unwrap();
        cap.push(0);
        trailing.cap = to_hex(&cap);
        assert!(message(load_tree::<sapling::Node, 32, 16>(&trailing, 1, 0))
            .contains("trailing shard bytes"));

        let mut huge = stored.clone();
        huge.shards.push(StoredShard {
            level: 16,
            index: (1 << 16) + 1,
            tree: stored.cap.clone(),
        });
        assert!(
            message(load_tree::<sapling::Node, 32, 16>(&huge, 1, u64::MAX))
                .contains("not addressable")
        );

        let mut gapped = stored.clone();
        gapped.shards = vec![
            StoredShard {
                level: 16,
                index: 0,
                tree: stored.cap.clone(),
            },
            StoredShard {
                level: 16,
                index: 2,
                tree: stored.cap.clone(),
            },
        ];
        assert!(message(load_tree::<sapling::Node, 32, 16>(&gapped, 1, 1 << 20)).contains("gap"));

        let mut wrong_level = stored.clone();
        wrong_level.shards.push(StoredShard {
            level: 0,
            index: 0,
            tree: stored.cap.clone(),
        });
        assert!(
            message(load_tree::<sapling::Node, 32, 16>(&wrong_level, 1, 1 << 20))
                .contains("shard level")
        );
    }
}
