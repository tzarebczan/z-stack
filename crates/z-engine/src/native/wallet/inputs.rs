//! What a signed payment spends, and whether the scanned chain spent it. See `crate::inputs`.
use super::*;
use crate::inputs::{
    confirmations_cutoff, validate_min_confirmations, Input, InputPool, InputsSpent,
    OwnedShieldedAddress, PaymentInputs, ReceivedAt,
};
use rusqlite::{params, OptionalExtension};

fn failed(_: rusqlite::Error) -> EngineError {
    // SQL errors can quote the values of a query.
    EngineError::WalletDb("payment inputs were not read".into())
}

fn read_only(path: &Path) -> Result<rusqlite::Connection> {
    let conn =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(failed)?;
    conn.busy_timeout(Duration::from_secs(5)).map_err(failed)?;
    Ok(conn)
}

impl NativeWallet {
    /// What a signed, unmined payment of this wallet spends. Read it between
    /// [`Self::sign_payment`] and [`Self::submit_payment`], to save it before anything is
    /// sent. Names only the wallet's own inputs, not the dummies that pad a bundle.
    pub fn payment_inputs(&self, txid: &str) -> Result<PaymentInputs> {
        let unknown = || EngineError::Message("unknown_payment".into());
        let id = TxId::from_hex(txid.trim()).ok_or_else(unknown)?;
        let _lease = database_lease::shared(&self.paths.data_db)?;
        let mut conn = read_only(&self.paths.data_db)?;
        let conn = conn.transaction().map_err(failed)?;
        let row: Option<(i64, Option<u64>, Option<u32>)> = conn
            .query_row(
                "SELECT id_tx, fee, expiry_height FROM transactions
                 WHERE txid = ?1 AND created IS NOT NULL AND raw IS NOT NULL
                   AND mined_height IS NULL",
                [id.as_ref()],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(failed)?;
        let Some((id_tx, Some(fee_zat), Some(expiry_height))) = row else {
            return Err(unknown());
        };
        let mut inputs = Vec::new();
        for pool in InputPool::ALL {
            let pool = pool.name();
            let mut notes = conn
                .prepare(&format!(
                    "SELECT lower(hex(n.nf)) FROM {pool}_received_note_spends s
                     JOIN {pool}_received_notes n ON n.id = s.{pool}_received_note_id
                     WHERE s.transaction_id = ?1 ORDER BY n.id"
                ))
                .map_err(failed)?;
            for nf in notes
                .query_map([id_tx], |row| row.get::<_, String>(0))
                .map_err(failed)?
            {
                let nf = nf.map_err(failed)?;
                if nf.len() != 64 {
                    return Err(unknown());
                }
                inputs.push(Input::note(pool, &nf));
            }
        }
        let mut coins = conn
            .prepare(
                "SELECT t.txid, o.output_index FROM transparent_received_output_spends s
                 JOIN transparent_received_outputs o ON o.id = s.transparent_received_output_id
                 JOIN transactions t ON t.id_tx = o.transaction_id
                 WHERE s.transaction_id = ?1 ORDER BY o.id",
            )
            .map_err(failed)?;
        for coin in coins
            .query_map([id_tx], |row| {
                Ok((row.get::<_, [u8; 32]>(0)?, row.get::<_, u32>(1)?))
            })
            .map_err(failed)?
        {
            let (parent, index) = coin.map_err(failed)?;
            inputs.push(Input::outpoint(&TxId::from_bytes(parent), index));
        }
        if inputs.is_empty() {
            return Err(unknown());
        }
        Ok(PaymentInputs {
            fee_zat,
            expiry_height,
            inputs,
        })
    }

    /// Whether the blocks that this wallet read leave each input unspent. No network activity.
    ///
    /// Never says that an input is spent, or by what: the library stores a node's answer
    /// about a transaction in the same columns as what the scan read. It also answers `None`
    /// whenever any stored spender of the note exists (mined or unmined), because a stored
    /// spender with `expiry_height = 0` or a node-reported height can hide a later spend from
    /// the scanner even after a rewind. Transparent coins are always unknown: compact scanning
    /// does not read their spends, and only a server lists them as unspent.
    pub fn inputs_spent(&self, names: &[String]) -> Result<InputsSpent> {
        let inputs = Input::parse_all(names)?;
        let _lease = database_lease::shared(&self.paths.data_db)?;
        let before = self.scanned_height()?;
        let spent: Vec<_> = {
            let mut conn = read_only(&self.paths.data_db)?;
            let conn = conn.transaction().map_err(failed)?;
            inputs
                .iter()
                .map(|input| {
                    let unspent = match input {
                        Input::Note { pool, nf } => note_unspent(&conn, *pool, nf, before)?,
                        Input::Outpoint { .. } => false,
                    };
                    Ok((unspent.then_some(false), None))
                })
                .collect::<Result<_>>()?
        };
        // A rewind meanwhile means that less was read.
        Ok(InputsSpent::new(before.min(self.scanned_height()?), spent))
    }

    /// Total zatoshis received on one of this wallet's shielded addresses in scanned blocks at
    /// least `min_confirmations` deep (including spent notes). No network activity.
    ///
    /// Returns `Ok(None)` when the wallet has not scanned any block at or above its birthday.
    /// Counts only notes placed by real block scanning whose transaction is anchored in
    /// `ext_scanned_txs_v1` at a height still in the wallet's current chain (`<= cutoff`).
    /// Refuses any address that does not belong to this wallet.
    pub fn received_at(&self, address: &str, min_confirmations: u32) -> Result<Option<ReceivedAt>> {
        let min_confirmations = validate_min_confirmations(min_confirmations)?;
        let ufvk_str = self.viewing_key()?;
        let ufvk = UnifiedFullViewingKey::decode(&self.network, ufvk_str.trim())
            .map_err(|_| EngineError::WalletDb("payment inputs were not read".into()))?;
        let owned = OwnedShieldedAddress::verify(self.network, &ufvk, address)?;
        let _lease = database_lease::shared(&self.paths.data_db)?;
        let before = self.scanned_height()?;
        if before == 0 || before < self.birthday_height() {
            return Ok(None);
        }
        let received_zat = {
            let mut conn = read_only(&self.paths.data_db)?;
            let conn = conn.transaction().map_err(failed)?;
            if !has_scanned_txs_table(&conn)? {
                0
            } else if let Some(cutoff) = confirmations_cutoff(before, min_confirmations) {
                sum_scanned_received(&conn, &owned, cutoff)?
            } else {
                0
            }
        };
        let after = self.scanned_height()?;
        if after == 0 || after < before || after < self.birthday_height() {
            return Ok(None);
        }
        Ok(Some(ReceivedAt {
            height: before,
            received_zat,
        }))
    }
}

/// Extension table recording transaction inclusion heights observed ONLY by compact block
/// scanning (never by coin lists, PIR, or node `set_transaction_status`). A trigger on
/// `blocks` (`AFTER DELETE`) clears rows automatically on any `truncate_to_height` rewind.
pub(in crate::native) const SCANNED_TXS_SCHEMA: &str =
    "CREATE TABLE IF NOT EXISTS ext_scanned_txs_v1 (
         txid BLOB PRIMARY KEY,
         height INTEGER NOT NULL CHECK (height > 0),
         block_hash BLOB NOT NULL CHECK (length(block_hash) = 32)
     );
     CREATE INDEX IF NOT EXISTS idx_ext_scanned_txs_v1_height
         ON ext_scanned_txs_v1(height);
     CREATE TRIGGER IF NOT EXISTS ext_scanned_txs_v1_block_delete
         AFTER DELETE ON blocks
         BEGIN
             DELETE FROM ext_scanned_txs_v1 WHERE height = OLD.height;
         END;
     CREATE TRIGGER IF NOT EXISTS ext_scanned_txs_v1_tx_unmine
         AFTER UPDATE OF mined_height ON transactions
         WHEN NEW.mined_height IS NULL
         BEGIN
             DELETE FROM ext_scanned_txs_v1 WHERE txid = NEW.txid;
         END;";

