//! Reviewed native payments. Proposal, signed bytes and receipt share the wallet DB.
//! Callers serialize wallet operations and authenticate each signing operation.
use super::*;
use prost::Message;
use rusqlite::{params, OptionalExtension};
use std::time::{SystemTime, UNIX_EPOCH};
use zcash_client_backend::proto::proposal::Proposal as ProposalProto;

/// No input references, seed material, or raw transaction bytes leave this boundary.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct PaymentReceipt {
    pub id: String,
    /// prepared, signed, unknown, accepted, or mined. Accepted is not settlement.
    pub phase: String,
    pub txids: Vec<String>,
    pub fee_zat: u64,
    pub expires_at: u64,
}

fn failed(code: &str) -> EngineError {
    EngineError::Message(code.into())
}

fn submission_acknowledged(result: Result<String>) -> Result<bool> {
    match result {
        Ok(_) => Ok(true),
        Err(error) if already_known_transaction(&error) => Ok(true),
        Err(EngineError::Transport(_) | EngineError::BroadcastFailed(_)) => Ok(false),
        Err(error) => Err(error),
    }
}
fn clock() -> Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|_| failed("payment_clock_invalid"))
}

// Replacing the scan DB must not discard the only saved copy of a signed
// payment or its reconciliation receipt. A future rescan migration can preserve
// these together; until then fail closed, including for acknowledged payments.
pub(super) fn require_rescan_safe(path: &Path) -> Result<()> {
    if !path.exists() {
        return Ok(());
    }
    let conn =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|_| failed("payment_storage_failed"))?;
    let exists: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='ext_native_payments_v1')", [], |r| r.get(0))
        .map_err(|_| failed("payment_storage_failed"))?;
    if exists {
        let signed: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM ext_native_payments_v1 WHERE phase != 'prepared')",
                [],
                |r| r.get(0),
            )
            .map_err(|_| failed("payment_storage_failed"))?;
        if signed {
            return Err(failed("payment_rescan_would_discard_receipts"));
        }
    }
    Ok(())
}
fn connection(wallet: &NativeWallet) -> Result<rusqlite::Connection> {
    let mut conn = rusqlite::Connection::open(&wallet.paths.data_db)
        .map_err(|_| failed("payment_storage_failed"))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|_| failed("payment_storage_failed"))?;
    rusqlite::vtab::array::load_module(&conn).map_err(|_| failed("payment_storage_failed"))?;
    // Native scanning normally uses NORMAL. Signed payments and their receipts
    // need FULL on this connection, including when the WAL is already enabled.
    conn.pragma_update(None, "synchronous", "FULL")
        .map_err(|_| failed("payment_storage_failed"))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ext_native_payments_v1 (
        id TEXT PRIMARY KEY, proposal BLOB NOT NULL, fee INTEGER NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL, height INTEGER NOT NULL,
        block_hash BLOB NOT NULL, phase TEXT NOT NULL, txids TEXT NOT NULL,
        recovery_generation INTEGER
    )",
    )
    .map_err(|_| failed("payment_storage_failed"))?;
    // Existing signed receipts remain valid; generationless prepared reviews must
    // be renewed. Serialize migration across independent native wallet instances.
    let migration = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|_| failed("payment_storage_failed"))?;
    let bound: bool = migration.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('ext_native_payments_v1') WHERE name='recovery_generation')",
        [], |row| row.get(0)).map_err(|_| failed("payment_storage_failed"))?;
    if !bound {
        migration
            .execute_batch(
                "ALTER TABLE ext_native_payments_v1 ADD COLUMN recovery_generation INTEGER",
            )
            .map_err(|_| failed("payment_storage_failed"))?;
    }
    migration
        .commit()
        .map_err(|_| failed("payment_storage_failed"))?;
    Ok(conn)
}

fn require_review_binding(current: Option<u64>, reviewed: Option<u64>) -> anyhow::Result<()> {
    if reviewed != Some(current.unwrap_or(0)) || current == Some(0) {
        anyhow::bail!("payment_review_expired");
    }
    Ok(())
}

