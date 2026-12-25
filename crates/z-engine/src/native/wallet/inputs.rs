//! What a signed payment spends, and whether the scanned chain spent it. See `crate::inputs`.
use super::*;
use crate::inputs::{Input, InputPool, InputsSpent, PaymentInputs, Spender};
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

    /// Whether a block that this wallet read spends each input. No network activity.
    pub fn inputs_spent(&self, names: &[String]) -> Result<InputsSpent> {
        let inputs = Input::parse_all(names)?;
        let _lease = database_lease::shared(&self.paths.data_db)?;
        let before = self.scanned_height()?;
        let spent: Vec<_> = {
            let mut conn = read_only(&self.paths.data_db)?;
            let conn = conn.transaction().map_err(failed)?;
            #[cfg(feature = "transparent-pir")]
            let lookup = super::transparent_pir::read_state(&conn)
                .map_err(|_| EngineError::WalletDb("payment inputs were not read".into()))?;
            inputs
                .iter()
                .map(|input| {
                    let answer = input_spent(&conn, input, before)?;
                    #[cfg(feature = "transparent-pir")]
                    let answer = match &lookup {
                        Some((state, old)) => after_lookup(state, *old, input, before, answer),
                        None => answer,
                    };
                    Ok(answer)
                })
                .collect::<Result<_>>()?
        };
        // A rewind meanwhile means that less was read.
        Ok(InputsSpent::new(before.min(self.scanned_height()?), spent))
    }
}

type Spent = (Option<bool>, Option<Spender>);

/// What an answer about a coin is worth if a private lookup supplied the coin or its spend:
/// it stores coins as "seen unspent" up to the tip, also before it has read that far.
#[cfg(feature = "transparent-pir")]
fn after_lookup(
    state: &crate::transparent_pir::ProjectionState,
    old: bool,
    input: &Input,
    scanned: u32,
    (spent, by): Spent,
) -> Spent {
    let Input::Outpoint { txid, index } = input else {
        return (spent, by);
    };
    let coin = crate::web::to_hex(txid.as_ref());
    match spent {
        Some(false) if old || state.may_miss_a_spend(&coin, *index, scanned) => (None, None),
        Some(true) => {
            let claimed = |by: &Spender| {
                TxId::from_hex(&by.txid).is_none_or(|id| {
                    let id = crate::web::to_hex(id.as_ref());
                    old || state.only_claims_spend(&id, &coin, *index)
                })
            };
            (spent, by.filter(|by| !claimed(by)))
        }
        _ => (spent, by),
    }
}

fn input_spent(conn: &rusqlite::Connection, input: &Input, scanned: u32) -> Result<Spent> {
    let read = |row: &rusqlite::Row<'_>| {
        let by: Option<([u8; 32], u32)> = row
            .get::<_, Option<[u8; 32]>>(0)?
            .zip(row.get::<_, Option<u32>>(1)?);
        Ok((by, row.get::<_, bool>(2)?))
    };
    let row = match input {
        Input::Note { pool, nf } => {
            let pool = pool.name();
            // A note above the filled blocks is known, but what follows it is not.
            conn.query_row(
                &format!(
                    "SELECT st.txid, st.mined_height, COALESCE(t.mined_height <= ?2, 0)
                     FROM {pool}_received_notes n
                     JOIN transactions t ON t.id_tx = n.transaction_id
                     LEFT JOIN ({pool}_received_note_spends s
                         JOIN transactions st ON st.id_tx = s.transaction_id
                             AND st.mined_height IS NOT NULL)
                         ON s.{pool}_received_note_id = n.id
                     WHERE n.nf = ?1 ORDER BY st.mined_height LIMIT 1"
                ),
                params![nf.as_slice(), scanned],
                read,
            )
        }
        // Compact scanning does not read transparent spends here. A coin is unspent only up
        // to the height at which it was last seen among the unspent ones.
        Input::Outpoint { txid, index } => conn.query_row(
            "SELECT st.txid, st.mined_height, COALESCE(o.max_observed_unspent_height >= ?3, 0)
             FROM transparent_received_outputs o
             JOIN transactions t ON t.id_tx = o.transaction_id
             LEFT JOIN (transparent_received_output_spends s
                 JOIN transactions st ON st.id_tx = s.transaction_id
                     AND st.mined_height IS NOT NULL)
                 ON s.transparent_received_output_id = o.id
             WHERE t.txid = ?1 AND o.output_index = ?2 ORDER BY st.mined_height LIMIT 1",
            params![txid.as_ref(), index, scanned],
            read,
        ),
    }
    .optional()
    .map_err(failed)?;
    Ok(match row {
        Some((Some((txid, height)), _)) => {
            let txid = TxId::from_bytes(txid).to_string();
            (Some(true), Some(Spender { txid, height }))
        }
        Some((None, true)) => (Some(false), None),
        _ => (None, None),
    })
}

#[cfg(all(test, feature = "transparent-pir"))]
mod tests {
    use super::*;
    use crate::native::wallet::tests::{fixture_account, fixture_wallet};
    use crate::transparent_pir::ProjectionState;