/// Install the scanned-inclusion evidence table and rewind triggers on a writable connection.
pub(in crate::native) fn ensure_scanned_txs_schema(
    conn: &rusqlite::Connection,
) -> std::result::Result<(), rusqlite::Error> {
    let has_blocks: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='blocks')",
        [],
        |r| r.get(0),
    )?;
    if !has_blocks {
        return Ok(());
    }
    conn.execute_batch(SCANNED_TXS_SCHEMA)
}

/// Record scanned transaction inclusions inside an active `ExtensionTransaction` (same SQLite
/// transaction as `put_blocks` / `put_blocks_rows`).
pub(in crate::native) fn record_scanned_txs(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    entries: &[(TxId, u32, [u8; 32])],
) -> std::result::Result<(), rusqlite::Error> {
    if entries.is_empty() {
        return Ok(());
    }
    for (txid, height, hash) in entries {
        if *height == 0 {
            continue;
        }
        ext.execute(
            "INSERT INTO ext_scanned_txs_v1 (txid, height, block_hash)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(txid) DO UPDATE
             SET height = excluded.height, block_hash = excluded.block_hash",
            params![txid.as_ref(), height, hash.as_slice()],
        )?;
    }
    Ok(())
}

fn has_scanned_txs_table(conn: &rusqlite::Connection) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='ext_scanned_txs_v1')",
        [],
        |r| r.get(0),
    )
    .map_err(failed)
}