fn transaction_review_binding(
    ext: &zcash_client_sqlite::ExtensionTransaction<'_>,
    id: &str,
) -> anyhow::Result<()> {
    let marked: bool = ext.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='ext_coffer_pir_recovery_v1')", [], |row| row.get(0))?;
    let current = if marked {
        Some(ext.query_row(
            "SELECT generation FROM ext_coffer_pir_recovery_v1 WHERE id=1",
            [],
            |row| row.get::<_, u64>(0),
        )?)
    } else {
        None
    };
    let reviewed = ext.query_row(
        "SELECT recovery_generation FROM ext_native_payments_v1 WHERE id=?1",
        [id],
        |row| row.get::<_, Option<u64>>(0),
    )?;
    require_review_binding(current, reviewed)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{fixture_account, fixture_wallet};
    use super::*;
    const ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    fn explicit_maturity_is_symmetric_and_zero_is_rejected_before_database_work() {
        let six = explicit_confirmations_policy(6).unwrap();
        assert_eq!(u32::from(six.trusted()), 6);
        assert_eq!(u32::from(six.untrusted()), 6);
        #[cfg(feature = "transparent-inputs")]
        assert!(!six.allow_zero_conf_shielding());
        let dir = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(dir.path());
        assert_eq!(
            wallet
                .balance_with_confirmations(0)
                .unwrap_err()
                .to_string(),
            "confirmations_invalid"
        );
        assert_eq!(
            wallet
                .prepare_payment_with_confirmations("zcash:example", 10000, None, 0)
                .unwrap_err()
                .to_string(),
            "confirmations_invalid"
        );
        assert_eq!(
            wallet
                .prepare_payment_with_confirmations("zcash:example", 10000, None, 6)
                .unwrap_err()
                .to_string(),
            "payment_plain_address_required"
        );
        assert_eq!(
            u32::from(crate::confirmations_policy(ZNetwork::Regtest).trusted()),
            1
        );
    }

    #[test]
    fn submission_keeps_rejections_distinct_from_lost_replies() {
        assert!(submission_acknowledged(Ok(ID.into())).unwrap());
        assert!(
            !submission_acknowledged(Err(EngineError::Transport("lost reply".into()))).unwrap()
        );
        for message in [
            "transaction already exists in mempool",
            "transaction dropped because it is already queued for download",
        ] {
            assert!(submission_acknowledged(Err(EngineError::BroadcastRejected {
                code: 1,
                message: message.into()
            }))
            .unwrap());
        }
        for message in ["transaction expired", "inputs already spent"] {
            assert!(matches!(
                submission_acknowledged(Err(EngineError::BroadcastRejected {
                    code: 1,
                    message: message.into()
                })),
                Err(EngineError::BroadcastRejected { .. })
            ));
        }
        assert!(matches!(
            submission_acknowledged(Err(EngineError::WalletDb("missing bytes".into()))),
            Err(EngineError::WalletDb(_))
        ));
    }
    fn prepare(conn: &rusqlite::Connection) {
        conn.execute("INSERT INTO ext_native_payments_v1 (id,proposal,fee,created,expires,height,block_hash,phase,txids,recovery_generation) VALUES (?1,x'00',10000,1,121,1,zeroblob(32),'prepared','[]',0)", [ID]).unwrap();
    }
    #[test]
    fn prepared_review_binding_survives_migration_and_rejects_same_chain_generation_changes() {
        let dir = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(dir.path());
        let (key, birthday) = fixture_account();
        wallet.replace_scan_db(&key, &birthday).unwrap();
        let conn = rusqlite::Connection::open(&wallet.paths.data_db).unwrap();
        conn.execute_batch(
            "CREATE TABLE ext_native_payments_v1 (
            id TEXT PRIMARY KEY, proposal BLOB NOT NULL, fee INTEGER NOT NULL,
            created INTEGER NOT NULL, expires INTEGER NOT NULL, height INTEGER NOT NULL,
            block_hash BLOB NOT NULL, phase TEXT NOT NULL, txids TEXT NOT NULL);
            CREATE TABLE ext_fixture_reservations(id INTEGER);",
        )
        .unwrap();
        conn.execute("INSERT INTO ext_native_payments_v1 VALUES (?1,x'00',10000,1,121,1,zeroblob(32),'prepared','[]')", [ID]).unwrap();
        drop(conn);
        let conn = connection(&wallet).unwrap();
        let generation: Option<u64> = conn
            .query_row(
                "SELECT recovery_generation FROM ext_native_payments_v1 WHERE id=?1",
                [ID],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(generation, None);
        assert_eq!(read(&conn, ID).unwrap().phase, "prepared");
        assert!(wallet
            .sign_payment(&SeedAuth::mnemonic_once("unused"), ID)
            .unwrap_err()
            .to_string()
            .contains("payment_review_expired"));
        conn.execute_batch("CREATE TABLE ext_coffer_pir_recovery_v1(id INTEGER PRIMARY KEY, blocked INTEGER NOT NULL,generation INTEGER NOT NULL,receipt BLOB);
            INSERT INTO ext_coffer_pir_recovery_v1 VALUES(1,0,2,x'00');").unwrap();
        drop(conn);
        // Exercise the same extension writer binding used immediately before
        // proving/reserving inputs. Tip/hash never change in this fixture.
        for reviewed in [None, Some(0u64), Some(1), Some(2)] {
            let conn = connection(&wallet).unwrap();
            conn.execute(
                "UPDATE ext_native_payments_v1 SET recovery_generation=?1 WHERE id=?2",
                params![reviewed, ID],
            )
            .unwrap();
            let mut db = WalletDb::from_connection(conn, wallet.network, SystemClock, new_rng())
                .with_transparent_ledger_mode(
                zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
            );
            let result = db.transactionally_with_extension(|_, ext| -> anyhow::Result<()> {
                transaction_review_binding(ext, ID)?;
                ext.execute("INSERT INTO ext_fixture_reservations VALUES(1)", [])?;
                Ok(())
            });
            assert_eq!(result.is_ok(), reviewed == Some(2));
            let conn = connection(&wallet).unwrap();
            let reservations: u64 = conn
                .query_row("SELECT COUNT(*) FROM ext_fixture_reservations", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(reservations, u64::from(reviewed == Some(2)));
            assert_eq!(read(&conn, ID).unwrap().phase, "prepared");
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM transactions", [], |row| row
                    .get::<_, u64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[cfg(feature = "native-pir")]
    #[test]
    fn persisted_review_expires_after_new_recovery_completes_on_the_same_chain() {
        let (_dir, wallet, chain) = super::super::pir::recovery::tests::completed_wallet_fixture();
        let conn = connection(&wallet).unwrap();
        prepare(&conn);
        let generation = wallet.recovery_generation().unwrap().unwrap();
        conn.execute("UPDATE ext_native_payments_v1 SET created=?1, expires=?2, recovery_generation=?3 WHERE id=?4",
            params![clock().unwrap(), clock().unwrap()+120, generation, ID]).unwrap();
        let receipt: Vec<u8> = conn
            .query_row(
                "SELECT receipt FROM ext_coffer_pir_recovery_v1 WHERE id=1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let native_transactions: u64 = conn
            .query_row("SELECT COUNT(*) FROM transactions", [], |row| row.get(0))
            .unwrap();
        let raw_transactions: u64 = conn
            .query_row(
                "SELECT COUNT(*) FROM transactions WHERE raw IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let before: (u32, Vec<u8>) = conn
            .query_row(
                "SELECT height,block_hash FROM ext_native_payments_v1 WHERE id=?1",
                [ID],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        drop(conn);
        let newer = wallet
            .begin_regtest_pir_recovery(&chain, &RecoveryCancellation::new())
            .unwrap();
        assert!(newer > generation);
        assert!(wallet.ensure_recovery_selection_ready().is_err());
        let conn = connection(&wallet).unwrap();
        // Restore the already validated receipt to isolate the generation boundary:
        // this same-chain fixture changes no anchor, scanner, scope, or effects.
        conn.execute(
            "UPDATE ext_coffer_pir_recovery_v1 SET blocked=0,receipt=?1 WHERE id=1",
            [receipt],
        )
        .unwrap();
        assert!(wallet.ensure_recovery_selection_ready().is_ok());
        for reviewed in [Some(generation), Some(0), None] {
            conn.execute(
                "UPDATE ext_native_payments_v1 SET recovery_generation=?1 WHERE id=?2",
                params![reviewed, ID],
            )
            .unwrap();
            let error = wallet
                .sign_payment(&SeedAuth::mnemonic_once("unused"), ID)
                .unwrap_err();
            assert!(error.to_string().contains("payment_review_expired"));
            assert_eq!(wallet.payment_receipt(ID).unwrap().phase, "prepared");
            let after: (u32, Vec<u8>) = conn
                .query_row(
                    "SELECT height,block_hash FROM ext_native_payments_v1 WHERE id=?1",
                    [ID],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert!(before == after);
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM transactions WHERE raw IS NOT NULL",
                    [],
                    |row| row.get::<_, u64>(0)
                )
                .unwrap(),
                raw_transactions
            );
            assert_eq!(
                conn.query_row("SELECT COUNT(*) FROM transactions", [], |row| row
                    .get::<_, u64>(0))
                    .unwrap(),
                native_transactions
            );
        }
        // A freshly bound review passes the exact final writer checks; no proving
        // parameters or fabricated funding are needed to test this boundary.
        conn.execute(
            "UPDATE ext_native_payments_v1 SET recovery_generation=?1 WHERE id=?2",
            params![newer, ID],
        )
        .unwrap();
        drop(conn);
        let mut db = WalletDb::from_connection(
            connection(&wallet).unwrap(),
            wallet.network,
            SystemClock,
            new_rng(),
        )
        .with_transparent_ledger_mode(
            zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
        );
        db.transactionally_with_extension(|wdb, ext| -> anyhow::Result<()> {
            super::super::recovery_guard::transaction_recovery_ready(wdb, ext)?;
            transaction_review_binding(ext, ID)?;
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn receipts_are_wallet_bound_and_corruption_is_not_a_signing_or_submission_state() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(first.path());
        let other = fixture_wallet(second.path());
        let conn = connection(&wallet).unwrap();
        prepare(&conn);
        assert_eq!(wallet.payment_receipt(ID).unwrap().phase, "prepared");
        assert_eq!(
            other.payment_receipt(ID).unwrap_err().to_string(),
            "payment_missing"
        );
        assert!(wallet.payment_receipt("../../wallet").is_err());
        for (phase, ids) in [
            ("signed", "[]"),
            ("prepared", "[\"bad\"]"),
            ("other", "[]"),
            ("accepted", "[\"bad\"]"),
        ] {
            conn.execute(
                "UPDATE ext_native_payments_v1 SET phase=?1, txids=?2",
                params![phase, ids],
            )
            .unwrap();
            assert_eq!(
                wallet.payment_receipt(ID).unwrap_err().to_string(),
                "payment_storage_failed"
            );
        }
    }
    #[test]
    fn reviewed_payments_reject_uris_before_selecting_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(dir.path());
        for to in ["zcash:example", " ZCASH:example", "\t zcash:example "] {
            assert_eq!(
                wallet
                    .prepare_payment(to, 10000, None)
                    .unwrap_err()
                    .to_string(),
                "payment_plain_address_required"
            );
        }
    }

    #[tokio::test]
    async fn unavailable_signed_bytes_are_a_storage_error_not_an_unknown_delivery() {
        let dir = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(dir.path());
        let (ufvk, birthday) = fixture_account();
        wallet.replace_scan_db(&ufvk, &birthday).unwrap();
        let mut db = wallet.open_db().unwrap();
        let txid = TxId::from_bytes([0xaa; 32]);
        let mut client = None;
        let owner = wallet.network_operation_lease().unwrap();
        assert!(matches!(
            wallet
                .broadcast_one(&mut client, &mut db, txid, &owner)
                .await,
            Err(EngineError::WalletDb(_))
        ));
        assert!(client.is_none(), "missing bytes must not reach a server");
    }

    #[tokio::test]
    async fn offline_submission_preserves_saved_signed_and_unknown_intents() {
        use zcash_primitives::transaction::{Authorized, TransactionData, TxVersion};
        let dir = tempfile::tempdir().unwrap();
        let mut wallet = fixture_wallet(dir.path());
        let (ufvk, birthday) = fixture_account();
        wallet.replace_scan_db(&ufvk, &birthday).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        wallet
            .set_light_server(LightServer::parse(
                &format!("http://{}", listener.local_addr().unwrap()),
                ZNetwork::Regtest,
            ))
            .unwrap();
        let transaction = TransactionData::<Authorized>::from_parts(
            TxVersion::V5,
            BranchId::Nu6_3,
            0,
            (crate::regtest_nu6_3_height() + 10).into(),
            None,
            None,
            None,
            None,
        )
        .freeze()
        .unwrap();
        let txid = transaction.txid();
        let mut raw = Vec::new();
        transaction.write(&mut raw).unwrap();
        let conn = connection(&wallet).unwrap();
        conn.execute_batch("INSERT INTO blocks (height,hash,time,sapling_tree) VALUES (1,zeroblob(32),0,X'000000')").unwrap();
        conn.execute("INSERT INTO transactions (txid,created,expiry_height,raw,min_observed_height) VALUES (?1,'2026-09-24T00:00:00Z',?2,?3,1)", params![txid.as_ref(), crate::regtest_nu6_3_height() + 10, raw]).unwrap();
        // A disposable wallet history row makes the saved authorized transaction
        // visible through the same receipt lookup used by public submission.
        conn.execute("INSERT INTO transparent_received_outputs (transaction_id,output_index,account_id,address,script,value_zat,address_id) SELECT (SELECT id_tx FROM transactions WHERE txid=?1),0,account_id,'fixture',x'51',10000,id FROM addresses LIMIT 1", [txid.as_ref()]).unwrap();
        prepare(&conn);
        let offline = NativeWallet::open_offline(dir.path()).unwrap();
        assert!(offline.transaction(&txid.to_string()).unwrap().is_some());
        for phase in ["signed", "unknown"] {
            conn.execute(
                "UPDATE ext_native_payments_v1 SET phase=?1,txids=?2 WHERE id=?3",
                params![
                    phase,
                    serde_json::to_string(&vec![txid.to_string()]).unwrap(),
                    ID
                ],
            )
            .unwrap();
            assert_eq!(offline.payment_receipt(ID).unwrap().phase, phase);
            let before: (String, String, Vec<u8>) = conn.query_row(
                "SELECT p.phase,p.txids,t.raw FROM ext_native_payments_v1 p JOIN transactions t ON t.txid=?1 WHERE p.id=?2", params![txid.as_ref(),ID], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
            ).unwrap();
            assert!(offline
                .submit_payment(ID)
                .await
                .unwrap_err()
                .to_string()
                .contains("native_offline_wallet"));
            let after: (String, String, Vec<u8>) = conn.query_row(
                "SELECT p.phase,p.txids,t.raw FROM ext_native_payments_v1 p JOIN transactions t ON t.txid=?1 WHERE p.id=?2", params![txid.as_ref(),ID], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
            ).unwrap();
            assert!(before == after);
            assert_eq!(offline.payment_receipt(ID).unwrap().phase, phase);
        }
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    #[test]
    fn signed_receipts_require_their_wallet_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(dir.path());
        let (ufvk, birthday) = fixture_account();
        wallet.replace_scan_db(&ufvk, &birthday).unwrap();
        let conn = connection(&wallet).unwrap();
        prepare(&conn);
        for phase in ["signed", "unknown", "accepted"] {
            conn.execute(
                "UPDATE ext_native_payments_v1 SET phase=?1, txids=?2",
                params![phase, serde_json::to_string(&vec![ID]).unwrap()],
            )
            .unwrap();
            assert_eq!(
                wallet.payment_receipt(ID).unwrap_err().to_string(),
                "payment_storage_failed"
            );
        }
    }

    #[test]
    fn wallet_state_and_receipt_roll_back_together_and_reopen_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(dir.path());
        let (ufvk, birthday) = fixture_account();
        wallet.replace_scan_db(&ufvk, &birthday).unwrap();
        let conn = connection(&wallet).unwrap();
        assert_eq!(
            conn.query_row("PRAGMA synchronous", [], |r| r.get::<_, i32>(0))
                .unwrap(),
            2
        );
        prepare(&conn);
        let mut db = WalletDb::from_connection(conn, wallet.network, SystemClock, new_rng())
            .with_transparent_ledger_mode(
                zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
            );
        let before = db.chain_height().unwrap();
        let result = db.transactionally_with_extension(|wdb, ext| -> anyhow::Result<()> {
            wdb.update_chain_tip(20.into())?;
            ext.execute(
                "UPDATE ext_native_payments_v1 SET phase='signed', txids=?1",
                [serde_json::to_string(&vec![ID]).unwrap()],
            )?;
            anyhow::bail!("interrupted before commit")
        });
        assert!(result.is_err());
        drop(db);
        let reopened = NativeWallet::open(dir.path()).unwrap();
        assert_eq!(reopened.open_db().unwrap().chain_height().unwrap(), before);
        assert_eq!(reopened.payment_receipt(ID).unwrap().phase, "prepared");
    }
    #[test]
    fn rescan_cannot_destroy_signed_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(dir.path());
        let (ufvk, birthday) = fixture_account();
        wallet.replace_scan_db(&ufvk, &birthday).unwrap();
        let conn = connection(&wallet).unwrap();
        prepare(&conn);
        conn.execute(
            "UPDATE ext_native_payments_v1 SET phase='unknown', txids=?1",
            [serde_json::to_string(&vec![ID]).unwrap()],
        )
        .unwrap();
        assert_eq!(
            wallet
                .replace_scan_db(&ufvk, &birthday)
                .unwrap_err()
                .to_string(),
            "payment_rescan_would_discard_receipts"
        );
        assert_eq!(read(&conn, ID).unwrap().phase, "unknown");
    }
}
fn read(conn: &rusqlite::Connection, id: &str) -> Result<PaymentReceipt> {
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(failed("payment_missing"));
    }
    let row = conn
        .query_row(
            "SELECT phase, txids, fee, expires FROM ext_native_payments_v1 WHERE id=?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, u64>(2)?,
                    r.get::<_, u64>(3)?,
                ))
            },
        )
        .optional()
        .map_err(|_| failed("payment_storage_failed"))?
        .ok_or_else(|| failed("payment_missing"))?;
    let txids: Vec<String> =
        serde_json::from_str(&row.1).map_err(|_| failed("payment_storage_failed"))?;
    if !matches!(
        row.0.as_str(),
        "prepared" | "signed" | "unknown" | "accepted" | "mined"
    ) || (row.0 == "prepared") != txids.is_empty()
        || txids.len() > 2
        || txids
            .iter()
            .any(|id| id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(failed("payment_storage_failed"));
    }
    Ok(PaymentReceipt {
        id: id.into(),
        phase: row.0,
        txids,
        fee_zat: row.2,
        expires_at: row.3,
    })
}

