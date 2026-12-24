use super::{to_hex, WebWallet};
use crate::error::{EngineError, Result};
use crate::inputs::{Input, InputsSpent, PaymentInputs};
use zcash_protocol::TxId;

impl WebWallet {
    /// What a signed, unmined payment of this wallet spends. Names only the wallet's own
    /// inputs, not the dummies that pad a shielded bundle.
    pub fn payment_inputs(&self, txid: &str) -> Result<PaymentInputs> {
        let unknown = || EngineError::Message("unknown_payment".into());
        let id = TxId::from_hex(txid.trim()).ok_or_else(unknown)?;
        let wire = to_hex(id.as_ref());
        let agg = self.txs().get(&wire).ok_or_else(unknown)?;
        if !self.pending_txs.contains_key(&id) || agg.mined_height.is_some() {
            return Err(unknown());
        }
        let ours = |spent_in: &Option<String>| spent_in.as_deref() == Some(wire.as_str());
        let mut inputs: Vec<String> = self
            .spend_notes
            .iter()
            .filter(|note| ours(&note.spent_in) && !note.nf.is_empty())
            .map(|note| Input::note(&note.pool, &note.nf))
            .collect();
        for utxo in self.utxos.iter().filter(|utxo| ours(&utxo.spent_in)) {
            let parent = Self::txid_from_hex(&utxo.txid)?;
            inputs.push(Input::outpoint(&parent, utxo.index));
        }
        let (Some(fee_zat), Some(expiry_height)) = (agg.fee_zat, agg.expiry_height) else {
            return Err(unknown());
        };
        if inputs.is_empty() {
            return Err(unknown());
        }
        Ok(PaymentInputs {
            fee_zat,
            expiry_height,
            inputs,
        })
    }

    /// Whether a block that this wallet read spends each input. Reads nothing new.
    pub fn inputs_spent(&self, names: &[String]) -> Result<InputsSpent> {
        self.ensure_scan_healthy()?;
        let spent = Input::parse_all(names)?
            .iter()
            .map(|input| match input {
                Input::Note { pool, nf } => {
                    let nf = to_hex(nf);
                    self.notes()
                        .iter()
                        .find(|note| note.pool == pool.name() && note.nf == nf)
                        .map(|note| note.spent_height.is_some())
                }
                Input::Outpoint { txid, index } => self.outpoint_spent(txid, *index),
            })
            .collect();
        Ok(InputsSpent {
            height: self.scanned_height(),
            spent,
        })
    }

    fn outpoint_spent(&self, txid: &TxId, index: u32) -> Option<bool> {
        let wire = to_hex(txid.as_ref());
        let utxo = self
            .utxos
            .iter()
            .find(|utxo| utxo.txid == wire && utxo.index == index)?;
        let spender = utxo.spent_in.as_ref().and_then(|id| self.txs().get(id));
        if spender.is_some_and(|tx| tx.mined_height.is_some()) {
            return Some(true);
        }
        // Spent, but the wallet does not know by what.
        if utxo.spent && spender.is_none() {
            return None;
        }
        // Address lookups and PIR do not read every block; only the compact scan does.
        let read = self.transparent_scan.as_ref()?;
        (read.height == self.scanned_height()).then_some(false)
    }
}

/// JSON array of input names.
pub fn parse_input_names(json: &str) -> Result<Vec<String>> {
    serde_json::from_str(json).map_err(|_| EngineError::Message("invalid payment input".into()))
}
