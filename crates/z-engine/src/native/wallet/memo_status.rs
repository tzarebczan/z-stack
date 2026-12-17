//! Local evidence for history labels. This module never requests payloads or changes routing.
use super::*;
use crate::MemoStatus;
use std::collections::{BTreeMap, BTreeSet};
use zcash_client_backend::data_api::enhance_pir::{EnhancePirSuspension, EnhancePirWork};

pub(super) fn work(
    conn: &rusqlite::Connection,
    network: ZNetwork,
) -> Option<BTreeMap<TxId, MemoStatus>> {
    // Borrow the existing query-only connection: history must not migrate a store to label it.
    let db = WalletDb::from_connection(conn, network, SystemClock, new_rng())
        .with_transparent_ledger_mode(
            zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
        )
        .with_enhancement_mode(EnhancementMode::PrivateIronwood);
    let Ok(work) = db.transaction_enhancement_work() else {
        return None;
    };
    let mut pending = BTreeSet::new();
    let mut unavailable = BTreeSet::new();
    let mut discovery = BTreeSet::new();
    for item in work {
        match item {
            TransactionEnhancementWork::Public(request) => {
                pending.insert(request.txid());
            }
            TransactionEnhancementWork::Private(EnhancePirWork::Query(request)) => {
                pending.insert(request.request_id().txid());
            }
            TransactionEnhancementWork::Private(EnhancePirWork::Rediscover(request)) => {
                discovery.insert(u32::from(request.height));
            }
            TransactionEnhancementWork::Private(EnhancePirWork::Suspended(
                EnhancePirSuspension::Discovery(failure),
            )) => {
                pending.insert(failure.txid);
            }
            TransactionEnhancementWork::Private(EnhancePirWork::Suspended(
                EnhancePirSuspension::OutgoingNotRecoverable(request),
            )) => {
                unavailable.insert(request.request_id().txid());
            }
            TransactionEnhancementWork::Private(EnhancePirWork::Suspended(
                EnhancePirSuspension::Rejected(request),
            )) => {
                // Rejected three times and suspended until a rescan; neither pending
                // nor permanently unrecoverable.
                unavailable.insert(request.request_id().txid());
            }
        }
    }
    // The typed API intentionally identifies rediscovery by block. Resolve only the durable
    // private discovery jobs in those blocks, without exposing their identities to a host.
    if !discovery.is_empty() {
        let mut statement = conn.prepare("SELECT t.txid FROM ironwood_enhance_discovery_queue q JOIN transactions t ON t.id_tx=q.transaction_id JOIN ironwood_enhance_routing r ON r.transaction_id=t.id_tx WHERE t.mined_height=?1 AND r.route=0").ok()?;
        for height in discovery {
            let rows = statement
                .query_map([height], |row| row.get::<_, [u8; 32]>(0))
                .ok()?;
            for id in rows {
                pending.insert(TxId::from_bytes(id.ok()?));
            }
        }
    }
    let mut statuses: BTreeMap<_, _> = unavailable
        .into_iter()
        .map(|id| (id, MemoStatus::Unavailable))
        .collect();
    statuses.extend(pending.into_iter().map(|id| (id, MemoStatus::Pending)));
    Some(statuses)
}

/// Labels only the transactions on one history page.
///
/// A missing table or a failed read returns `None`, which history shows as
/// `Unknown`. Pending wins when a transaction is also marked unavailable.
/// `count_protected_public` is set only for an unbound loopback wallet that
/// fetches ordinary retrievals itself. Source-bound and remote wallets do not.
pub(super) fn work_for(
    conn: &rusqlite::Connection,
    txids: &[[u8; 32]],
    count_protected_public: bool,
) -> Option<BTreeMap<TxId, MemoStatus>> {
    // A discovery row whose txid does not decode means the queue cannot be
    // trusted. Returning no labels keeps the page Unknown, including an
    // authenticated-empty memo that would otherwise look finished.
    if !discovery_queue_decodes(conn) {
        return None;
    }
    let mut pending = BTreeSet::new();
    let mut unavailable = BTreeSet::new();
    for chunk in txids.chunks(64) {
        if !classify_page(
            conn,
            chunk,
            count_protected_public,
            &mut pending,
            &mut unavailable,
        ) {
            return None;
        }
    }
    let mut statuses: BTreeMap<_, _> = unavailable
        .into_iter()
        .map(|id| (id, MemoStatus::Unavailable))
        .collect();
    statuses.extend(pending.into_iter().map(|id| (id, MemoStatus::Pending)));
    Some(statuses)
}

