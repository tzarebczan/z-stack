use super::{to_hex, WebWallet};
use crate::error::{EngineError, Result};
use crate::inputs::{Input, InputsSpent, PaymentInputs, Spender};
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
        let inputs = Input::parse_all(names)?
            .iter()
            .map(|input| match input {
                Input::Note { pool, nf } => {
                    let nf = to_hex(nf);
                    self.notes()
                        .iter()
                        .find(|note| note.pool == pool.name() && note.nf == nf)
                        .map_or((None, None), |note| {
                            // Only the block scan writes this height.
                            if let Some(height) = note.spent_height {
                                let by = note.spent_in.as_deref();
                                return (Some(true), by.map(|id| spender(id, height)));
                            }
                            let open = !note.spent || self.is_unmined(note.spent_in.as_deref());
                            (open.then_some(false), None)
                        })
                }
                Input::Outpoint { txid, index } => self.outpoint_spent(txid, *index),
            })
            .collect();
        Ok(InputsSpent::new(self.scanned_height(), inputs))
    }

    fn outpoint_spent(&self, txid: &TxId, index: u32) -> (Option<bool>, Option<Spender>) {
        let wire = to_hex(txid.as_ref());
        let unknown = (None, None);
        let Some(utxo) = self
            .utxos
            .iter()
            .find(|utxo| utxo.txid == wire && utxo.index == index)
        else {
            return unknown;
        };
        // Address lookups do not read every block; only the compact scan does. What it read
        // counts while it lies on the wallet's chain.
        let Some(read) = self.transparent_scan.as_ref().filter(|scan| {
            scan.height <= self.scanned_height()
                && self.hash_at(scan.height) == Some(scan.hash.as_str())
        }) else {
            return unknown;
        };
        if let Some(spend) = utxo
            .scanned_spend
            .as_ref()
            .filter(|spend| spend.height <= read.height)
        {
            return (Some(true), Some(spender(&spend.txid, spend.height)));
        }
        // Somebody says that it was spent, but no block that was read shows it.
        if utxo.spent && !self.is_unmined(utxo.spent_in.as_deref()) {
            return unknown;
        }
        // The scan did not see the coin arrive, so it may have passed its spend as well.
        if utxo.height == 0 || utxo.height < self.birthday() {
            return unknown;
        }
        #[cfg(feature = "transparent-pir")]
        if self
            .transparent_pir
            .may_miss_a_spend(&wire, index, self.scanned_height())
        {
            return unknown;
        }
        (
            (read.height == self.scanned_height()).then_some(false),
            None,
        )
    }

    /// Whether this is a transaction of the wallet that nobody says was mined.
    fn is_unmined(&self, wire: Option<&str>) -> bool {
        wire.and_then(|id| self.txs().get(id))
            .is_some_and(|tx| tx.mined_height.is_none())
    }
}

fn spender(wire: &str, height: u32) -> Spender {
    Spender {
        txid: WebWallet::display_txid(wire),
        height,
    }
}

/// JSON array of input names.
pub fn parse_input_names(json: &str) -> Result<Vec<String>> {
    serde_json::from_str(json).map_err(|_| EngineError::Message("invalid payment input".into()))
}
