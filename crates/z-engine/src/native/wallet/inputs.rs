//! What a signed payment spends, and whether the scanned chain spent it. See `crate::inputs`.
use super::*;
use crate::inputs::{Input, InputPool, InputsSpent, PaymentInputs};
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
}