fn discovery_queue_decodes(conn: &rusqlite::Connection) -> bool {
    let mut statement = match conn.prepare(
        "SELECT t.txid FROM ironwood_enhance_discovery_queue q JOIN transactions t ON t.id_tx = q.transaction_id",
    ) {
        Ok(statement) => statement,
        Err(_) => return false,
    };
    let mut rows = match statement.query([]) {
        Ok(rows) => rows,
        Err(_) => return false,
    };
    loop {
        match rows.next() {
            Ok(Some(row)) => {
                if row.get::<_, [u8; 32]>(0).is_err() {
                    return false;
                }
            }
            Ok(None) => return true,
            Err(_) => return false,
        }
    }
}

/// `query_type = 1` is enhancement on the pinned `zakura-client-sqlite` 0.1.0-rc7.
/// Private queues keep that build's protected-route predicate, because those
/// jobs do not run without it. A protected transaction's ordinary retrieval
/// counts only when loopback sync will run it. Otherwise it would leave an
/// unrecoverable outgoing memo looking pending.
fn classify_page(
    conn: &rusqlite::Connection,
    txids: &[[u8; 32]],
    count_protected_public: bool,
    pending: &mut BTreeSet<TxId>,
    unavailable: &mut BTreeSet<TxId>,
) -> bool {
    if txids.is_empty() {
        return true;
    }
    let marks = vec!["?"; txids.len()].join(",");
    let protected_public = if count_protected_public {
        "1=1"
    } else {
        "NOT EXISTS (SELECT 1 FROM ironwood_enhance_routing p WHERE p.transaction_id = t.id_tx AND p.route = 0)"
    };
    let sql = format!(
        "SELECT txid, kind FROM (
            SELECT t.txid AS txid, 1 AS kind
              FROM ironwood_enhance_discovery_queue q
              JOIN transactions t ON t.id_tx = q.transaction_id
              JOIN ironwood_enhance_routing r ON r.transaction_id = t.id_tx
             WHERE r.route = 0 AND t.raw IS NULL AND t.mined_height IS NOT NULL
               AND t.txid IN ({marks})
            UNION ALL
            SELECT t.txid, 1
              FROM ironwood_memo_retrieval_queue q
              JOIN ironwood_received_notes rn ON rn.id = q.received_note_id
              JOIN transactions t ON t.id_tx = rn.transaction_id
              JOIN ironwood_enhance_routing r ON r.transaction_id = t.id_tx
             WHERE r.route = 0 AND t.raw IS NULL AND t.mined_height IS NOT NULL
               AND t.txid IN ({marks})
            UNION ALL
            SELECT t.txid, 1
              FROM ironwood_enhance_metadata_queue q
              JOIN transactions t ON t.id_tx = q.transaction_id
              JOIN ironwood_enhance_routing r ON r.transaction_id = t.id_tx
             WHERE r.route = 0 AND t.raw IS NULL AND t.mined_height IS NOT NULL
               AND t.txid IN ({marks})
            UNION ALL
            SELECT t.txid, CASE WHEN q.not_recoverable = 1 THEN 0 ELSE 1 END
              FROM ironwood_enhance_outgoing_queue q
              JOIN transactions t ON t.id_tx = q.transaction_id
              JOIN ironwood_enhance_routing r ON r.transaction_id = t.id_tx
             WHERE r.route = 0 AND t.raw IS NULL AND t.mined_height IS NOT NULL
               AND t.txid IN ({marks})
            UNION ALL
            SELECT q.txid, 1
              FROM tx_retrieval_queue q
              LEFT JOIN transactions t ON t.txid = q.txid
             WHERE q.query_type = 1 AND q.txid IN ({marks})
               AND {protected_public}
        )"
    );
    let mut bound = Vec::with_capacity(txids.len() * 5);
    for _ in 0..5 {
        bound.extend(txids.iter().map(|id| id.as_slice()));
    }
    let mut statement = match conn.prepare(&sql) {
        Ok(statement) => statement,
        Err(_) => return false,
    };
    let mut rows = match statement.query(rusqlite::params_from_iter(bound)) {
        Ok(rows) => rows,
        Err(_) => return false,
    };
    loop {
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => break,
            Err(_) => return false,
        };
        let id = match row.get::<_, [u8; 32]>(0) {
            Ok(id) => id,
            Err(_) => return false,
        };
        let kind = match row.get::<_, i64>(1) {
            Ok(kind) => kind,
            Err(_) => return false,
        };
        let id = TxId::from_bytes(id);
        if kind == 0 {
            unavailable.insert(id);
        } else {
            pending.insert(id);
        }
    }
    true
}