impl NativeWallet {
    /// Select exact inputs, outputs, change and fee once, without signing or network I/O.
    /// The opaque ID is wallet-bound. Reviews expire after two minutes or a tip change.
    /// This first boundary deliberately supports a single plain-address shielded payment.
    pub fn prepare_payment(
        &self,
        to: &str,
        amount: u64,
        memo: Option<&str>,
    ) -> Result<PaymentReceipt> {
        self.prepare_payment_with_policy(
            to,
            amount,
            memo,
            crate::confirmations_policy(self.network),
        )
    }

    /// Select and persist immutable inputs using a positive symmetric maturity rule.
    /// The serialized proposal retains this rule through sign/recovery; no re-proposal.
    pub fn prepare_payment_with_confirmations(
        &self,
        to: &str,
        amount: u64,
        memo: Option<&str>,
        confirmations: u32,
    ) -> Result<PaymentReceipt> {
        self.prepare_payment_with_policy(
            to,
            amount,
            memo,
            explicit_confirmations_policy(confirmations)?,
        )
    }

    /// Prepare locally under the fresh wallet's exact source binding.
    pub fn prepare_payment_with_source(
        &self,
        source: &super::super::NativeWalletSource,
        to: &str,
        amount: u64,
        memo: Option<&str>,
    ) -> Result<PaymentReceipt> {
        self.prepare_payment_with_access(
            Some(source),
            to,
            amount,
            memo,
            crate::confirmations_policy(self.network),
        )
    }