/// Read the verified scanned inclusion height of `txid` (must lie at or below `scanned` and,
/// if `blocks` still retains that height, match its hash).
pub(in crate::native) fn scanned_mined_height_for(
    conn: &rusqlite::Connection,
    txid: &[u8; 32],
    scanned: u32,
) -> Option<u32> {
    if !has_scanned_txs_table(conn).ok()? {
        return None;
    }
    conn.query_row(
        "SELECT s.height
         FROM ext_scanned_txs_v1 s
         JOIN transactions t ON t.txid = s.txid
         LEFT JOIN blocks b ON b.height = s.height
         WHERE s.txid = ?1
           AND t.mined_height IS NOT NULL
           AND s.height > 0
           AND s.height <= ?2
           AND (b.height IS NULL OR b.hash = s.block_hash)",
        params![txid.as_slice(), scanned],
        |r| r.get(0),
    )
    .optional()
    .ok()
    .flatten()
}

fn sum_scanned_received(
    conn: &rusqlite::Connection,
    owned: &OwnedShieldedAddress,
    cutoff: u32,
) -> Result<u64> {
    let mut total = 0u64;
    let sum_pool = |pool: &str, diversifier: &[u8; 11]| -> Result<u64> {
        // Count only external-scope notes placed by real block scanning (commitment_tree_position
        // IS NOT NULL) whose transaction has scanned evidence <= cutoff matching blocks.hash if
        // retained. Includes spent notes.
        let val: i64 = conn
            .query_row(
                &format!(
                    "SELECT COALESCE(SUM(n.value), 0)
                     FROM {pool}_received_notes n
                     JOIN transactions t ON t.id_tx = n.transaction_id
                     JOIN ext_scanned_txs_v1 s ON s.txid = t.txid
                     LEFT JOIN blocks b ON b.height = s.height
                     WHERE n.diversifier = ?1
                       AND n.is_change = 0
                       AND (n.recipient_key_scope IS NULL OR n.recipient_key_scope = 0)
                       AND n.commitment_tree_position IS NOT NULL
                       AND t.mined_height IS NOT NULL
                       AND s.height > 0
                       AND s.height <= ?2
                       AND (b.height IS NULL OR b.hash = s.block_hash)"
                ),
                params![diversifier.as_slice(), cutoff],
                |r| r.get(0),
            )
            .map_err(failed)?;
        Ok(val.max(0) as u64)
    };
    if let Some(div) = &owned.orchard_diversifier {
        total = total.saturating_add(sum_pool("orchard", div)?);
        total = total.saturating_add(sum_pool("ironwood", div)?);
    }
    if let Some(div) = &owned.sapling_diversifier {
        total = total.saturating_add(sum_pool("sapling", div)?);
    }
    Ok(total)
}

