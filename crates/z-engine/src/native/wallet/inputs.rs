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

    /// Whether a block that this wallet read spends each input. No network activity.
    pub fn inputs_spent(&self, names: &[String]) -> Result<InputsSpent> {
        let inputs = Input::parse_all(names)?;
        let _lease = database_lease::shared(&self.paths.data_db)?;
        let before = self.scanned_height()?;
        let spent = {
            let mut conn = read_only(&self.paths.data_db)?;
            let conn = conn.transaction().map_err(failed)?;
            inputs
                .iter()
                .map(|input| input_spent(&conn, input, before))
                .collect::<Result<_>>()?
        };
        // A rewind meanwhile means that less was read.
        Ok(InputsSpent {
            height: before.min(self.scanned_height()?),
            spent,
        })
    }
}

fn input_spent(conn: &rusqlite::Connection, input: &Input, scanned: u32) -> Result<Option<bool>> {
    let row: Option<(bool, bool)> = match input {
        Input::Note { pool, nf } => {
            let pool = pool.name();
            // A note above the filled blocks is known, but what follows it is not.
            conn.query_row(
                &format!(
                    "SELECT EXISTS(
                         SELECT 1 FROM {pool}_received_note_spends s
                         JOIN transactions st ON st.id_tx = s.transaction_id
                         WHERE s.{pool}_received_note_id = n.id AND st.mined_height IS NOT NULL),
                       COALESCE(t.mined_height <= ?2, 0)
                     FROM {pool}_received_notes n
                     JOIN transactions t ON t.id_tx = n.transaction_id
                     WHERE n.nf = ?1"
                ),
                params![nf.as_slice(), scanned],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        }
        // Compact scanning does not read transparent spends here. A coin is unspent only up
        // to the height at which it was last seen among the unspent ones.
        Input::Outpoint { txid, index } => conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM transparent_received_output_spends s
                 JOIN transactions st ON st.id_tx = s.transaction_id
                 WHERE s.transparent_received_output_id = o.id AND st.mined_height IS NOT NULL),
               COALESCE(o.max_observed_unspent_height >= ?3, 0)
             FROM transparent_received_outputs o
             JOIN transactions t ON t.id_tx = o.transaction_id
             WHERE t.txid = ?1 AND o.output_index = ?2",
            params![txid.as_ref(), index, scanned],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ),
    }
    .optional()
    .map_err(failed)?;
    Ok(row.and_then(|(spent, read)| (spent || read).then_some(spent)))
}