    /// The current SQLite library refuses to store a private lookup's coins, so its rows are
    /// written the way it would: seen among the unspent ones, up to the tip.
    #[test]
    fn a_coin_from_an_incomplete_private_lookup_is_never_called_unspent() {
        let root = tempfile::tempdir().unwrap();
        let wallet = fixture_wallet(root.path());
        let (key, birthday) = fixture_account();
        wallet.replace_scan_db(&key, &birthday).unwrap();
        let conn = rusqlite::Connection::open(&wallet.paths.data_db).unwrap();
        conn.execute_batch(&format!(
            "INSERT INTO blocks (height,hash,time,sapling_tree) VALUES (100,zeroblob(32),0,X'000000');
             DELETE FROM scan_queue;
             INSERT INTO scan_queue (block_range_start, block_range_end, priority) VALUES ({}, 101, 10);",
            wallet.birthday_height()
        ))
        .unwrap();
        assert_eq!(wallet.scanned_height().unwrap(), 100);
        for id in [1u8, 2] {
            conn.execute(
                "INSERT INTO transactions (txid,mined_height,min_observed_height) VALUES (?1,50,1)",
                [[id; 32].as_slice()],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO transparent_received_outputs (transaction_id,output_index,account_id,address,script,value_zat,address_id,max_observed_unspent_height)
                 SELECT (SELECT id_tx FROM transactions WHERE txid=?1),0,account_id,'fixture',x'51',10000,id,100 FROM addresses LIMIT 1",
                [[id; 32].as_slice()],
            )
            .unwrap();
        }
        let name = |id: u8| Input::outpoint(&TxId::from_bytes([id; 32]), 0);
        let both = [name(1), name(2)];
        let ask = || wallet.inputs_spent(&both).unwrap();
        assert_eq!(ask().spent, [Some(false), Some(false)], "no private lookup");

        let mut state = ProjectionState {
            bound_source: Some("ab".repeat(32)),
            covered_through: 60,
            ..Default::default()
        };
        let key = format!("r:{}:0", crate::web::to_hex(&[1; 32]));
        state.records.insert(key, (50, "cd".repeat(32)));
        conn.execute_batch(
            "CREATE TABLE ext_transparent_pir_v1 (id INTEGER PRIMARY KEY CHECK(id=1), state BLOB NOT NULL)",
        )
        .unwrap();
        let save = |state: &ProjectionState| {
            // Version 2: its funding check passed, so nothing is marked unverified.
            let mut value = serde_json::to_value(state).unwrap();
            value["nativeFundingVersion"] = 2.into();
            value["unverifiedOutputs"] = serde_json::json!([]);
            conn.execute(
                "INSERT OR REPLACE INTO ext_transparent_pir_v1 VALUES(1,?1)",
                [serde_json::to_vec(&value).unwrap()],
            )
            .unwrap();
        };
        save(&state);
        assert_eq!(ask().spent, [None, Some(false)]);
        state.complete = true;
        save(&state);
        assert_eq!(
            ask().spent,
            [None, Some(false)],
            "complete, but not to here"
        );
        state.covered_through = 100;
        save(&state);
        assert_eq!(ask().spent, [Some(false), Some(false)]);
        state.projection_invalidated = true;
        save(&state);
        assert_eq!(ask().spent, [None, Some(false)]);

        // A spend that only the lookup's publisher claims has no known spender.
        conn.execute(
            "INSERT INTO transactions (txid,mined_height,min_observed_height) VALUES (?1,70,1)",
            [[3u8; 32].as_slice()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO transparent_received_output_spends (transparent_received_output_id,transaction_id)
             SELECT o.id,(SELECT id_tx FROM transactions WHERE txid=?1) FROM transparent_received_outputs o",
            [[3u8; 32].as_slice()],
        )
        .unwrap();
        let hex = |id: u8| crate::web::to_hex(&[id; 32]);
        state
            .projected_spends
            .insert(format!("s:{}:0:{}:0", hex(3), hex(1)));
        save(&state);
        let answer = ask();
        assert_eq!(answer.spent, [Some(true), Some(true)]);
        let by = Spender {
            txid: TxId::from_bytes([3; 32]).to_string(),
            height: 70,
        };
        assert_eq!(answer.spent_by, [None, Some(by)]);
        // An older format does not tell which coins came from the lookup.
        conn.execute(
            "UPDATE ext_transparent_pir_v1 SET state=?1",
            [serde_json::to_vec(&state).unwrap()],
        )
        .unwrap();
        assert_eq!(ask().spent_by, [None, None]);
        conn.execute("DELETE FROM transparent_received_output_spends", [])
            .unwrap();
        assert_eq!(ask().spent, [None, None]);
        // State that cannot be read is an error, not an answer.
        conn.execute("UPDATE ext_transparent_pir_v1 SET state=x'00'", [])
            .unwrap();
        assert!(wallet.inputs_spent(&both).is_err());
    }
}