    fn prepare_payment_with_policy(
        &self,
        to: &str,
        amount: u64,
        memo: Option<&str>,
        policy: ConfirmationsPolicy,
    ) -> Result<PaymentReceipt> {
        self.prepare_payment_with_access(None, to, amount, memo, policy)
    }

    fn require_payment_source(
        &self,
        source: Option<&super::super::NativeWalletSource>,
    ) -> Result<()> {
        match source {
            Some(source) => self.require_wallet_source(source),
            None => self.require_source_spending_access(),
        }
    }

    fn prepare_payment_with_access(
        &self,
        source: Option<&super::super::NativeWalletSource>,
        to: &str,
        amount: u64,
        memo: Option<&str>,
        policy: ConfirmationsPolicy,
    ) -> Result<PaymentReceipt> {
        let _source_lease = database_lease::shared(&self.paths.data_db)?;
        self.require_payment_source(source)?;
        if to.trim().to_ascii_lowercase().starts_with("zcash:") {
            return Err(failed("payment_plain_address_required"));
        }
        self.ensure_recovery_selection_ready()?;
        let recovery_generation = self.recovery_generation()?;
        let request = self.send_request(to, amount, memo)?;
        let mut db = self.open_db()?;
        let height = db
            .chain_height()
            .map_err(|_| failed("payment_storage_failed"))?
            .ok_or(EngineError::SyncRequired)?;
        let hash = db
            .get_block_hash(height)
            .map_err(|_| failed("payment_storage_failed"))?
            .ok_or(EngineError::SyncRequired)?;
        let account = Self::primary_account_id(&db)?;
        let spend_policy = shielded_spend_policy();
        #[cfg(feature = "native-pir")]
        let spend_policy = if self.network == ZNetwork::Regtest
            && self.has_complete_pir_recovery()?
        {
            spend_policy.with_transparent(zcash_client_backend::data_api::wallet::input_selection::TransparentSpendPolicy::any_account_addr())
        } else {
            spend_policy
        };
        let proposal = propose_transfer::<_, _, _, _, Infallible>(
            &mut db,
            &self.network,
            account,
            &GreedyInputSelector::new(),
            &SingleOutputChangeStrategy::new(
                StandardFeeRule::Zip317,
                None,
                ShieldedPool::Orchard,
                DustOutputPolicy::default(),
            ),
            request,
            policy,
            &spend_policy,
            None,
            None,
        )
        .map_err(|e| map_funds_err(format!("propose_transfer: {e}")))?;
        if proposal.steps().len() != 1 {
            return Err(failed("payment_single_step_required"));
        }
        let fee = crate::proposal_fee_zat(&proposal);
        let bytes = ProposalProto::from_standard_proposal(&proposal).encode_to_vec();
        if bytes.len() > 1024 * 1024 {
            return Err(failed("payment_proposal_limit"));
        }
        let mut nonce = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut nonce)
            .map_err(|_| failed("payment_random_failed"))?;
        let id = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let now = clock()?;
        drop(db);
        let conn = connection(self)?;
        let mut db = WalletDb::from_connection(conn, self.network, SystemClock, new_rng())
            .with_transparent_ledger_mode(
                zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
            );
        db.transactionally_with_extension(|wdb,ext|->anyhow::Result<()> {
            super::recovery_guard::transaction_recovery_ready(wdb,ext)?;
            #[cfg(feature = "transparent-pir")]
            super::transparent_pir_funding::check_proposal(ext, &proposal)?;
            let marker:bool=ext.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='ext_coffer_pir_recovery_v1')",[],|r|r.get(0))?;
            let generation = if marker {Some(ext.query_row("SELECT generation FROM ext_coffer_pir_recovery_v1 WHERE id=1",[],|r|r.get::<_,u64>(0))?)} else {None};
            if generation!=recovery_generation || wdb.chain_height()?!=Some(height) || wdb.get_block_hash(height)?.is_none_or(|h|h!=hash) {anyhow::bail!("payment_review_expired");}
            ext.execute("DELETE FROM ext_native_payments_v1 WHERE phase='prepared' AND expires < ?1",[now.saturating_sub(86400)])?;
            let count:u64=ext.query_row("SELECT COUNT(*) FROM ext_native_payments_v1",[],|r|r.get(0))?;
            if count>=10000 {anyhow::bail!("payment_storage_limit");}
            ext.execute("INSERT INTO ext_native_payments_v1 (id,proposal,fee,created,expires,height,block_hash,phase,txids,recovery_generation) VALUES (?1,?2,?3,?4,?5,?6,?7,'prepared','[]',?8)",params![id,bytes,fee,now,now+120,u32::from(height),hash.0.to_vec(),generation.unwrap_or(0)])?;
            Ok(())
        }).map_err(EngineError::from)?;
        self.payment_receipt(&id)
    }

    /// Prepare a reviewed two-step ZIP-320 TEX payment for an enrolled wallet source.
    pub fn prepare_tex_payment_with_source(
        &self,
        source: &super::super::NativeWalletSource,
        to: &str,
        amount: u64,
    ) -> Result<PaymentReceipt> {
        self.prepare_tex_payment_with_access(Some(source), to, amount)
    }

    /// Prepare a reviewed two-step ZIP-320 TEX payment (direct server).
    pub fn prepare_tex_payment(&self, to: &str, amount: u64) -> Result<PaymentReceipt> {
        self.prepare_tex_payment_with_access(None, to, amount)
    }

    fn prepare_tex_payment_with_access(
        &self,
        source: Option<&super::super::NativeWalletSource>,
        to: &str,
        amount: u64,
    ) -> Result<PaymentReceipt> {
        let _source_lease = database_lease::shared(&self.paths.data_db)?;
        self.require_payment_source(source)?;
        let parsed = crate::keys::parse_address(to)?;
        if parsed.kind != crate::keys::AddressKind::Tex {
            return Err(failed("payment_tex_address_required"));
        }
        if amount == 0 {
            return Err(failed("payment_amount_zero"));
        }
        self.ensure_recovery_selection_ready()?;
        let recovery_generation = self.recovery_generation()?;
        let address = ZcashAddress::try_from_encoded(to.trim())
            .map_err(|e| EngineError::Message(format!("invalid address: {e}")))?;
        let value = Zatoshis::from_u64(amount).map_err(|_| EngineError::InsufficientFunds)?;
        let request = TransactionRequest::new(vec![Payment::without_memo(address, value)])
            .map_err(|e| EngineError::Message(format!("ZIP-321: {e}")))?;
        let mut db = self.open_db()?;
        let height = db
            .chain_height()
            .map_err(|_| failed("payment_storage_failed"))?
            .ok_or(EngineError::SyncRequired)?;
        let hash = db
            .get_block_hash(height)
            .map_err(|_| failed("payment_storage_failed"))?
            .ok_or(EngineError::SyncRequired)?;
        let account = Self::primary_account_id(&db)?;
        let proposal = propose_transfer::<_, _, _, _, Infallible>(
            &mut db,
            &self.network,
            account,
            &GreedyInputSelector::new(),
            &SingleOutputChangeStrategy::new(
                StandardFeeRule::Zip317,
                None,
                ShieldedPool::Orchard,
                DustOutputPolicy::default(),
            ),
            request,
            crate::confirmations_policy(self.network),
            &shielded_spend_policy(),
            None,
            None,
        )
        .map_err(|e| map_funds_err(format!("propose_transfer: {e}")))?;
        if proposal.steps().is_empty() || proposal.steps().len() > 2 {
            return Err(failed("payment_tex_steps_invalid"));
        }
        let fee = crate::proposal_fee_zat(&proposal);
        let bytes = ProposalProto::from_standard_proposal(&proposal).encode_to_vec();
        if bytes.len() > 1024 * 1024 {
            return Err(failed("payment_proposal_limit"));
        }
        let mut nonce = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut nonce)
            .map_err(|_| failed("payment_random_failed"))?;
        let id = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let now = clock()?;
        drop(db);
        let conn = connection(self)?;
        let mut db = WalletDb::from_connection(conn, self.network, SystemClock, new_rng())
            .with_transparent_ledger_mode(
                zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
            );
        db.transactionally_with_extension(|wdb, ext| -> anyhow::Result<()> {
            super::recovery_guard::transaction_recovery_ready(wdb, ext)?;
            #[cfg(feature = "transparent-pir")]
            super::transparent_pir_funding::check_proposal(ext, &proposal)?;
            let marker: bool = ext.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='ext_coffer_pir_recovery_v1')",
                [],
                |r| r.get(0),
            )?;
            let generation = if marker {
                Some(ext.query_row(
                    "SELECT generation FROM ext_coffer_pir_recovery_v1 WHERE id=1",
                    [],
                    |r| r.get::<_, u64>(0),
                )?)
            } else {
                None
            };
            if generation != recovery_generation
                || wdb.chain_height()? != Some(height)
                || wdb.get_block_hash(height)?.is_none_or(|h| h != hash)
            {
                anyhow::bail!("payment_review_expired");
            }
            ext.execute(
                "DELETE FROM ext_native_payments_v1 WHERE phase='prepared' AND expires < ?1",
                [now.saturating_sub(86400)],
            )?;
            let count: u64 = ext.query_row("SELECT COUNT(*) FROM ext_native_payments_v1", [], |r| r.get(0))?;
            if count >= 10000 {
                anyhow::bail!("payment_storage_limit");
            }
            ext.execute(
                "INSERT INTO ext_native_payments_v1 (id,proposal,fee,created,expires,height,block_hash,phase,txids,recovery_generation) VALUES (?1,?2,?3,?4,?5,?6,?7,'prepared','[]',?8)",
                params![id, bytes, fee, now, now + 120, u32::from(height), hash.0.to_vec(), generation.unwrap_or(0)],
            )?;
            Ok(())
        })
        .map_err(EngineError::from)?;
        self.payment_receipt(&id)
    }

    /// Prepare a reviewed shielding proposal (transparent -> shielded) for an enrolled
    /// wallet source so Desktop and native apps route shielding through the durable
    /// review -> sign -> submit journal instead of one-shot sign-and-broadcast.
    /// Returns `(receipt, shielded_amount_zat)` where `shielded_amount_zat` is the exact
    /// net value selected by the proposal after fees.
    #[cfg(feature = "transparent-inputs")]
    pub fn prepare_shield_payment_with_source(
        &self,
        source: &super::super::NativeWalletSource,
        threshold_zat: u64,
    ) -> Result<(PaymentReceipt, u64)> {
        self.prepare_shield_payment_with_access(Some(source), threshold_zat)
    }

    /// Prepare a reviewed shielding proposal (transparent -> shielded) for a direct server.
    #[cfg(feature = "transparent-inputs")]
    pub fn prepare_shield_payment(&self, threshold_zat: u64) -> Result<(PaymentReceipt, u64)> {
        self.prepare_shield_payment_with_access(None, threshold_zat)
    }

    #[cfg(feature = "transparent-inputs")]
    fn prepare_shield_payment_with_access(
        &self,
        source: Option<&super::super::NativeWalletSource>,
        threshold_zat: u64,
    ) -> Result<(PaymentReceipt, u64)> {
        let _source_lease = database_lease::shared(&self.paths.data_db)?;
        self.require_payment_source(source)?;
        self.ensure_recovery_selection_ready()?;
        let recovery_generation = self.recovery_generation()?;
        let threshold = Zatoshis::from_u64(threshold_zat.max(1))
            .map_err(|_| failed("payment_bad_threshold"))?;
        let mut db = self.open_db()?;
        let height = db
            .chain_height()
            .map_err(|_| failed("payment_storage_failed"))?
            .ok_or(EngineError::SyncRequired)?;
        let hash = db
            .get_block_hash(height)
            .map_err(|_| failed("payment_storage_failed"))?
            .ok_or(EngineError::SyncRequired)?;
        let account = Self::primary_account_id(&db)?;
        let from_addrs = Self::all_shieldable_transparent_receivers(&db, account)?;
        if from_addrs.is_empty() {
            return Err(EngineError::Message("no transparent receivers".into()));
        }
        let proposal = db
            .transactionally_with_extension(|wdb, ext| -> anyhow::Result<_> {
                Ok(self.propose_shielding_in_snapshot(wdb, ext, &from_addrs, account, threshold)?)
            })
            .map_err(proposal_transaction_error)?;
        if proposal.steps().len() != 1 {
            return Err(failed("payment_single_step_required"));
        }
        let fee = crate::proposal_fee_zat(&proposal);
        let total_transparent_in: u64 = proposal
            .steps()
            .iter()
            .flat_map(|s| s.transparent_inputs())
            .map(|o| u64::from(o.txout().value()))
            .sum();
        let shield_amount_zat = total_transparent_in.saturating_sub(fee);
        let bytes = ProposalProto::from_standard_proposal(&proposal).encode_to_vec();
        if bytes.len() > 1024 * 1024 {
            return Err(failed("payment_proposal_limit"));
        }
        let mut nonce = [0u8; 32];
        SysRng
            .try_fill_bytes(&mut nonce)
            .map_err(|_| failed("payment_random_failed"))?;
        let id = nonce.iter().map(|b| format!("{b:02x}")).collect::<String>();
        let now = clock()?;
        drop(db);
        let conn = connection(self)?;
        let mut db = WalletDb::from_connection(conn, self.network, SystemClock, new_rng())
            .with_transparent_ledger_mode(
                zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
            );
        db.transactionally_with_extension(|wdb, ext| -> anyhow::Result<()> {
            super::recovery_guard::transaction_recovery_ready(wdb, ext)?;
            #[cfg(feature = "transparent-pir")]
            super::transparent_pir_funding::check_proposal(ext, &proposal)?;
            let marker: bool = ext.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='ext_coffer_pir_recovery_v1')",
                [],
                |r| r.get(0),
            )?;
            let generation = if marker {
                Some(ext.query_row(
                    "SELECT generation FROM ext_coffer_pir_recovery_v1 WHERE id=1",
                    [],
                    |r| r.get::<_, u64>(0),
                )?)
            } else {
                None
            };
            if generation != recovery_generation
                || wdb.chain_height()? != Some(height)
                || wdb.get_block_hash(height)?.is_none_or(|h| h != hash)
            {
                anyhow::bail!("payment_review_expired");
            }
            ext.execute(
                "DELETE FROM ext_native_payments_v1 WHERE phase='prepared' AND expires < ?1",
                [now.saturating_sub(86400)],
            )?;
            let count: u64 = ext.query_row("SELECT COUNT(*) FROM ext_native_payments_v1", [], |r| r.get(0))?;
            if count >= 10000 {
                anyhow::bail!("payment_storage_limit");
            }
            ext.execute(
                "INSERT INTO ext_native_payments_v1 (id,proposal,fee,created,expires,height,block_hash,phase,txids,recovery_generation) VALUES (?1,?2,?3,?4,?5,?6,?7,'prepared','[]',?8)",
                params![id, bytes, fee, now, now + 120, u32::from(height), hash.0.to_vec(), generation.unwrap_or(0)],
            )?;
            Ok(())
        })
        .map_err(EngineError::from)?;
        Ok((self.payment_receipt(&id)?, shield_amount_zat))
    }

    /// Prove/sign the stored proposal. The signed transaction, note reservations and
    /// receipt commit in ONE SQLite transaction before this returns. No broadcast.
    /// A failed/interrupted transaction leaves the review prepared and sends nothing.
    pub fn sign_payment(&self, auth: &SeedAuth, id: &str) -> Result<PaymentReceipt> {
        self.sign_payment_with_access(None, auth, id, None)
    }

    /// [`Self::sign_payment`], but it may be mined in at most the next `expiry_blocks`
    /// blocks. Fails for a canonical ZIP 318 crossing, whose expiry is shared.
    pub fn sign_payment_expiring(
        &self,
        auth: &SeedAuth,
        id: &str,
        expiry_blocks: u32,
    ) -> Result<PaymentReceipt> {
        self.sign_payment_with_access(None, auth, id, Some(expiry_blocks))
    }

    /// Sign only an already-reviewed proposal, with no transport activity.
    pub fn sign_payment_with_source(
        &self,
        source: &super::super::NativeWalletSource,
        auth: &SeedAuth,
        id: &str,
    ) -> Result<PaymentReceipt> {
        self.sign_payment_with_access(Some(source), auth, id, None)
    }

    fn sign_payment_with_access(
        &self,
        source: Option<&super::super::NativeWalletSource>,
        auth: &SeedAuth,
        id: &str,
        expiry_blocks: Option<u32>,
    ) -> Result<PaymentReceipt> {
        let _source_lease = database_lease::shared(&self.paths.data_db)?;
        self.require_payment_source(source)?;
        self.ensure_recovery_selection_ready()?;
        let conn = connection(self)?;
        let receipt = read(&conn, id)?;
        if receipt.phase != "prepared" {
            return Err(failed("payment_already_signed"));
        }
        let reviewed = conn
            .query_row(
                "SELECT recovery_generation FROM ext_native_payments_v1 WHERE id=?1",
                [id],
                |row| row.get::<_, Option<u64>>(0),
            )
            .map_err(|_| failed("payment_storage_failed"))?;
        require_review_binding(self.recovery_generation()?, reviewed).map_err(EngineError::from)?;
        // Authentication always precedes an operation that could create spend access.
        let seed = self.load_seed(auth)?;
        let usk = UnifiedSpendingKey::from_seed(
            &self.network,
            seed.expose_secret(),
            self.account_index(),
        )
        .map_err(|_| failed("payment_key_failed"))?;
        let (bytes, created, height, hash) = conn.query_row(
            "SELECT proposal, created, height, block_hash FROM ext_native_payments_v1 WHERE id=?1", [id],
            |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, u64>(1)?, r.get::<_, u32>(2)?, r.get::<_, Vec<u8>>(3)?)),
        ).map_err(|_| failed("payment_storage_failed"))?;
        let expiry = expiry_blocks
            .map(|blocks| crate::inputs::expiry_height(height, blocks))
            .transpose()?
            .map(BlockHeight::from_u32);
        let now = clock()?;
        if now < created || now >= receipt.expires_at {
            return Err(failed("payment_review_expired"));
        }
        let mut db = WalletDb::from_connection(conn, self.network, SystemClock, new_rng())
            .with_transparent_ledger_mode(
                zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
            );
        let proto = ProposalProto::decode(bytes.as_slice())
            .map_err(|_| failed("payment_storage_failed"))?;
        let prover = crate::params::local_tx_prover()?;
        // Keep the phase check inside the write transaction as well. Concurrent
        // callers must fail rather than sign twice or overwrite a saved receipt.
        db.transactionally_with_extension(|wdb, ext| -> anyhow::Result<()> {
            super::recovery_guard::transaction_recovery_ready(wdb,ext)?;
            transaction_review_binding(ext, id)?;
            let unchanged = wdb.chain_height()?.map(u32::from) == Some(height)
                && wdb.get_block_hash(height.into())?.is_some_and(|h| h.0.as_slice() == hash);
            if !unchanged { anyhow::bail!("payment_review_expired"); }
            if ext.execute("UPDATE ext_native_payments_v1 SET phase='prepared' WHERE id=?1 AND phase='prepared'", [id])? != 1 {
                anyhow::bail!("payment_already_signed");
            }
            let proposal = proto.try_into_standard_proposal(&self.network, wdb)
                .map_err(|_| anyhow::anyhow!("payment_review_expired"))?;
            #[cfg(feature = "transparent-pir")]
            super::transparent_pir_funding::check_proposal(ext, &proposal)?;
            if crate::proposal_fee_zat(&proposal) != receipt.fee_zat { anyhow::bail!("payment_storage_failed"); }
            let txids = create_proposed_transactions::<_, _, Infallible, _, Infallible, _>(
                wdb, &self.network, &*prover, &*prover,
                &SpendingKeys::from_unified_spending_key(usk), OvkPolicy::Sender, &proposal, expiry,
            ).map_err(|e| match crate::inputs::is_expiry_conflict(&e) {
                true => EngineError::ExpiryConflict.into(),
                false => anyhow::anyhow!("payment_sign_failed"),
            })?;
            let ids = txids.iter().map(ToString::to_string).collect::<Vec<_>>();
            if ids.is_empty() || ids.len() > 2 || ids.len() != proposal.steps().len() {
                anyhow::bail!("payment_step_count_mismatch");
            }
            // Expiry during proving rolls back transactions and reservations together.
            let now = clock()?;
            if now < created || now >= receipt.expires_at { anyhow::bail!("payment_review_expired"); }
            ext.execute("UPDATE ext_native_payments_v1 SET phase='signed', txids=?2 WHERE id=?1",
                params![id, serde_json::to_string(&ids)?])?;
            Ok(())
        }).map_err(EngineError::from)?;
        self.payment_receipt(id)
    }

    /// Read a wallet-bound durable receipt without network activity. A signed
    /// transaction can be recovered after process loss without signing again.
    pub fn payment_receipt(&self, id: &str) -> Result<PaymentReceipt> {
        let conn = connection(self)?;
        let mut receipt = read(&conn, id)?;
        let mut all_mined = !receipt.txids.is_empty();
        for txid in &receipt.txids {
            if let Some(transaction) = self
                .transaction(txid)
                .map_err(|_| failed("payment_storage_failed"))?
            {
                all_mined &= transaction.mined_height.is_some();
            } else {
                // Step 2 of a ZIP 320 TEX bundle (ephemeral -> TEX) is stored in
                // `transactions` with signed `raw` bytes even if `v_transactions` omits it.
                let raw_id =
                    TxId::from_hex(txid).ok_or_else(|| failed("payment_storage_failed"))?;
                let mined: Option<u32> = conn
                    .query_row(
                        "SELECT mined_height FROM transactions WHERE txid = ?1 AND raw IS NOT NULL",
                        [raw_id.as_ref()],
                        |r| r.get::<_, Option<u32>>(0),
                    )
                    .optional()
                    .map_err(|_| failed("payment_storage_failed"))?
                    .ok_or_else(|| failed("payment_storage_failed"))?;
                all_mined &= mined.is_some();
            }
        }
        if all_mined {
            receipt.phase = "mined".into();
        }
        Ok(receipt)
    }

    /// Submit the already-saved native transaction through the accepted channel.
    /// No automatic retry, signing, address query or direct endpoint is reachable.
    /// Cancellation after the attempt begins preserves its unknown receipt.
    pub async fn submit_payment_with_source(
        &self,
        source: &super::super::NativeWalletSource,
        id: &str,
        cancel: Arc<AtomicBool>,
    ) -> Result<PaymentReceipt> {
        let _lease = Arc::new(database_lease::shared(&self.paths.data_db)?);
        self.require_wallet_source(source)?;
        let cancelled = || EngineError::Message("native_operation_cancelled".into());
        if cancel.load(Ordering::Acquire) {
            return Err(cancelled());
        }
        let cancellation = async {
            loop {
                if cancel.load(Ordering::Acquire) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let operation = async {
            let conn = connection(self)?;
            let receipt = self.payment_receipt(id)?;
            if matches!(receipt.phase.as_str(), "accepted" | "mined") {
                return Ok(receipt);
            }
            if !matches!(receipt.phase.as_str(), "signed" | "unknown") {
                return Err(failed("payment_not_signed"));
            }
            // The source's own client is retained after identity verification.
            // In particular, never call connect_submission or read self.server.
            let mut supplied = source.submission_client();
            Self::assert_wallet_source_chain(&mut supplied, self.network).await?;
            self.require_wallet_source(source)?;
            if cancel.load(Ordering::Acquire) {
                return Err(cancelled());
            }
            let changed = conn.execute(
                "UPDATE ext_native_payments_v1 SET phase='unknown' WHERE id=?1 AND phase IN ('signed','unknown')",
                [id],
            ).map_err(|_| failed("payment_storage_failed"))?;
            if changed != 1 {
                return self.payment_receipt(id);
            }
            let mut client = Some(BroadcastConnection::Supplied(
                Box::new(supplied),
                _lease.clone(),
                source.clone(),
            ));
            let mut db = self.open_db()?;
            for txid in &receipt.txids {
                if cancel.load(Ordering::Acquire) {
                    return Err(cancelled());
                }
                let txid = TxId::from_hex(txid).ok_or_else(|| failed("payment_storage_failed"))?;
                if !submission_acknowledged(
                    self.broadcast_one(&mut client, &mut db, txid, &_lease)
                        .await,
                )? {
                    return self.payment_receipt(&receipt.id);
                }
            }
            if cancel.load(Ordering::Acquire) {
                return Err(cancelled());
            }
            self.require_wallet_source(source)?;
            conn.execute(
                "UPDATE ext_native_payments_v1 SET phase='accepted' WHERE id=?1",
                [&receipt.id],
            )
            .map_err(|_| failed("payment_storage_failed"))?;
            self.payment_receipt(&receipt.id)
        };
        tokio::select! {
            biased;
            _ = cancellation => Err(cancelled()),
            result = tokio::time::timeout(Duration::from_secs(180), operation) => result.unwrap_or_else(|_| Err(EngineError::Transport("supplied source submission deadline exceeded".into()))),
        }
    }

    /// Submit ONLY the already-saved signed bytes. Retrying this operation cannot
    /// create a replacement payment. Lost replies remain unknown; explicit node
    /// rejections surface as errors while the signed receipt remains recoverable.
    pub async fn submit_payment(&self, id: &str) -> Result<PaymentReceipt> {
        let _source_lease = self.network_operation_lease()?;
        let conn = connection(self)?;
        let receipt = self.payment_receipt(id)?;
        if matches!(receipt.phase.as_str(), "accepted" | "mined") {
            return Ok(receipt);
        }
        if !matches!(receipt.phase.as_str(), "signed" | "unknown") {
            return Err(failed("payment_not_signed"));
        }
        // Refuse a changed chain before changing the durable receipt. Keep this
        // verified connection for submission; do not reconnect after the check.
        let mut client = Some(self.connect_submission(&_source_lease).await?);
        conn.execute(
            "UPDATE ext_native_payments_v1 SET phase='unknown' WHERE id=?1",
            [id],
        )
        .map_err(|_| failed("payment_storage_failed"))?;
        let mut db = self.open_db()?;
        for id in &receipt.txids {
            let txid = TxId::from_hex(id).ok_or_else(|| failed("payment_storage_failed"))?;
            if !submission_acknowledged(
                self.broadcast_one(&mut client, &mut db, txid, &_source_lease)
                    .await,
            )? {
                return self.payment_receipt(&receipt.id);
            }
        }
        conn.execute(
            "UPDATE ext_native_payments_v1 SET phase='accepted' WHERE id=?1",
            [&receipt.id],
        )
        .map_err(|_| failed("payment_storage_failed"))?;
        self.payment_receipt(&receipt.id)
    }
}