/// Whether the scan placed this note in the chain and it has no stored spender at all.
pub(in crate::native) fn note_unspent(
    conn: &rusqlite::Connection,
    pool: InputPool,
    nf: &[u8; 32],
    scanned: u32,
) -> Result<bool> {
    let pool = pool.name();
    // A note above the filled blocks is known, but what follows it is not. Any stored spender
    // row (mined or unmined) makes the note unknown, because the SQLite scanner can skip a
    // note's nullifier when a stored spender has expiry_height = 0 or a node-reported height.
    conn.query_row(
        &format!(
            "SELECT EXISTS (
                 SELECT 1 FROM {pool}_received_notes n
                 JOIN transactions t ON t.id_tx = n.transaction_id
                 WHERE n.nf = ?1 AND n.commitment_tree_position IS NOT NULL
                   AND t.mined_height <= ?2
             ) AND NOT EXISTS (
                 SELECT 1 FROM {pool}_received_notes n
                 JOIN {pool}_received_note_spends s ON s.{pool}_received_note_id = n.id
                 WHERE n.nf = ?1
             )"
        ),
        params![nf.as_slice(), scanned],
        |row| row.get(0),
    )
    .map_err(failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::wallet::tests::{fixture_account, fixture_wallet};
    use zcash_client_backend::data_api::{TransactionStatus, WalletWrite};

    struct Fixture {
        _root: tempfile::TempDir,
        wallet: NativeWallet,
        conn: rusqlite::Connection,
    }

    /// The coin and the note were received at 50, and P (8) and Q (9) both spend them.
    fn fixture() -> Fixture {
        let root = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(root.path());
        let (key, birthday) = fixture_account();
        wallet.replace_scan_db(&key, &birthday).unwrap();
        let conn = rusqlite::Connection::open(&wallet.paths.data_db).unwrap();
        let fixture = Fixture {
            _root: root,
            wallet,
            conn,
        };
        fixture.scan_to(100);
        let run = |sql: &str, id: u8| {
            fixture.conn.execute(sql, [[id; 32].as_slice()]).unwrap();
        };
        run(
            "INSERT INTO transactions (txid,mined_height,min_observed_height) VALUES (?1,50,1)",
            1,
        );
        // A server listed the coin as unspent, far beyond what was scanned.
        run("INSERT INTO transparent_received_outputs (transaction_id,output_index,account_id,address,script,value_zat,address_id,max_observed_unspent_height)
             SELECT (SELECT id_tx FROM transactions WHERE txid=?1),0,account_id,'fixture',x'51',10000,id,5000 FROM addresses LIMIT 1", 1);
        run("INSERT INTO sapling_received_notes (transaction_id,output_index,account_id,diversifier,value,rcm,nf,is_change,commitment_tree_position)
             SELECT id_tx,0,(SELECT id FROM accounts LIMIT 1),zeroblob(11),5000,zeroblob(32),?1,0,7 FROM transactions WHERE txid=?1", 1);
        for id in [8u8, 9] {
            run("INSERT INTO transactions (txid,created,raw,expiry_height,min_observed_height) VALUES (?1,'2026-12-24',x'00',140,1)", id);
            run("INSERT INTO sapling_received_note_spends (sapling_received_note_id,transaction_id) SELECT c.id,t.id_tx FROM sapling_received_notes c, transactions t WHERE t.txid=?1", id);
            run("INSERT INTO transparent_received_output_spends (transparent_received_output_id,transaction_id) SELECT c.id,t.id_tx FROM transparent_received_outputs c, transactions t WHERE t.txid=?1", id);
        }
        fixture
    }

    impl Fixture {
        fn scan_to(&self, height: u32) {
            self.conn
                .execute_batch(&format!(
                    "INSERT OR IGNORE INTO blocks (height,hash,time,sapling_tree) VALUES ({height},zeroblob(32),0,X'000000');
                     DELETE FROM scan_queue;
                     INSERT INTO scan_queue (block_range_start,block_range_end,priority) VALUES ({},{},10);",
                    self.wallet.birthday_height(),
                    height + 1
                ))
                .unwrap();
        }

        /// As the wallet stores a node's answer about one of its payments.
        fn node_says(&self, id: u8, status: TransactionStatus) {
            let mut db = self.wallet.open_db().unwrap();
            db.set_transaction_status(TxId::from_bytes([id; 32]), status)
                .unwrap();
        }

        fn ask(&self) -> InputsSpent {
            let note = Input::note("sapling", &crate::web::to_hex(&[1; 32]));
            let coin = Input::outpoint(&TxId::from_bytes([1; 32]), 0);
            self.wallet.inputs_spent(&[note, coin]).unwrap()
        }
    }

    /// The node had Q in block 101, which was then replaced, and P was mined at 105.
    #[test]
    fn a_node_cannot_make_a_payment_a_spender() {
        let f = fixture();
        // Stored spenders (even unmined) keep native unknown.
        assert_eq!(f.ask().spent, [None, None], "reserved");
        let unknown = |when: &str| {
            let answer = f.ask();
            assert_eq!(
                (answer.spent, answer.spent_by),
                (vec![None, None], vec![None, None]),
                "{when}"
            );
        };
        f.node_says(9, TransactionStatus::Mined(101.into()));
        unknown("the node is one block ahead");
        f.node_says(9, TransactionStatus::NotInMainChain);
        unknown("the node takes it back");
        f.scan_to(300);
        unknown("the wallet read on");
        // What the scanner writes for P. A node's answer can leave the same row behind.
        f.conn
            .execute(
                "UPDATE transactions SET mined_height=105,tx_index=1 WHERE txid=?1",
                [[8u8; 32].as_slice()],
            )
            .unwrap();
        unknown("P was mined after all");
        f.scan_to(1_200);
        unknown("1,000 blocks later");
    }

    #[test]
    fn a_note_that_the_scan_did_not_place_is_unknown() {
        let f = fixture();
        // Still has stored spenders P and Q -> unknown.
        assert_eq!(f.ask().spent[0], None, "with stored spenders");
        f.conn
            .execute("DELETE FROM sapling_received_note_spends", [])
            .unwrap();
        assert_eq!(f.ask().spent[0], Some(false), "without any stored spender");
        let received_at = |height: u32| {
            f.conn
                .execute(
                    "UPDATE transactions SET mined_height=?1 WHERE txid=?2",
                    params![height, [1u8; 32].as_slice()],
                )
                .unwrap();
        };
        received_at(101);
        assert_eq!(f.ask().spent[0], None, "above the filled blocks");
        received_at(100);
        assert_eq!(f.ask().spent[0], Some(false));
        f.conn
            .execute(
                "UPDATE sapling_received_notes SET commitment_tree_position=NULL",
                [],
            )
            .unwrap();
        assert_eq!(f.ask().spent[0], None);
    }

    /// Requirement 3 regression test (from 0ab78de-probes.patch `review_abandon`,
    /// "node had Q at 14, sync rewinds first"): normal sync rewinds first, P is recorded at 9,
    /// removing P is refused, and inputs_spent stays null.
    #[test]
    fn normal_sync_rewind_records_p_at_9_refuses_abandon_and_keeps_inputs_spent_null() {
        use crate::native::selective_scan::{
            self,
            tests::{compact_at, empty_state, pay_orchard, test_ufvk},
            NativeOffload,
        };
        let root = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(root.path());
        let (key, birthday) = fixture_account();
        wallet.replace_scan_db(&key, &birthday).unwrap();
        let mut db = wallet.open_db().unwrap();
        db.update_chain_tip(3000.into()).unwrap();
        let sql = rusqlite::Connection::open(&wallet.paths.data_db).unwrap();

        let mut blocks: Vec<_> = (1..=8).map(compact_at).collect();
        pay_orchard(&mut blocks[0], &test_ufvk(7));
        crate::scan::ensure_compact_chain_metadata(&mut blocks, 0, 0, 0);
        let mut off = NativeOffload::new(0, 0, 0);
        let (_, state) = selective_scan::scan_batch(
            ZNetwork::Regtest,
            &mut db,
            &empty_state(0),
            1.into(),
            &blocks,
            &mut off,
            None,
        )
        .unwrap()
        .unwrap();
        selective_scan::flush_remaining(&mut db, &mut off).unwrap();

        let nf: [u8; 32] = sql
            .query_row("SELECT nf FROM orchard_received_notes", [], |r| r.get(0))
            .unwrap();
        let pending = |id: u8, expiry: u32| {
            sql.execute(
                "INSERT INTO transactions (txid,created,raw,expiry_height,min_observed_height)
                 VALUES (?1,'2026-12-24',x'00',?2,1)",
                params![[id; 32].as_slice(), expiry],
            )
            .unwrap();
            sql.execute(
                "INSERT INTO orchard_received_note_spends (orchard_received_note_id,transaction_id)
                 SELECT n.id,t.id_tx FROM orchard_received_notes n, transactions t WHERE t.txid=?1",
                [[id; 32].as_slice()],
            )
            .unwrap();
        };
        pending(8, 40);
        pending(9, 40);
        // Node had Q at 14; normal sync rewinds to last filled height (8) before scanning 9..=1200.
        db.set_transaction_status(
            TxId::from_bytes([9; 32]),
            TransactionStatus::Mined(14.into()),
        )
        .unwrap();
        db.truncate_to_height(8.into()).unwrap();

        let mut next: Vec<_> = (9..=1200).map(compact_at).collect();
        pay_orchard(&mut next[0], &test_ufvk(8));
        next[0].vtx[0].actions[0].nullifier = nf.to_vec();
        next[0].vtx[0].txid = vec![8; 32];
        let mut off = NativeOffload::new(0, 0, 0);
        assert!(selective_scan::scan_batch(
            ZNetwork::Regtest,
            &mut db,
            &state,
            9.into(),
            &next,
            &mut off,
            None,
        )
        .unwrap()
        .is_ok());
        selective_scan::flush_remaining(&mut db, &mut off).unwrap();

        let p_id = TxId::from_bytes([8; 32]).to_string();
        let q_id = TxId::from_bytes([9; 32]).to_string();
        let p_row = wallet.transaction(&p_id).unwrap().unwrap();
        assert_eq!(p_row.mined_height, Some(9));
        assert_eq!(p_row.scanned_mined_height, Some(9));

        // Removing P is refused because it was mined at 9.
        assert_eq!(
            wallet.abandon_expired(&p_id).unwrap_err().to_string(),
            "history_remove_refused"
        );
        // Removing expired unmined Q succeeds, and inputs_spent stays null because P is still stored.
        assert!(wallet.abandon_expired(&q_id).unwrap());
        let note_input = Input::note("orchard", &crate::web::to_hex(&nf));
        let answer = wallet.inputs_spent(&[note_input]).unwrap();
        assert_eq!((answer.spent, answer.spent_by), (vec![None], vec![None]));
    }

    #[test]
    fn native_received_at_and_scanned_mined_height_require_scanned_blocks() {
        use crate::keys::{unified_address_at, InvalidDiversifier, UaReceiverSet};
        use crate::native::selective_scan::{
            self,
            tests::{compact_at, empty_state, pay_orchard, test_ufvk},
            NativeOffload,
        };
        let root = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(root.path());
        let (key, birthday) = fixture_account();
        wallet.replace_scan_db(&key, &birthday).unwrap();
        let ufvk = wallet.viewing_key().unwrap();
        let addr0 = unified_address_at(
            &ufvk,
            crate::Network::Regtest,
            UaReceiverSet::Orchard,
            0,
            InvalidDiversifier::Reject,
            false,
        )
        .unwrap()
        .address;
        let addr5 = unified_address_at(
            &ufvk,
            crate::Network::Regtest,
            UaReceiverSet::Orchard,
            5,
            InvalidDiversifier::Reject,
            false,
        )
        .unwrap()
        .address;
        let stranger = unified_address_at(
            &test_ufvk(8).encode(&ZNetwork::Regtest).unwrap(),
            crate::Network::Regtest,
            UaReceiverSet::Orchard,
            0,
            InvalidDiversifier::Reject,
            false,
        )
        .unwrap()
        .address;

        // Unscanned -> None for our address, error for stranger / invalid / minConfirmations == 0.
        assert_eq!(wallet.received_at(&addr0, 1).unwrap(), None);
        assert!(wallet.received_at(&addr0, 0).is_err());
        assert!(wallet.received_at(&stranger, 1).is_err());
        assert!(wallet.received_at("not-an-address", 1).is_err());

        // Scan blocks 1..=10 with a real Orchard note to addr0 (index 0) at height 5.
        let mut db = wallet.open_db().unwrap();
        db.update_chain_tip(1_100.into()).unwrap();
        let mut blocks: Vec<_> = (1..=10).map(compact_at).collect();
        pay_orchard(&mut blocks[4], &key);
        crate::scan::ensure_compact_chain_metadata(&mut blocks, 0, 0, 0);
        let mut off = NativeOffload::new(0, 0, 0);
        let (_, state) = selective_scan::scan_batch(
            ZNetwork::Regtest,
            &mut db,
            &empty_state(0),
            1.into(),
            &blocks,
            &mut off,
            None,
        )
        .unwrap()
        .unwrap();
        selective_scan::flush_remaining(&mut db, &mut off).unwrap();

        let sql = rusqlite::Connection::open(&wallet.paths.data_db).unwrap();
        let (txid, value, nf): ([u8; 32], u64, [u8; 32]) = sql
            .query_row(
                "SELECT t.txid, n.value, n.nf FROM orchard_received_notes n
                 JOIN transactions t ON t.id_tx = n.transaction_id",
                [],
                |r| Ok((r.get(0)?, r.get::<_, i64>(1)? as u64, r.get(2)?)),
            )
            .unwrap();
        let tx_display = TxId::from_bytes(txid).to_string();

        // Scanned note has scanned_mined_height == 5.
        let row = wallet.transaction(&tx_display).unwrap().unwrap();
        assert_eq!(row.mined_height, Some(5));
        assert_eq!(row.scanned_mined_height, Some(5));

        // At height 10: 6 confirmations (10 - 5 + 1 = 6).
        assert_eq!(
            wallet.received_at(&addr0, 6).unwrap(),
            Some(crate::inputs::ReceivedAt {
                height: 10,
                received_zat: value,
            })
        );
        assert_eq!(
            wallet.received_at(&addr0, 7).unwrap(),
            Some(crate::inputs::ReceivedAt {
                height: 10,
                received_zat: 0,
            })
        );
        // Another diversified address of the same wallet sees 0.
        assert_eq!(
            wallet.received_at(&addr5, 1).unwrap(),
            Some(crate::inputs::ReceivedAt {
                height: 10,
                received_zat: 0,
            })
        );

        // Lying server claims an earlier mined_height (1) directly on transactions ->
        // must NOT make the note appear 10 confirmations deep, and must NOT change scanned_mined_height!
        sql.execute(
            "UPDATE transactions SET block = NULL, mined_height = 1, min_observed_height = 1 WHERE txid = ?1",
            [txid.as_slice()],
        )
        .unwrap();
        assert_eq!(
            wallet.received_at(&addr0, 7).unwrap(),
            Some(crate::inputs::ReceivedAt {
                height: 10,
                received_zat: 0,
            })
        );
        assert_eq!(
            wallet
                .transaction(&tx_display)
                .unwrap()
                .unwrap()
                .scanned_mined_height,
            Some(5)
        );
        // Restore mined_height = 5 / block = 5 so reorg test is clean.
        sql.execute(
            "UPDATE transactions SET block = 5, mined_height = 5 WHERE txid = ?1",
            [txid.as_slice()],
        )
        .unwrap();

        // Server-only mined status on a pending payment never sets scanned_mined_height!
        let fake = [0x44u8; 32];
        sql.execute(
            "INSERT INTO transactions (txid,created,raw,expiry_height,min_observed_height)
             VALUES (?1,'2026-12-24',x'00',140,1)",
            [fake.as_slice()],
        )
        .unwrap();
        // Attach a spend row so `v_transactions` associates `fake` with the account.
        sql.execute(
            "INSERT INTO orchard_received_note_spends (orchard_received_note_id, transaction_id)
             SELECT n.id, t.id_tx FROM orchard_received_notes n, transactions t WHERE t.txid = ?1",
            [fake.as_slice()],
        )
        .unwrap();
        db.set_transaction_status(TxId::from_bytes(fake), TransactionStatus::Mined(6.into()))
            .unwrap();
        let fake_row = wallet
            .transaction(&TxId::from_bytes(fake).to_string())
            .unwrap()
            .unwrap();
        assert_eq!(fake_row.mined_height, Some(6));
        assert_eq!(fake_row.scanned_mined_height, None);
        sql.execute(
            "DELETE FROM orchard_received_note_spends WHERE transaction_id = (SELECT id_tx FROM transactions WHERE txid = ?1)",
            [fake.as_slice()],
        )
        .unwrap();

        // Spend the note at height 11, then scan to height 1004 (1,000 confirmations past 5).
        let mut more: Vec<_> = (11..=1_004).map(compact_at).collect();
        pay_orchard(&mut more[0], &test_ufvk(8));
        more[0].vtx[0].actions[0].nullifier = nf.to_vec();
        more[0].vtx[0].txid = vec![0x55; 32];
        let mut off = NativeOffload::new(0, 0, 0);
        assert!(selective_scan::scan_batch(
            ZNetwork::Regtest,
            &mut db,
            &state,
            11.into(),
            &more,
            &mut off,
            None,
        )
        .unwrap()
        .is_ok());
        selective_scan::flush_remaining(&mut db, &mut off).unwrap();
        // Spent note still counts in received_at at 1,000 confirmations!
        assert_eq!(
            wallet.received_at(&addr0, 1_000).unwrap(),
            Some(crate::inputs::ReceivedAt {
                height: 1_004,
                received_zat: value,
            })
        );
        assert_eq!(
            wallet.received_at(&addr0, 1_001).unwrap(),
            Some(crate::inputs::ReceivedAt {
                height: 1_004,
                received_zat: 0,
            })
        );

        // Reorg before height 5 clears both received_at and scanned_mined_height, even if empty
        // replacement blocks advance past height 5 AND a lying server stamps Mined(5)!
        db.truncate_to_height(4.into()).unwrap();
        // Verify ext_scanned_txs_v1 row was removed by the rewind triggers.
        let remaining: i64 = sql
            .query_row(
                "SELECT COUNT(*) FROM ext_scanned_txs_v1 WHERE txid = ?1",
                [txid.as_slice()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(remaining, 0, "rewind must clear ext_scanned_txs_v1");
        db.set_transaction_status(TxId::from_bytes(txid), TransactionStatus::Mined(5.into()))
            .unwrap();
        assert_eq!(
            wallet.received_at(&addr0, 1).unwrap(),
            Some(crate::inputs::ReceivedAt {
                height: 4,
                received_zat: 0,
            })
        );
        assert_eq!(
            wallet
                .transaction(&tx_display)
                .unwrap()
                .and_then(|r| r.scanned_mined_height),
            None
        );
    }
}
