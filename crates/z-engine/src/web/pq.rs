//! Post-quantum (ZIP 333 / NU8) transparent support for the wasm snapshot wallet.
//!
//! The native wallet stores PQ keys, coins and proposals in sqlite. The wasm
//! wallet has no relational store, so this module re-derives what is
//! deterministic and keeps the rest in the snapshot:
//!
//! - Keys are a pure function of seed, account and index, so key material is
//!   never persisted. The external window is index 0, which is also every
//!   payment's change target.
//! - Coins come from compact blocks through [`crate::pq_ledger`]. The wallet
//!   matches its own commitment locally, so no address leaves the device. The
//!   ledger rewinds with the wallet and answers only once it covers every
//!   scanned block since NU8.
//! - A signed payment is durable bytes. The SDK persists them across its
//!   encrypted snapshot boundary before broadcasting and drops them once the
//!   spend confirms, carrying the reserve-first uncertainty rule without a
//!   relational proposal table.
//!
//! Signing never reuses a Bonsai key outside one payment: index 0 receives,
//! and a payment spending index 0 pays change back to it, exactly as ZIP 333's
//! spent-key change rule specifies.

use bip39::Mnemonic;
use secrecy::{ExposeSecret, SecretVec};
use serde::Serialize;
use transparent::{bundle::OutPoint, pq::ParameterSet};
use zakura_pq_keys::{
    external_discovery_end, PqKeyIndex, PqKeyPolicy, PqSignRequest, PqSigner, SeedPqSigner,
};
use zcash_client_backend::pq_transparent::payment::{
    propose, Change, PaymentAmount, SelectedCoin, MAX_IRONWOOD_PAYMENT_NOTES,
};
use zcash_client_backend::pq_transparent::PqTransparentReceiver;
use zcash_primitives::transaction::fees::zip317 as prim_zip317;
use zcash_primitives::transaction::pq::pczt::KeyOrigin;
use zcash_primitives::transaction::v7::PqTxOut;
use zcash_protocol::consensus::{BlockHeight, NetworkUpgrade, Parameters};
use zcash_protocol::value::Zatoshis;
use zip32::AccountId;

use crate::error::{EngineError, Result};
use crate::pq_ledger::{decode_blocks, PqLedger, PqLedgerCoin};
use crate::Network;

fn failed(message: impl Into<String>) -> EngineError {
    EngineError::Message(message.into())
}

fn to_hex(bytes: &[u8]) -> String {
    crate::web::to_hex(bytes)
}

fn unhex(input: &str) -> Result<Vec<u8>> {
    if input.len() % 2 != 0 {
        return Err(failed("hex length"));
    }
    let nib = |c: u8| -> Result<u8> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            b'A'..=b'F' => Ok(c - b'A' + 10),
            _ => Err(failed("hex digit")),
        }
    };
    input
        .as_bytes()
        .chunks(2)
        .map(|pair| Ok((nib(pair[0])? << 4) | nib(pair[1])?))
        .collect()
}

/// NU7 halves the marginal fee. ZIP 317 `MARGINAL_FEE` is the pre-NU7 5_000.
fn marginal_fee(network: &Network, target: BlockHeight) -> u64 {
    if network.is_nu_active(NetworkUpgrade::Nu7, target) {
        1_000
    } else {
        5_000
    }
}

fn seed_from_mnemonic(mnemonic: &str) -> Result<SecretVec<u8>> {
    let parsed = Mnemonic::parse_normalized(mnemonic.trim())
        .map_err(|e| failed(format!("invalid mnemonic: {e}")))?;
    Ok(SecretVec::new(parsed.to_seed("").to_vec()))
}

fn account_id(index: u32) -> Result<AccountId> {
    AccountId::try_from(index).map_err(|_| failed("account index out of range"))
}

/// Coins of the watched receiver, returned only when every scanned block was read.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PqCoins {
    coins: Vec<PqCoinRow>,
    spendable_zat: u64,
    /// Unspent mining rewards, which `pq_quote` and `pq_sign` do not spend yet.
    coinbase_zat: u64,
    /// The last block read.
    height: u32,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PqCoinRow {
    #[serde(flatten)]
    coin: PqLedgerCoin,
    spent: bool,
}

/// Reviewed amounts for a proposed payment, for the confirmation step.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PqQuoteOut {
    pub recipient_zat: u64,
    pub change_zat: u64,
    pub fee_zat: u64,
    pub input_count: usize,
}

/// Resolve a payment address into the payment proposal's recipient.
///
/// Transparent, PQ transparent and Orchard-bearing unified recipients are
/// payable. `from_payment_address` returns `None` for every unified address
/// with a payable shielded receiver; that `None` is the library's parsing
/// split, not a spending restriction: `propose` constructs and prices
/// Ironwood outputs for transparent-coin inputs, and the PCZT flow proves
/// them at signing time. Sapling recipients stay out of scope — there is no
/// Sapling prover in this wallet — as do Orchard-encoded recipients and any
/// address with expiry metadata.
/// The key record for external index 0: v1 watches exactly this key.
fn key_record_zero(
    seed: &SecretVec<u8>,
    network: &Network,
    account_index: u32,
    target: BlockHeight,
) -> Result<zakura_pq_keys::PqPublicKeyRecord> {
    let mut signer =
        SeedPqSigner::new(seed, network, target).map_err(|e| failed(format!("pq_signer: {e}")))?;
    let account = account_id(account_index)?;
    let policy = PqKeyPolicy::first_slice();
    let range = PqKeyIndex::ZERO..external_discovery_end([]);
    let keys = signer
        .keygen_public(account, policy, range)
        .map_err(|e| failed(format!("pq keygen: {e}")))?;
    keys.into_iter()
        .next()
        .ok_or_else(|| failed("pq keygen returned no keys"))
}

fn check_nu8(network: &Network, target: BlockHeight) -> Result<()> {
    if network.is_nu_active(NetworkUpgrade::Nu8, target) {
        Ok(())
    } else {
        Err(failed(
            "pq_nu8_inactive: NU8 consensus rules are not active at the target height",
        ))
    }
}

impl crate::web::WebWallet {
    /// The wallet's PQ transparent receive details: the PQ-only unified
    /// address, the single-receiver Revision 2 address the indexer watches,
    /// and the commitment the scan matches outputs by. Index 0 only.
    ///
    /// Bonsai keygen is deterministic and cheap enough to recompute per call;
    /// nothing is persisted about keys.
    pub fn pq_receiver_encoded(&self, mnemonic: &str, target_height: u32) -> Result<String> {
        let target = BlockHeight::from_u32(target_height);
        check_nu8(&self.network(), target)?;
        let seed = seed_from_mnemonic(mnemonic)?;
        let key = key_record_zero(&seed, &self.network(), self.account_index(), target)?;
        let receiver = PqTransparentReceiver::from_provisioned_key(&self.network(), &key, target)
            .map_err(|e| failed(format!("pq receiver: {e:?}")))?;
        let unified = zcash_keys::address::UnifiedAddress::from_pq_transparent_receiver(
            receiver.scheme(),
            *receiver.commitment(),
            None,
            None,
        )
        .to_zcash_address(self.network().network_type())
        .to_string();
        Ok(serde_json::json!({
            "unifiedAddress": unified,
            "watchAddress": receiver.address(),
            "commitmentHex": to_hex(receiver.commitment()),
            "keyIndex": 0,
        })
        .to_string())
    }

    fn pq_activation(&self) -> Result<u32> {
        self.network()
            .activation_height(NetworkUpgrade::Nu8)
            .map(u32::from)
            .ok_or_else(|| failed("pq_nu8_inactive: NU8 is not scheduled on this network"))
    }

    /// Watch one receiver commitment and return the next block to read for it. A new
    /// commitment starts at NU8 activation, whatever the wallet's birthday.
    pub fn pq_watch(&mut self, commitment_hex: &str) -> Result<u32> {
        let activation = self.pq_activation()?;
        let wanted = PqLedger::watching([commitment_hex.trim().to_owned()])
            .ok_or_else(|| failed("pq commitment encoding"))?;
        let ledger = match self.pq_ledger.take() {
            Some(current) if current.same_watch(&wanted) => current,
            _ => wanted,
        };
        Ok(self.pq_ledger.insert(ledger).next_height(activation))
    }

    /// Read PQ inputs and outputs from compact blocks (length-delimited) and return the
    /// next block to read. Only pass blocks from a server that states it fills in the PQ
    /// fields; one without them looks the same as a range without payments.
    pub fn apply_pq_blocks(&mut self, blob: &[u8]) -> Result<u32> {
        let activation = self.pq_activation()?;
        let blocks = decode_blocks(blob)?;
        let mut ledger = self
            .pq_ledger
            .take()
            .ok_or_else(|| failed("pq_incomplete: no receiver is watched"))?;
        let result = ledger.apply(&blocks, activation, self.scanned_height(), |height| {
            self.hash_at(height).map(str::to_owned)
        });
        // Coverage below the retained block hashes is not tied to this wallet's chain.
        // If the next blocks do not fit it, only a fresh read can recover.
        if result.is_err()
            && ledger
                .coverage()
                .is_some_and(|c| self.hash_at(c.height) != Some(&c.hash))
        {
            ledger.reset();
        }
        let next = ledger.next_height(activation);
        self.pq_ledger = Some(ledger);
        result.map(|()| next)
    }

    /// The ledger, if it watches `commitment` and has read every scanned block. Anything
    /// else is an error, so a partial read can never pass for an empty balance.
    fn pq_complete_ledger(&self, commitment_hex: &str) -> Result<&PqLedger> {
        let activation = self.pq_activation()?;
        self.pq_ledger
            .as_ref()
            .filter(|l| {
                l.watches(commitment_hex)
                    && self.scanned_height() >= activation
                    && l.complete_through(activation, self.scanned_height())
            })
            .ok_or_else(|| failed("pq_incomplete: not every block has been checked"))
    }

    /// Every coin of the watched commitment, spent or not. Fails with `pq_incomplete`
    /// until each scanned block since NU8 has been read. Needs no key material.
    pub fn pq_coins(&self, commitment_hex: &str) -> Result<String> {
        let ledger = self.pq_complete_ledger(commitment_hex.trim())?;
        let (mature, immature) = ledger.coinbase_zat(self.scanned_height());
        serde_json::to_string(&PqCoins {
            spendable_zat: ledger.spendable().map(|c| c.value_zat).sum(),
            coinbase_zat: mature + immature,
            height: self.scanned_height(),
            coins: ledger
                .coins()
                .iter()
                .map(|c| PqCoinRow {
                    spent: c.spent_by.is_some(),
                    coin: c.clone(),
                })
                .collect(),
        })
        .map_err(|e| failed(format!("pq coins encode: {e}")))
    }

    /// Select every spendable coin of the ledger and propose the payment. Values and
    /// commitments come from the compact blocks this wallet accepted. The v7 signature
    /// hash commits to them, so a server that lied about a coin gets a payment the
    /// network refuses, never one that pays a different fee. Mirrors the native quote flow; only PQ-coin inputs are
    /// selected (wasm v1 does not mix in legacy UTXOs).
    fn pq_propose(
        &self,
        mnemonic: &str,
        to: &str,
        amount_zat: u64,
        target: BlockHeight,
    ) -> Result<(
        zcash_client_backend::pq_transparent::payment::QuotedPayment,
        usize,
        zakura_pq_keys::PqPublicKeyRecord,
    )> {
        let recipient = crate::pq_recipient::resolve_pq_recipient(&self.network(), target, to)?;
        let seed = seed_from_mnemonic(mnemonic)?;
        let key = key_record_zero(&seed, &self.network(), self.account_index(), target)?;
        let commitment = {
            let receiver =
                PqTransparentReceiver::from_provisioned_key(&self.network(), &key, target)
                    .map_err(|e| failed(format!("pq receiver: {e:?}")))?;
            *receiver.commitment()
        };
        let mut selected: Vec<SelectedCoin> = Vec::new();
        for coin in self.pq_complete_ledger(&to_hex(&commitment))?.spendable() {
            let mut txid: [u8; 32] = unhex(&coin.txid)?
                .try_into()
                .map_err(|_| failed("pq coin transaction id"))?;
            txid.reverse();
            let value = Zatoshis::from_u64(coin.value_zat).map_err(|_| failed("pq coin value"))?;
            selected.push(SelectedCoin::PqTransparent {
                outpoint: OutPoint::new(txid, coin.outpoint_n),
                coin: PqTxOut::new(value, ParameterSet::Bonsai, commitment),
                public_key: key.public_key,
                origin: KeyOrigin::new(
                    zip32::fingerprint::SeedFingerprint::from_seed(seed.expose_secret())
                        .ok_or_else(|| failed("pq seed fingerprint"))?
                        .to_bytes(),
                    333,
                    vec![
                        coin_type(&self.network()),
                        u32::from(account_id(self.account_index())?),
                        u32::from(key.origin.scope.code()),
                        key.origin.index.index(),
                    ],
                    key.origin.policy.scheme.code(),
                    key.origin.policy.profile.code(),
                ),
            });
        }
        if selected.is_empty() {
            return Err(failed("pq_insufficient_funds"));
        }
        // PQ inputs always take spent-key change; no caller change.
        let change: Option<Change> = None;
        let rule = prim_zip317::FeeRule::standard().with_marginal_fee(
            Zatoshis::from_u64(marginal_fee(&self.network(), target))
                .map_err(|_| failed("pq_amount_invalid"))?,
        );
        // Zero is the send-max sentinel: every selected coin is spent and the
        // recipient receives inputs minus the exact fee, so no transparent
        // change output is created at all — the canonical self-shield shape.
        let payment_amount = if amount_zat == 0 {
            PaymentAmount::Max
        } else {
            PaymentAmount::Exact(
                Zatoshis::from_u64(amount_zat).map_err(|_| failed("pq_amount_invalid"))?,
            )
        };
        let quote = propose(
            &self.network(),
            target,
            &selected,
            &recipient,
            payment_amount,
            change.as_ref(),
            &rule,
        )
        .map_err(|e| failed(format!("pq_quote: {e:?}")))?;
        Ok((quote, selected.len(), key))
    }

    /// Quote a PQ transparent payment. Returns amounts for review plus the
    /// unsigned PCZT (hex) that `pq_sign` consumes after confirmation.
    pub fn pq_quote(
        &self,
        mnemonic: &str,
        to: &str,
        amount_zat: u64,
        target_height: u32,
    ) -> Result<String> {
        let target = BlockHeight::from_u32(target_height);
        check_nu8(&self.network(), target)?;
        let (quote, input_count, _key) = self.pq_propose(mnemonic, to, amount_zat, target)?;
        Ok(serde_json::to_string(&serde_json::json!({
            "recipientZat": quote.recipient_value.into_u64(),
            "changeZat": quote.change_value.into_u64(),
            "feeZat": quote.fee.into_u64(),
            "inputCount": input_count,
            "sendMax": amount_zat == 0,
            "pcztHex": to_hex(&quote.pczt.serialize()),
        }))
        .map_err(|e| failed(format!("pq quote encode: {e}")))?)
    }

    /// Collect spendable Ironwood notes as payment inputs, sorted by
    /// descending value. Spending from notes never touches the transparent
    /// pool: every input is a note with a witness against the shared spend
    /// anchor, and every witness belongs to one anchor or the payment API
    /// refuses the mix.
    fn pq_ironwood_inputs(
        &mut self,
        mnemonic: &str,
        target: BlockHeight,
    ) -> Result<Vec<SelectedCoin>> {
        use incrementalmerkletree::Position;
        use zcash_client_backend::pq_transparent::payment::SelectedCoin as Coin;
        let usk = crate::web::prove::usk_from_mnemonic(self, mnemonic)?;
        let fvk = orchard::keys::FullViewingKey::from(usk.orchard());
        let maximum = BlockHeight::from_u32(self.scanned_height());
        let anchor = self
            .spend_anchor_height(maximum)
            .ok_or_else(|| failed("pq_anchor_unavailable"))?;
        let anchor_root = self
            .ironwood_tree
            .root_at_checkpoint_id(&anchor)
            .ok()
            .flatten()
            .ok_or_else(|| failed("pq_anchor_unavailable"))?
            .to_bytes();
        let policy = crate::confirmations_policy(self.network());
        let tree = &self.ironwood_tree;
        // Inputs mirror the wallet readiness rules exactly: notes behind
        // trial-decryption debt or a conflicting pending transaction never
        // enter a payment, because the balance the user reviewed didn't
        // count them either.
        let deferred_txids: std::collections::HashSet<&str> = self
            .deferred
            .iter()
            .map(|item| item.txid.as_str())
            .collect();
        let conflicts = self.ineligible_pending_transactions();
        let mut candidates: Vec<&crate::web::store::StoredNote> = Vec::new();
        for note in self
            .spend_notes
            .iter()
            .filter(|n| n.pool == "ironwood" && !n.spent && n.spent_in.is_none())
        {
            if deferred_txids.contains(note.txid.as_str()) || conflicts.contains(&note.txid) {
                continue;
            }
            let need = if note.is_change {
                u32::from(policy.trusted())
            } else {
                u32::from(policy.untrusted())
            };
            if note.mined_height.saturating_add(need) > u32::from(target) + 1 {
                continue;
            }
            candidates.push(note);
        }
        candidates.sort_by(|a, b| b.value_zat.cmp(&a.value_zat));
        let mut coins = Vec::new();
        for stored in candidates {
            if stored.mined_height > u32::from(anchor) {
                continue;
            }
            let witness = tree
                .witness_at_checkpoint_id(Position::from(stored.position), &anchor)
                .ok()
                .flatten();
            let Some(witness) = witness else {
                continue;
            };
            let leaf = orchard::tree::MerkleHashOrchard::from_cmx(
                &crate::web::store::WebWallet::decode_spend_note(stored)?
                    .commitment()
                    .into(),
            );
            if witness.root(leaf).to_bytes() != anchor_root {
                continue;
            }
            coins.push(Coin::Ironwood {
                note: crate::web::store::WebWallet::decode_spend_note(stored)?,
                path: witness.into(),
                fvk: fvk.clone(),
            });
        }
        Ok(coins)
    }

    /// Propose a payment from shielded notes through the PQ transparent
    /// payment API: shielded inputs, PQ transparent or shielded output,
    /// change returns to the wallet's internal Ironwood receiver. For an exact
    /// amount, inputs are added greedily until the amount plus its fee is
    /// covered; send-max spends every note worth more than its marginal fee.
    fn pq_shielded_propose(
        &mut self,
        mnemonic: &str,
        to: &str,
        amount_zat: u64,
        target: BlockHeight,
    ) -> Result<(
        zcash_client_backend::pq_transparent::payment::QuotedPayment,
        usize,
    )> {
        use zcash_client_backend::pq_transparent::payment::PaymentError;
        let recipient = crate::pq_recipient::resolve_pq_recipient(&self.network(), target, to)?;
        self.finalize_for_spend()?;
        let coins = self.pq_ironwood_inputs(mnemonic, target)?;
        if coins.is_empty() {
            return Err(failed("pq_insufficient_funds"));
        }
        let usk = crate::web::prove::usk_from_mnemonic(self, mnemonic)?;
        let fvk = orchard::keys::FullViewingKey::from(usk.orchard());
        let change_address = fvk.address_at(0u32, zip32::Scope::Internal);
        let change = Change::Ironwood {
            network: self.network().network_type(),
            address: change_address,
            ovk: None,
        };
        let rule = prim_zip317::FeeRule::standard().with_marginal_fee(
            Zatoshis::from_u64(marginal_fee(&self.network(), target))
                .map_err(|_| failed("pq_amount_invalid"))?,
        );
        let payment_amount = if amount_zat == 0 {
            PaymentAmount::Max
        } else {
            PaymentAmount::Exact(
                Zatoshis::from_u64(amount_zat).map_err(|_| failed("pq_amount_invalid"))?,
            )
        };
        // Send-max spends every eligible note (largest first, up to what fits
        // one payment), not just the first one that covers the fee. Like the
        // wallet's own note selection, it skips notes worth no more than the
        // marginal fee: spending them would lower what the recipient gets.
        if matches!(payment_amount, PaymentAmount::Max) {
            let fee = marginal_fee(&self.network(), target);
            let count = coins
                .iter()
                .take_while(|coin| match coin {
                    SelectedCoin::Ironwood { note, .. } => note.value().inner() > fee,
                    _ => false,
                })
                .count()
                .min(MAX_IRONWOOD_PAYMENT_NOTES);
            if count == 0 {
                return Err(failed("pq_insufficient_funds"));
            }
            return match propose(
                &self.network(),
                target,
                &coins[..count],
                &recipient,
                payment_amount,
                Some(&change),
                &rule,
            ) {
                Ok(quote) => Ok((quote, count)),
                Err(PaymentError::InsufficientFunds) => Err(failed("pq_insufficient_funds")),
                Err(e) => Err(failed(format!("pq_quote: {e:?}"))),
            };
        }
        let mut last_err = failed("pq_insufficient_funds");
        for count in 1..=coins.len() {
            match propose(
                &self.network(),
                target,
                &coins[..count],
                &recipient,
                payment_amount,
                Some(&change),
                &rule,
            ) {
                Ok(quote) => return Ok((quote, count)),
                Err(PaymentError::InsufficientFunds) => last_err = failed("pq_insufficient_funds"),
                Err(e) => return Err(failed(format!("pq_quote: {e:?}"))),
            }
        }
        Err(last_err)
    }

    /// Quote a payment from shielded notes to a PQ transparent (or shielded)
    /// recipient. Returns amounts for review plus the unsigned PCZT hex that
    /// `pq_shielded_sign` consumes after confirmation.
    pub fn pq_shielded_quote(
        &mut self,
        mnemonic: &str,
        to: &str,
        amount_zat: u64,
        target_height: u32,
    ) -> Result<String> {
        let target = BlockHeight::from_u32(target_height);
        check_nu8(&self.network(), target)?;
        let (quote, count) = self.pq_shielded_propose(mnemonic, to, amount_zat, target)?;
        Ok(serde_json::to_string(&serde_json::json!({
            "recipientZat": quote.recipient_value.into_u64(),
            "changeZat": quote.change_value.into_u64(),
            "feeZat": quote.fee.into_u64(),
            "inputCount": count,
            "sendMax": amount_zat == 0,
            "pcztHex": to_hex(&quote.pczt.serialize()),
        }))
        .map_err(|e| failed(format!("pq quote encode: {e}")))?)
    }

    /// Sign the PCZT of a confirmed shielded-input PQ quote and return the
    /// raw transaction bytes (hex). Rebuilt deterministically: the snapshot
    /// and the mnemonic pin the same notes, witnesses and change receiver.
    /// The signed payment is recorded as pending, like every other send: its
    /// notes stay reserved until it is mined or expires.
    pub fn pq_shielded_sign(
        &mut self,
        mnemonic: &str,
        to: &str,
        amount_zat: u64,
        target_height: u32,
    ) -> Result<String> {
        use pczt::v3;
        let target = BlockHeight::from_u32(target_height);
        check_nu8(&self.network(), target)?;
        let (quote, _count) = self.pq_shielded_propose(mnemonic, to, amount_zat, target)?;
        let fee = quote.fee;
        let usk = crate::web::prove::usk_from_mnemonic(self, mnemonic)?;
        let request_pczt = v3::Pczt::parse(&quote.pczt.serialize(), &self.network(), target)
            .map_err(|e| failed(format!("pq pczt: {e:?}")))?;
        let mut reply = v3::Pczt::parse(&quote.pczt.serialize(), &self.network(), target)
            .map_err(|e| failed(format!("pq pczt: {e:?}")))?;
        reply
            .finalize_io()
            .map_err(|e| failed(format!("pq io finalize: {e:?}")))?;
        let pk = zcash_primitives::transaction::builder::cached_orchard_proving_key(
            orchard::circuit::OrchardCircuitVersion::PostNu6_3,
        )
        .map_err(|e| failed(format!("pq proving key: {e:?}")))?;
        reply
            .prove(&pk)
            .map_err(|e| failed(format!("pq proving: {e:?}")))?;
        let ask = orchard::keys::SpendAuthorizingKey::from(usk.orchard());
        reply
            .sign_ironwood(&ask)
            .map_err(|e| failed(format!("pq signing: {e:?}")))?;
        let tx = request_pczt
            .combine(reply)
            .and_then(|combined| {
                combined.verify_spent_coins(&[])?;
                combined.finalize()
            })
            .and_then(|signed| signed.extract())
            .map_err(|e| failed(format!("pq finalize: {e:?}")))?;
        let mut bytes = Vec::new();
        tx.write(&mut bytes)
            .map_err(|_| failed("pq transaction encoding"))?;
        self.record_pq_send(&tx, target, fee)?;
        Ok(serde_json::json!({
            "txHex": to_hex(&bytes),
            "txid": tx.txid().to_string(),
        })
        .to_string())
    }

    /// Spendable legacy transparent coins with the key each one needs, largest first.
    /// Eligibility is the wallet's ordinary transparent rule. Known coinbase is left
    /// out: consensus lets it fund shielded outputs only. So are coins worth no more
    /// than their own marginal fee.
    #[cfg(feature = "transparent-inputs")]
    fn pq_legacy_inputs(
        &mut self,
        target: BlockHeight,
    ) -> Result<
        Vec<(
            SelectedCoin,
            transparent::keys::TransparentKeyScope,
            transparent::keys::NonHardenedChildIndex,
        )>,
    > {
        use transparent::address::Script;
        use transparent::bundle::{OutPoint, TxOut};
        use transparent::keys::{NonHardenedChildIndex, TransparentKeyScope};
        let entries = self.public_transparent_entries()?;
        let ufvk = self.decode_ufvk()?;
        let account = ufvk
            .transparent()
            .ok_or_else(|| failed("payment_key_failed"))?;
        let policy = crate::confirmations_policy(self.network());
        let conflicts = self.ineligible_pending_transactions();
        let floor = marginal_fee(&self.network(), target);
        let mut coins = Vec::new();
        for utxo in self.utxos.iter().filter(|utxo| {
            !utxo.spent
                && utxo.value_zat > floor
                && utxo.coinbase != crate::web::store::CoinbaseStatus::Coinbase
        }) {
            if !self.utxo_ready(utxo, target.into(), &policy, &conflicts) {
                continue;
            }
            let script = unhex(&utxo.script)?;
            let Some((_, _, scope, index)) = entries.iter().find(|(known, _, scope, _)| {
                *known == script && *scope != TransparentKeyScope::EPHEMERAL
            }) else {
                continue;
            };
            let index = NonHardenedChildIndex::from_index(*index)
                .ok_or_else(|| failed("payment_key_failed"))?;
            let public_key = account
                .derive_address_pubkey(*scope, index)
                .map_err(|_| failed("payment_key_failed"))?;
            let txid: [u8; 32] = unhex(&utxo.txid)?
                .try_into()
                .map_err(|_| failed("pq legacy outpoint"))?;
            let mut script_pubkey = Script::default();
            script_pubkey.0 .0 = script;
            coins.push((
                SelectedCoin::Legacy {
                    outpoint: OutPoint::new(txid, utxo.index),
                    coin: TxOut::new(
                        Zatoshis::from_u64(utxo.value_zat)
                            .map_err(|_| failed("pq_amount_invalid"))?,
                        script_pubkey,
                    ),
                    public_key,
                },
                *scope,
                index,
            ));
        }
        coins.sort_by_key(|(coin, _, _)| match coin {
            SelectedCoin::Legacy { coin, .. } => std::cmp::Reverse(coin.value().into_u64()),
            _ => std::cmp::Reverse(0),
        });
        Ok(coins)
    }

    /// Propose a payment from legacy transparent coins only. Change returns to the
    /// wallet's internal Ironwood receiver, as for its other transparent-funded sends.
    /// Notes never join: a payment reviewed as public must not spend private funds.
    #[cfg(feature = "transparent-inputs")]
    #[allow(clippy::type_complexity)]
    fn pq_transparent_funded_propose(
        &mut self,
        to: &str,
        amount_zat: u64,
        target: BlockHeight,
    ) -> Result<(
        zcash_client_backend::pq_transparent::payment::QuotedPayment,
        Vec<(
            transparent::keys::TransparentKeyScope,
            transparent::keys::NonHardenedChildIndex,
        )>,
    )> {
        use zcash_client_backend::pq_transparent::payment::PaymentError;
        let recipient = crate::pq_recipient::resolve_pq_recipient(&self.network(), target, to)?;
        let (coins, keys): (Vec<_>, Vec<_>) = self
            .pq_legacy_inputs(target)?
            .into_iter()
            .map(|(coin, scope, index)| (coin, (scope, index)))
            .unzip();
        let ufvk = self.decode_ufvk()?;
        let change = Change::Ironwood {
            network: self.network().network_type(),
            address: ufvk
                .orchard()
                .ok_or_else(|| failed("payment_key_failed"))?
                .address_at(0u32, zip32::Scope::Internal),
            ovk: None,
        };
        let rule = prim_zip317::FeeRule::standard().with_marginal_fee(
            Zatoshis::from_u64(marginal_fee(&self.network(), target))
                .map_err(|_| failed("pq_amount_invalid"))?,
        );
        let amount = if amount_zat == 0 {
            PaymentAmount::Max
        } else {
            PaymentAmount::Exact(
                Zatoshis::from_u64(amount_zat).map_err(|_| failed("pq_amount_invalid"))?,
            )
        };
        // An exact amount takes as few coins as cover it. Send-max takes them all, or the
        // largest that fit in one transaction.
        let counts: Vec<usize> = match amount {
            PaymentAmount::Max => (1..=coins.len()).rev().collect(),
            PaymentAmount::Exact(_) => (1..=coins.len()).collect(),
        };
        for count in counts {
            match propose(
                &self.network(),
                target,
                &coins[..count],
                &recipient,
                amount,
                Some(&change),
                &rule,
            ) {
                Ok(quote) => return Ok((quote, keys[..count].to_vec())),
                Err(PaymentError::InsufficientFunds | PaymentError::TooLarge) => {}
                Err(e) => return Err(failed(format!("pq_quote: {e:?}"))),
            }
        }
        Err(failed("pq_insufficient_funds"))
    }

    /// Quote a payment from legacy transparent coins to a PQ transparent recipient.
    /// Zero amount is send-max. Needs no recovery phrase.
    #[cfg(feature = "transparent-inputs")]
    pub fn pq_transparent_funded_quote(
        &mut self,
        to: &str,
        amount_zat: u64,
        target_height: u32,
    ) -> Result<String> {
        let target = BlockHeight::from_u32(target_height);
        check_nu8(&self.network(), target)?;
        let (quote, keys) = self.pq_transparent_funded_propose(to, amount_zat, target)?;
        Ok(serde_json::json!({
            "recipientZat": quote.recipient_value.into_u64(),
            "changeZat": quote.change_value.into_u64(),
            "feeZat": quote.fee.into_u64(),
            "inputCount": keys.len(),
            "sendMax": amount_zat == 0,
        })
        .to_string())
    }

    /// Sign a payment from legacy transparent coins and record it as pending, like
    /// every other send.
    ///
    /// The wallet keeps no raw funding transactions, so the coins are not checked
    /// against them here. Every signature commits to the value and script of every
    /// input, so a coin a server misreported makes the payment invalid, never costlier.
    #[cfg(feature = "transparent-inputs")]
    pub fn pq_transparent_funded_sign(
        &mut self,
        mnemonic: &str,
        to: &str,
        amount_zat: u64,
        target_height: u32,
    ) -> Result<String> {
        use pczt::v3;
        let target = BlockHeight::from_u32(target_height);
        check_nu8(&self.network(), target)?;
        let usk = crate::web::prove::usk_from_mnemonic(self, mnemonic)?;
        let (quote, keys) = self.pq_transparent_funded_propose(to, amount_zat, target)?;
        let fee = quote.fee;
        let mut pczt = v3::Pczt::parse(&quote.pczt.serialize(), &self.network(), target)
            .map_err(|e| failed(format!("pq pczt: {e:?}")))?;
        pczt.finalize_io()
            .map_err(|e| failed(format!("pq io finalize: {e:?}")))?;
        // Shielded change needs a proof; without change this does nothing.
        let pk = zcash_primitives::transaction::builder::cached_orchard_proving_key(
            orchard::circuit::OrchardCircuitVersion::PostNu6_3,
        )
        .map_err(|e| failed(format!("pq proving key: {e:?}")))?;
        pczt.prove(&pk)
            .map_err(|e| failed(format!("pq proving: {e:?}")))?;
        for (input, (scope, index)) in keys.into_iter().enumerate() {
            let key = usk
                .transparent()
                .derive_secret_key(scope, index)
                .map_err(|_| failed("payment_key_failed"))?;
            pczt.sign_legacy(input, &key)
                .map_err(|e| failed(format!("pq legacy signing: {e:?}")))?;
        }
        let tx = pczt
            .finalize()
            .and_then(|signed| signed.extract())
            .map_err(|e| failed(format!("pq finalize: {e:?}")))?;
        let mut bytes = Vec::new();
        tx.write(&mut bytes)
            .map_err(|_| failed("pq transaction encoding"))?;
        self.record_pq_send(&tx, target, fee)?;
        Ok(serde_json::json!({
            "txHex": to_hex(&bytes),
            "txid": tx.txid().to_string(),
        })
        .to_string())
    }

    /// Records a signed note- or legacy-funded PQ payment through the same path as the
    /// wallet's other sends: the funds it spends are marked pending (and come
    /// back if it expires unmined), and outputs back to this wallet, such as
    /// change, count as pending receipts.
    fn record_pq_send(
        &mut self,
        tx: &zcash_primitives::transaction::Transaction,
        target: BlockHeight,
        fee: Zatoshis,
    ) -> Result<()> {
        use zcash_client_backend::data_api::{SentTransaction, SentTransactionOutput, WalletWrite};
        use zcash_client_backend::wallet::{Note as WalletNote, Recipient};
        use zcash_client_backend::TransferType;
        let mut keys = std::collections::HashMap::new();
        keys.insert(crate::web::write::ACCOUNT, self.decode_ufvk()?);
        let tip = BlockHeight::from_u32(self.scanned_height());
        let decrypted =
            zcash_client_backend::decrypt_transaction(&self.network(), None, Some(tip), tx, &keys);
        let mut outputs = Vec::new();
        for output in decrypted.ironwood_outputs() {
            if !matches!(
                output.transfer_type(),
                TransferType::Incoming | TransferType::AccountInternal
            ) {
                continue;
            }
            let (note, pool) = output.note();
            outputs.push(SentTransactionOutput::from_parts(
                output.index(),
                Recipient::InternalShielded {
                    receiving_account: crate::web::write::ACCOUNT,
                    external_address: None,
                    note: Box::new(WalletNote::Orchard {
                        note: note.clone(),
                        pool: *pool,
                    }),
                },
                Zatoshis::from_u64(note.value().inner())
                    .map_err(|_| failed("pq record: note value"))?,
                None,
            ));
        }
        #[cfg(feature = "transparent-inputs")]
        let sent = SentTransaction::new(
            tx,
            std::time::UNIX_EPOCH.into(),
            target.into(),
            crate::web::write::ACCOUNT,
            &outputs,
            fee,
            &[],
        );
        #[cfg(not(feature = "transparent-inputs"))]
        let sent = SentTransaction::new(
            tx,
            std::time::UNIX_EPOCH.into(),
            target.into(),
            crate::web::write::ACCOUNT,
            &outputs,
            fee,
        );
        self.store_transactions_to_be_sent(&[sent])
            .map_err(|e| failed(format!("pq record: {e}")))
    }

    /// Sign the PCZT of a confirmed quote and return the raw transaction
    /// bytes (hex). The SDK persists them in its encrypted store before
    /// broadcasting: the signed bytes are the reserve-first recovery object.
    pub fn pq_sign(
        &self,
        mnemonic: &str,
        to: &str,
        amount_zat: u64,
        target_height: u32,
    ) -> Result<String> {
        use pczt::v3;
        let target = BlockHeight::from_u32(target_height);
        check_nu8(&self.network(), target)?;
        let (quote, _, key) = self.pq_propose(mnemonic, to, amount_zat, target)?;
        let seed = seed_from_mnemonic(mnemonic)?;
        let request_pczt = v3::Pczt::parse(&quote.pczt.serialize(), &self.network(), target)
            .map_err(|e| failed(format!("pq pczt: {e:?}")))?;
        let mut reply = v3::Pczt::parse(&quote.pczt.serialize(), &self.network(), target)
            .map_err(|e| failed(format!("pq pczt: {e:?}")))?;
        // `verify_spent_coins` is not called: it needs the full funding transactions,
        // and asking for one by ID would name this wallet's coins to the server.
        // Shielded outputs of the payment are proven here, in the same session
        // as the signatures: the wallet plays the IO Finalizer and Prover
        // roles before signing, exactly as the upstream shielding reference
        // does. `prove` is a no-op when the payment has no Ironwood bundle, so
        // transparent-only payments are unchanged.
        reply
            .finalize_io()
            .map_err(|e| failed(format!("pq io finalize: {e:?}")))?;
        let pk = zcash_primitives::transaction::builder::cached_orchard_proving_key(
            orchard::circuit::OrchardCircuitVersion::PostNu6_3,
        )
        .map_err(|e| failed(format!("pq proving key: {e:?}")))?;
        reply
            .prove(&pk)
            .map_err(|e| failed(format!("pq proving: {e:?}")))?;
        let mut signer = SeedPqSigner::new(&seed, &self.network(), target)
            .map_err(|e| failed(format!("pq_signer: {e}")))?;
        reply
            .sign_bonsai(|request| {
                if key.public_key != *request.public_key() {
                    return Err(zakura_pq_keys::PqSignerError::InvalidRange);
                }
                let sig = signer.sign(&[PqSignRequest {
                    origin: key.origin,
                    message: request.digest().to_vec(),
                    ctx: request.signing_context().into(),
                }])?;
                // One request in, one signature out; a short reply is an error, never a panic.
                let first = sig
                    .into_iter()
                    .next()
                    .ok_or(zakura_pq_keys::PqSignerError::InvalidRange)?;
                Ok::<_, zakura_pq_keys::PqSignerError>(Some(first.0))
            })
            .map_err(|e| failed(format!("pq signing: {e:?}")))?;
        // Combine request and signed reply, finalize the PQ spends, extract the
        // authorized transaction. Mirrors sqlite `store_signed_..`.
        let tx = request_pczt
            .combine(reply)
            .and_then(|combined| combined.finalize())
            .and_then(|signed| signed.extract())
            .map_err(|e| failed(format!("pq finalize: {e:?}")))?;
        let mut bytes = Vec::new();
        tx.write(&mut bytes)
            .map_err(|_| failed("pq transaction encoding"))?;
        Ok(serde_json::json!({
            "txHex": to_hex(&bytes),
            "txid": tx.txid().to_string(),
        })
        .to_string())
    }
}

fn coin_type(network: &Network) -> u32 {
    use zcash_protocol::consensus::NetworkConstants;
    network.coin_type()
}

#[cfg(all(test, feature = "native"))]
mod tests {
    use super::*;
    use crate::keys::account_from_mnemonic;
    use crate::keys::REGTEST_FAUCET_MNEMONIC;
    use crate::pq_ledger::tests::encode;
    use crate::pq_ledger::{PqBlock, PqIn, PqOut, PqTx};
    use crate::web::WebWallet;
    use zcash_client_backend::data_api::read_history_transaction;
    use zcash_primitives::transaction::Transaction;
    use zcash_protocol::consensus::BranchId;

    /// Real NU8 regtest history of the faucet wallet's index-0 PQ receiver,
    /// captured from zingod `GetTaddressTransactions` at tip 243: the first
    /// migration funding (h221), its spend (h224) and a second funding (h241).
    const HISTORY_JSON: &str = r##"[{"height":221,"txHex":"0700008020a387879230e14255010000020000b80b000000000000050048f4ffffffffffff0100007c01a9557fc14a21b27fe7d2c05b55be88898ddb1096eef8ff83fe4964f3246fce5900000000ffffffff01c8c5f008000000001976a914d3c0870e8e13a9ec320f1280889127aa15a4c0a188ac000180f0fa0200000000000153296b4f455731d509a1985284f8930d58e9c35f0e9bf1c48b2fe101e4bf5b83000000000100006d01006a47304402203566e4a236b3d981478db52f2e894b6427eb3b92f5ec65bfc92c061e372eff34022003c2055c4cb613796441cf226a6bd0604d34ee9cfac0d2b3aa91821f6e68d001012103589ae7c835ce76e23cf8feb32f1adf4a7f2ba0ed2ad70801802b0bcd70e99c1c"},{"height":224,"txHex":"0700008020a387879230e14258010000020000f82a000000000000050008d5ffffffffffff010000a4012389a50a590053f5b68945e05977c89c50d864feb91a8e443824a20cfa135f6e00000000ffffffff0180969800000000001976a914d3c0870e8e13a9ec320f1280889127aa15a4c0a188ac012389a50a590053f5b68945e05977c89c50d864feb91a8e443824a20cfa135f6e01000000ffffffff01d0f4520b00000000000153296b4f455731d509a1985284f8930d58e9c35f0e9bf1c48b2fe101e4bf5b8300000000010000fd241f01006a4730440220054bf3a909dccffa392d2a0ebfae09f3db63008c7aaf7cc53bc2c796d9f2088702204be450a9063d4d49dd212aa281907f51aa40f819bbb806e122f77bdf4f4bc2b7012103589ae7c835ce76e23cf8feb32f1adf4a7f2ba0ed2ad70801802b0bcd70e99c1c0100fdb21e4d841e6cc7bf199fc8132ce1587f569280da2cb26f3887e2eb1488b1348ed2267bcc40f199c167e5e805a6f33dcabdb6e697654d40cefe1c337633e59f637a0fafd7d84899d84bd3048b510e38a1c71b054e32c7e3946a158166f19b420c025791cae148c50f3febbccb3bfd84b15738b18a7d94442ea56e0e63e5e6517dcf59075a828374646a2ddf814b855f01311c0daf0ea588cf622d8eafe51d2d9da2306f561c1b212730be6a04c66533e653334323395414882293c55506c795e01dfe6462a96ca7275556e5a5fc2f51bf91ca9be1251a8b61955f9ab80f2d7cf55c0471c6193e0f04983da740571cd11abdb155576d6dab7a916f8b2ea195fcbf139470247d4ec6c3adcceef6e0eafaf92373de17e59f1eed49216089eebf5e336e41009e08138d56ee447d92c8275be89da89a99a25d962b9954a5701917949f4e7187eecafc361814da7024d36e65a454ae3736d1b20fa86a910f6b56595cc1132898dc94afa08b9bc4db0ba7804c41d10992a9f7006d80b12f45c7ef86f1e6d5001d039dcc97754341e948e90cdfcdfebf171c7f22571a55da24c2fd77af1e869f2caed949e3867b96bbb1649a2fa34838bf9a722090830c2c31e12041682c7afba1d448e7a1eaf6484ab1586c0dc77cf3e8c0a7343f8addfeeccfb0fde39b773eb04f236df435edaf3a26918007fc9e6f0f662eaa13bcbb1441e055fc1581116c69541e44dc0875493c0a44df49e7a3d0d05dfece49a7e7031d2ae0379ff453c6baf0456ba070f5a6e1979867ea2b66d77e16ccc27e0796acbed5336524e918ee9cf7635a7d7b714340e95df636f42b1591437c9bd486b5a9dfd2eb58b12337d5d5d7b4c5a9f06678e17bb40f4f4f2ce2ed8a1a723e6730d67b2145c9baa832db50c7b0f5dcd42997782835fcf26a86c45039ce5c93fa0701870c8dd1ec93d629965813cd3514db418236ef9adbc38a1085e2533d0e599360e77d64bd4120397ca3251d79259cbe8063132cf41374f8a423c443b15f7ba8e133ff04c323e3013b5795e3f24cf40a420984a4df0c6b241b1b777b9fb6c2ebbc9f77dd81ee96234c752edceabd463716aa1cf52136f00f3d5a5a36b52ee875b50046ebaae6e6163a00dbfc56ee1f5efd47eef2ba4038a5e68c696c6a5c2337ae4e707b67725352500da7644942af2db3e60b4e729b74d11ecfffe6261b5598c393ba0e8236641f2448018c2a4c68de583288062ada70adbd22e6da609b6a97ad61f820b914df425b5915d1b8ee4c2f5aab015687eb3e80dd9c6b27ac6edd687613022ce5bc8fec875637f194d4e8f2110f639b51179bbc7145bac57de46950cca1a4133d4db77e85fa5ce114bfaf3c60bbe353ce368432ed2620941466ebbb4704fa97f9690f8b448001c201d74d6761c8a7f863ace5e8ceacae93248a66eb3b1c73289eb4bf74e12030ca95f3206087f163b6eb556346d567e8c065b0b6f207da739071ee721f685ab046bee5306cf6d0d77fbc4d5183486557a7fb2e7e44541109d6c5319cc8942d0cd2904abf244ffd66aaeec68c7fbf9afda8ec881e606591881548d2142d47349c02ab3902d72bd015b29b1e67fe1e3759f1f6f48fd456bfe0671046ea8720de5520c9ec779deb0c9e667d23138a0410063cb19c0ea8f290d8be61e29945d21cd9e002a59c8fad96544c188f1885aee0a011dfeb31aeab3c8e1d7536c6acfde51d808fb705e786a24ad355b47b55c058737d816596af951e2f747d883ab4a740fcf148dcf171af3cc5388282da12b0a4364e383a73b49e546a6d6f40b99d5f6ab2dce90033c37c1bc9bbd9479ebc57685e658c37561d74ac4ab85b0b61a0e5097f12e4e1d04f450fa373be903abb5fbf020585bd28a39ebb45dcf286548412ee4a4c08e45a504bd2c18b8a74885b1299ff3bdbdc2427b49e5516552b80cd617dba889b8129f0a0c5fbeb386f8698c355295915f895267a0da476115fa656ad564b61748dc3697a5702d429113e56214545bf8bed6057f0f375435555e6bcbcac21c820e62328cd801393e0d6b6ddf3c96f19eb16a222ee67302e015c6bbb7ab7f17ae1b11fbc5b6b81f5c80257922aa4dced5c6c5699a1361221d444add6dcede62368004d7df4adb3a8d63a090bea2e7a9fadd5dd65f3d758aba9a629fa6f514d5536c8409e138cfa03a3f6b4f04b8ae651c1ec8fae63152aa57fb964dadfba8420829ca2a98e74d16c96c16b5f3fcaa9da6fbfe6fb1239025aeb4a727055a374e394cd817194ab484e59dd8baea385c2afcc4d5d794a390bad385629b7eea80471d62a33d1b316af5d7cfd04719e6c5c52eec51d55c4a022a4d3f520ba64cd95df5a35b975b8f38e663363c04ad8eed4ba2e7d9362af78722dbad570bc4fa94d141f011b191edaa5352ab244e55b2313ea30a142c45183910d344c5d0a048b3c450c98e9b0e9fa519094978671a59939da99a79a003233e19a13a6325e8c25d7d54a98fd86dca0b446cc50ff3daec2b4a263f7f677aba9cc22190e3e15fb1b8d29c5a6090b68e9aa2d132775586aa79002a7dbe25ed32ac84c0137b5cb870783cd05d0e8029241b4f95db1b859f88057be41248da5c61bdfa6137c648dd665fde77081cb06eab8f60ff0e6f74d04bc686ffe7d2d13aac83360e3451bdfd0a986dd2fd5ca306dd8b8d5bafabe08f0f3323ee9ecbfa36c4b688e85560d7fb4202fc575dc9de9678163cab585f9318ed511e31342fe3a2a0743d43c5ced50e56ec2dbc990093628e56f45cbb0c23afda1257622c7e2f53701194fee3dc675d4e7e9111a2c4deedf883fa1c4c5a2496979608e47cdea8b00333716d2df49b2bde42a7a6009100e503db27188b6a8b1f3273570b09f55a7249acde5fac0df882f5b9c5fcbd0345137161d16dbe60224eb90945d2d4789630aa69de30dce4de59cf9529c3865d8e0e0d9f274341204a9b0e0e801bb78fa300a2ddcda7352ae661028d45b4162b49312ac4e6f7de083b02f92349d5d27e4cef710cf9f95437363d6b71f52326880de6cc7f0774d62311d6726ddf8a5a986d3e67c14474d32a76f1c06e33010d9427cfb6b14a8e10b08cace7db2f27a2c4b2599d6c27455a5d6db1cae48cb404b86700806f88273b2a358b00c22b6e271cbda275af6f1902fba23913783b23bb0599e40183c98e2fee6ebcf9e84bac0d844cd1302e5e4550bcaf48b437b8e8afb5407c596f93a7b548d84e0d97ee96a10167feae47a3b61aa842d4b3c9c25369b8d78cf624948dcbf1504d8968c49d78053a847f3300692090a14caa3e95ff6855d3dfa85d67f3b5e1667d42095086005f11c89b05f23cdcb92ca9759ac80c2c67cf4331153252f44adc472cf5c50ddd391beb6c99ca2a1382a19e1b727cff4a7d34f2517453c71d085530bbf43c5ac69049ca66a4f1631ede7ba8cf5d9731377abff84301e817c418a86d7456b236e0e776415ae7c9b073e24119c893dfa0e48f12c02e73f57719237f493c28e2800623dd44dd91b7bb2ce8b07f1206c7538efd6288b40a1e4cfca1aed0bfbd73b073d1b93946eb67462b753b7cb491a60a22214c98a6ce3a39cde8bf35c4396a643a0a3e1a21d77c430837a91f69fbf732a34c200a3fa60a0458380c48c68d6cfbb2e6fac21e17f9627eb038e5d3e31a0fda109f55d658e939d703d71fef3735c0da0ae46b5aa2a0a9f3167eb462ff0384a04f056e8e105dd3089e65725dc54629dde6bc52ea52a859a5aa7900a2b34ee498d658db44d3a89e330a666701f43f937cb5376149ec64c089ec5cfad2e0e15ee857ed03fe95d5f4d1791a3b8868f0a974d3fbb701a04c587793eb387fcc1d7aabbad4128f1cdf35a30550b35091c1e4464f34dc9df9eb565650382289635c1b0faa960ffe2644ec2a87b0067641713b1707f869d5583d7c9dc4595dc5e66796a3b188e5e1035e19407701ace98098bdf8b30a5dd5c942a723dc8e10b974660d4df24c18a3ef3968ee68a7ae3aa37a46e28e6bc32b5a06f863777c85dcd6566c53715dd19043ad3e2fb798ad2f79fca99bdf8996720cbbd7bb31e579c5bd2f1c637050ac882393cdb04df3e732cea66c104f10e13de8bbe5eb616b778d64974e099010d139f011e24894cbcb43406402d71a5c893e8db2dc5c8f812f1a286f88ad533011d5ae1d58f89e6f4993f94f502f59b9ebd6a607eebab96d942910c28f1bde764f3a98536dd8555956457a67f73b0e4554f478b114211cac63b373ab5d4c29f086c2be9ee17cc62e37a45c915e79a8ec5bff205c23d7a012a6915b864a01c2d2b8f1ef175a8e62a5afbea9af1ed6a6162a9eadbca74659319c6bc377b29ba9e3d9b5b9feccd494fb6d2509545923bbcebb02054b5696fd78882a0f3b6ad48d457740059a9a47f33ce28061e1cad06234fbfcd553fbc42d61b841ce66bd41d427b598cc2de5c78fae13ecf45f3f6bd55904521f0be8ab84332e5f006c62a0a4bf269f04b643556d503abf3a4ff4a4c1b078737e6de53c0ce42098d5cb4e8526b99b4ab673d4b4dd463e14e336f1464c7913931a569c03b38f8a37bb43ef0c2632b2708ea991020894aee0e4a73ac61e381015db328c72bd82dcfddc8e95a8863df225e390bf4c7a4bd59afdb6710e991496f87ac37134ff0fce0f3f7a1b48a55c1b578d7617c89fa6796e01ff47060f16d8685c1c69fc9a15260414059da51330cffed03846c8ee5a403ecf44fab8aa6df64df0f551433496a8bb7054d42962674ae73a21095477d1223576cb54b481024ec41a392876bc2ae02f392d539f97179071cb5409702396cf9b640bfcd68602f71c9db536a448b0cb234828a04ff109efee92dc9c11e5bc5b8a6d4f41c47723ee49d23af29c8d575b1fccc288b3a64f15687e758d367090f77304e55eb3ca1dfe5417b229fefccc802f2138a01cd3cbbee37c3b75cd88a7da5f187704e6f642bbc05a91f939ce289f0b9bd0dbf474a499f5aeabc01eb17fe37e7de90a66bd85281ebb16927f6c32b73f1606e6b11559f82b8215be548ec7c7a755fa6506590caea8cffbcc543fbe803801b25b3f345e4c907d94646210378d9f5c4292a6d06ada5809bf57112a034be6e6a46f5b66f05b3a616570556683226b4eee60eaa9a558a4d07d763632c785c241d7a112bf33ee2acaaf0ef829ff211efbc642f6e25830ddbe22ff781dec6e6c8bb3aba182814d462ae4bace51236193381a21c016ddde96a0bfb62ba627eb9ce95ba2220510afb767e2c9ebbd0d185cce3ee51d7fd2aa4837b73fc9c83fc5c4b65c6673319a2aaec9ad6863d93170f5ea8323bb989d97bb4fecce9dc76aa6a23036eeaeceac0224a5dfab5497320d222196377d003b16a8754a44cdbbf1516271256aa0ccee0bbb32a88696f492779325cd7d145a7a192a971b59383e62cbb5b098663d5cd9a9c6f788c8d19112e3d22ee763c1de9d2d73685bdda5747020d66101bc51e3f55f403e91db64522b50340f75d8478834c621fd6d5759b9fec172ec70a6d58a94a12ce3172b361a966bf227fd090fc7431fcbf50eda1a0f4d03fe735f69b0f9f210f41f72398d6896daa99e14495d3a7f6577deed2081093680987187a36ff480138a8c32283a3d6e700000a3ffd35721e1a09d81cb3e0fbcdb48d97aaad1847fa3d42f19a8827727915617808f9ccba716b6da24ce630608c4b4624df79a56a664c752865abc0f08fc07982ef30d837ac2c40813f50fd0408957c9f6c2e99516edce0eedf738a9c431402d0c58107f2c443e400073d2f7d1803613c176ffbd42fd6ef573f7a68879e6c059e96231dbfe084d309024a2593d25b9507c68804e6cd859d482ef810217a63fa31d46e121773439bb7e2bf63c49f15a0bc491fceb41c7b438eaac00666d6942635a7949f051f3ddd93a05107ef6ad69c2923ed80861dabc7b8e4472863a5c0976cb2625163c6ed3c9783b65586c7341c9383f30d982b2fdbcf9d86993115aae3f28d0cdb32bddfb400001581adcdd951bbd4255b4a562c52aa719ef08cc639d150d1d534a583491993dc13053a302b5aedd2d30e2d3d7a0e8164eb4707c3c4b4d43a296484c14aa62919e3af8f614a32b194c86c044241d70dbdbf26ea5b72298111ab277c2ee040e9fc7a54e5c91d04a2e37d7b17cc627d398cea69fa6811cabcf7671374fa201dd6dfdbe5fa075c0b18ed6ead7446a3a3695c546f1e04215ac063b07b698104b1f2206d87533d5601833e6031c6add11d1a7b4737542ee5ba11a51b3fe453fc39af08d743978467f948255f69478e3205384fee0f1db958165894b13b70420c9d0acec93fdf679f74df843fe40f8cc729cc19094a857e45d5e4e5c01890ded45a5b9bcb2d9d8e9a6a0dd869bb457e6c7115995349adca70f5c27cc1bdc207ea19cf10c85aa294a27fabbfa0d90346eb9cd07108a4a63cc4346e5d25db0560bee62e1411206a4a09717f781f38e3690440030b3896eab966750106fe8a3b0e3f82f433723b632f53b482adb339f22010446a52b20b02fb37ef3847fc1b7eea6960e4997fc84a83e254cc7e1a695dce9b21e07c05dd4631f943d44443ad8cce18aa6633c64ed9b6575ff4723add42bbb5f6a20d833079eb07077fa3c74841cd77ab50e988328d42c4c4ddb7e81862c413f87efa0f6e94e17d62fd7549ce20b615a5a94fad6882ed1c19f5de661189ad22cc22dee7e1d43ce1e588aec0062362939f0cf3686c5e39ed8e784311907cd54532d0ecee0d331e7df176e5b8fd030097b9c9110f25dea04a137bc41311b94fd7a0bb1e582522e0460c2ad76ad1223ce893cbf5a511496bb3e8ec9e4ca4c5d51b44e329f142925cc39bd69d53b791283fa3f053742be779a4d89cf73332b7e1111525a91ef151d4935edb71c6116cc1466337e7f0dba3cc11a02183f78486148eaa5a71cf1321477182752f5e90e2f78a98c13a533e0f9254ece49e8e1f9064c7f6cd609899454186db7b87d64ccb0f441c8302f427d35826b8dfcda8121ca60268b7008aebd9fb301176b6c954cff663bfb9b2b5b0b9bbc3980e4ceb8786cba09b41fdc51518b7f27b31f0895e79ea00cf1b01cbf41caee4f9a71b272867a80b0709164850a6dd853c8306064f5a165ffa1c654d4bd0490263b661e9ea264d564f814dd37d2c44c69fa1b7984cc340e652bf9574f13d0f48756571e1637f033a230e0f3fcce7778612eaf6d5d64638a90cbc52404cc448252871306c349dd9dbdeda9b5ff6078339b5d82272d0af3f87a04c135ac37ccd00764ed417e81f2ff997a946a503a7e90f144237f084ed5934beb9888c2dbe9df3331021590e22d3d01acd52e7ead0daa3af169eeecd906e000025c3af18ced146ab344274ebb12326f7937f884ece9cb7e0302616b0038c03651e1aebe15f8db0c0874963d2d27441fc92c37eae1e0d8a20ea3b5c0130a75ecf4cec1e669df8eba1071a7aed3a2ccd32aaf40ae99f4b9933a95f5e18de75f81e1f19ef72b537efd72dc95eaa96f76652031b8db0264994fe6767e82ed116430e2d316e5526611b3bb83c477e2f776bffa04c0bad281ae79b59dc9263c750f6d6593fb5abd546ae2d8a1d139101709d48cf552d266da22f3e8bb3e9fd3905ea1566650dfe280f66d32122ffb827f088b5c92fe92caf13117ddd94a3ba5d9435eabbcf85a60305cd4bfe6349d83e148845c3b0466fa35ded0944e390fc9cdf46adf76172650da0824e0771b6fb550ec2e32a54e3ddb2fd8ebcf6404223ff00695ef45a9ece34d7de093ccf991d39d7f809ac9a4405b64c6c043144632e94ea277ecdb6f99745c8034d11e749fe2e60c4f8c3c35b1f880746f716f40b324bb09e3bedd970a7db24ad8fcedf570f6cf5aa6622c716203e8bc57f0e511f520f9e698916900c4ea9febe7ddee895fb3f0e6b9504901e2adc7d4ef252e6869e10036a99e240fdac1fccbf475594780d8a3885254c9d931bf4b5d2b9e9e1ee8b5583b28dc6e5bd9d74e99463f5ad313867d473dfde30a1e279941d335d4a0679b5db1766e41558d0d2ed2098f76000c12f691aa3f85e843744ea82789c27326243e6bab5f6955005ae91e318a6d83d2fda05f1fdd3ca165dfeb912244ff4730e5af674250b0a17706fc18b36c9d1159bc08d73437d6c53398faafbded4ba89f200626b978e53ec6bbe4677127f48e7c98e22b6751bd48c7e8eaa84d8f9341fd0820c785aba63a271496b7c48c3976256c76cdf8bcc31b31bea13607ff4ca4135b16544c2b8b57c212a208c8deee84820e5ddec379ed0a63d8191e3de26d0b3885bd1c25209ccda2edc63cd64bd638a5350bba9b8dc25bcedba0d9e18c799c5909a427aac158cb2972282da301d70ab857ad6771d94f66067615da3734202e7d6302b9eb648fbe318e599f66a007c6512804474f8b59ce9cf92218c111bb3646da73c555bcc12ef2c91e2d9efab755207c8c42e9b59c743c309be23a773d420a70144c42a75461fb734fe8a58e47d52b777265628d1e7722b4bdf5bf22cdd29dfc515a96ce8be6cf1e4ae8154b74f02c3e6643fa1466e31e5ef540d9409613f3667fbe208a6d2b91027b13588cd35e98a4858d530b6fd32edfb6fb44aff465ab73d25a1828ee4dcf51a7c55cdd727350b60c74251603c96a3a90095d38361f1e63aa7f36313999aa819db409d03ff56674f1ccea08493530f5ddbd7af5687855bc1782762f6bd0dc23797f566f96e417e49313f5acae65ab91417c7a770cdbe6c4b39472adbf3344b9aabc9224a81012af064f90e052cb7980c09e21981580062a3b4384eb347dc5582567b3d3302e11a9a37cdc4fafa90856a518e84b2c0994d10d52fc61090515693e64da7979ed57ef42c0431b23d8ce06e81041881ef030785d469dabd453b816b0e142568154e65a56d659f4a299863ec911f4457223351830defe1bfd914041a9ad6ae1f3a331e9eb042651f224295cb240503113edb77e555652a2ef1b14f9e347837d0a1f076e6b257f43ddeb9bce0e5e1260a6dac336393a25e1c2b226c045b844ef4c55b3beaef1967918a8bd1753c1245c0c9bbdc125252b617fd54a479080000106e3e547f6d933b11881f1b39a5e8c5eb440c82e887fd999674aa7defa9f6540c4f6884872f6bce4c949e0689f09a9078f450aac6199c97b77f823a19f859673c08841f7105b261fd0580e26a4fb7858e8d64f0bfe7e51b17f91c15e5a5beeb0cccaf768c2e22f01934144c951a64754779c774c051de6a844b11ae24dc18c8c884cebb977e2a344312967e96d0e9be55e380c6fcbf41df8f03115b67925fc08e7d4d3c293bcea0ebfc7405399e4a50b29c0deab3c16649700e1bc95bd778e136523834c448607b584ea3db76510e90ef2af3194613be48c46bb0a2a415ae9c20b84cb0fe05dd4ba6325caf4094193ba5ac656becf045260d725f771af997a2c5a0050de48b494d78097cdc0453f39f55d9a0a7c079f818e37aa2e3d7e836cf5362bb7632b2cbe5e4f0e8aef926bdf77293c75e7753dbcb55aa3d6beeeff89a96bc620b2e208caa720aae1dcf048f5dc891e8280fb8f502a3a99ca9dfe0c45ee6a54f7995a5bdbf19174ef427dba5794e55912ccb2abf5311fa8c9e9516ab69e59da21484749a6da8f06ad7195816aeec9abab6ef13bad51b2958f897c0531f205c1a212961fd3512134454dc87ed21547adeab951e86fcfe95c7de28805923b10fb8aa2f01ff40437aac1d22a58bc9d11bc15f8e5b62154161b0c310c2d555171c675f360324a4553dac627b34841f1fe34a483636413e3eec2b91bff985b7513f4765791ffb577cdfe1af9c2fa14c2eb9abcfaa8464fa08c3b1b941d56130f44b9401039b161fa1694a0700f771dc400c2883e8079dc5e8cfae53d5570507f91223f1d182d823eab8d14e9851f5bf09fbf7e0d7f9c726ea6b4eb27540069b53c3512561fd9b5ffcdc060ec805c51914c8cf799eded4c793ca26395623d4e7349ac80ffd169dcea46ad05bd71fba1782eabeb0ec8ee3c751c0c8c82066f9e31ddc99ee26d6928e4537dc16186d31691d30eea9fc5e70e1e0224f28263f61f20ef6a9f951db828a8bf0ec8ccb9980716e180094832625a209fe4e9893b74d97f76bc5e89f14137373ba1fb5f3cb2cb4467e1b60c14ef9f6ed019b64f61763b6be0a051f658f2b2dfe45ec8f3d5cb069d290589c18b71a997337c5b9c8c3209f1b953be3f7e15a9e2c8f556c818c4355863e1cd5f43506aa272bede365ce1a3b1232fab2bb8ff88b70432abc294156318c173ec2dc00d5b1bcad21fd16a5adef4587a7d11534ab35a8fbd31dd3fc38bb3e018f75d35da560303a6905657b5e13fc127650b9618b51e58810f431314bfe76e1e4de6dc4dff61044e951fe76c66ada0ddb65b75ca1d464830c31bffdde3a0ca48f0b3ee38138d3f4b15cc07fa5e91d833e935eaab5f3790e498316d472d569f3566ef8bf029a564f80ff605db3fb31fe4be63dcf1b2515480d2efedf9f51b9a26db069033d3688cff31403fffb57e69ab1d30cc57b1a4975f4730f3527cedc3b40fb98d5eca3ca91ef590c68751f9df49e8898c55e133290c24f09d198d08409dba683f9f0fd096c32ed2e02524998bc742690c0538e1fb0287ff163e042181a304d7e70c5fa49b4ec379f60b80fc47f7a30081276dff514a62f1976852d875d0d37c01bd55a050b7cf73a8e69adae407d6d6a4ca8564d889073471da62442e6382cfb4f151c2ac60c4139d13e6d97b539c6886a36830a8d53952a015bbd12f096363e0478796b0e46195044cf1ecb39b19fcfe60f3f4d0fc734a4627c4a4e7f72aebae5c0c3c5892ac6c15044b6d409b3b20128a3540b14341acd07da8571e78e40b1d380a7fa547b27af792f42e7f416727c34919ff94cca5044a3ba277dc20bf46b1c830e89973bb196d8bbac0d4b2e7529af87abdc2be5e04eb7961a1870bb7dffa4619cf153fa1b6c9453e9843d4c7747e0cd4a83094e279c8427c38c4f39063af25da1ba64cf26f00257edd4d8ae7b59a62a28a4bfb8c51962cc6825204b08fae9dc9a8cb3273249fe8d16b4f5e6ba1685d36d2b14de2bf0e53dd4ba"},{"height":241,"txHex":"0700008020a387879230e1426901000002000010270000000000000500f0d8ffffffffffff01000084000001f0d322a764989c552b9f670b515a44653a2892d29e53678b3f067b8c818ab12b01000000ffffffff0200e1f50500000000000153296b4f455731d509a1985284f8930d58e9c35f0e9bf1c48b2fe101e4bf5b83c0ec5c0500000000000153296b4f455731d509a1985284f8930d58e9c35f0e9bf1c48b2fe101e4bf5b8300000000010000fdb71e0100fdb21e4d841e63bb932d8252c15a412ed309155541451c27831f7d749b41967699b9af3a16059a4f6fec7511e81b6677427519c3a2e4ec5bd0aae094452b2853c68a67eb3df05446c79516cd431c77a0c1c9127950c68181283666f423dd04fe2eb802e26f4c13b5246f89717d4b79614eba01add83ce5e3b45944c29385aedd9cd36b5a6c38f179716c6450117f99ca3a830d8c32eb6ba730a677b601605fd52832f8091441f9fcd33cc11a70dcb52c964930bbf254f3c49051b1adcd0cfe5591bde4697b17e066fbc8773b6c0458d1ac87ccf79af4dfdc606529f6f187d2a00a2fdd57dab39c3dd0ad462a2d7855d6fb0dea230c2cce041e5c34a241a4d416dcd665d2ea4efc3d14eea611ddee4348e5b9761844451bc458ab372e28286ab2c2eb7ba2300f2fee2ab069c6dc575e4c3c4ffbf3b103eef34b0f52a18d81533906e96416bb156fb280bd700854d892cb83b8e93bc163dc887d3d7690af78dd7940126ac27a11e123c0b91974ee01b44373dda3628a6aa8e2fb15e9313c0c16578a425ed1364be5ace335e0882d239bf8eae8e838b1fa1b6b6334c5da23717df2cbcf6940c1f046b1f5848c360119517afc430cccada921f8125d28bdefe4bd456b5f62b244ac7ef97c5c175cd1f9758015a452404192a904026e9430ff511fa7181e975e553fe0112a34fd411a7f9da3e818950694fbf2c807a557c90cf764584a88ed1463014f34490afd1d9ed1530146b1b377e5ddc8012d60a550c686f61fb1c564fa1a5de2a6bc3922c545a447718c26cf361f732dae53e4c32c856b4bab9ad141cc211b4e53edd6fe4825009b59f316c4b7cfe39ad4864377720e8bab625b14e77198e8469280bd07a902860b8915b7cf7ca909ee4f52cadd9fc47776c06f00c2dfd25fcb61ed3201e2bbf039d5b86e2c3372b88a1736180d8d676761b1d9d49411e735fcb6bed8063e00221c18913f5b2ea4d09dc00b33ff8507cd99faab913d05a603d2ee4434d3d5fc023cb53161f1853fae39fba6ac1506d63ec8e43cacfafb5d0f267176e954dcd95d7105f20faa10edadf5afea4a3dc55744bea54f1f24fb1227ef646173a02ca44facd602ad9521324ad8d329cc2f936691a99ac6d0c13fdbb09c3e18908c55db27f8d4e7b27406fc1d7d13e1f91ee7817a13c469da75814fce20d3268e2cfed96f47e69a215f877c8b3c1be9405f641cb45cb0b18d4cc09490ab4dd35394eee1c05e28ba0c3be97231a6898c1244aa7b0b6254e6fb4b3628f7fe433dc71c34e3a21171c7d0b7ad63d2a9a0e09bf707de6d0db8e3f06e6db9463bb3b8ef4a9c325f6a064bd36b51ad4ffdbbe051a9db59e2533ddabf28f49562de8008ebc3fb92b5f35f1d985969bcc45ff1a2de2297c413774f1b0c75f070c0b63ee146aaa1c5d8311909e2a511bf6107f7062972abcf032db5a6ce4e49760aba48a6c1e6863b788b4aa301e2615e66dc3bb1d408d73a87f42fc88c0acbf5d30bfb18e04ef9b2cd4316362e58046e730044029e44dd8e69b93338a5fe2ae8dad54bdb1bb8ed588a726d5808fa46c31acfb005c481bd9eac5521cbd286417fe5349e123099415d39e525a391c7d4e8b14fdc511db3375454c333af8701552c27263dfc5e48c565faa49f6e4ed9180791f4ff19cf0b2a8dc69588f842d02edc54562342f81b1e7ba6afed1c98b39fca5a57a7889ede2e80700782723ae185ed4a24587315a828e4eb07a05238ee7fa16031cb7a925caa54e0a5ee924da5fca9ee5060faeca66564b5288b9226054d08d825d46812fa9d4327f3499c9e1c2d25324d564d8efcd2121e67c380442ef6a5f132f99b2cc6dea02c78b101e9f1fdcc528b450495c9f9a82d0ea83ed0749df99c74e5ca0755792980d0f53f935784435475e70307d6d883353bd69c4cd4e9af82c9a9793abc64f02d16f53321cb6ae361e02bbb15a1d428388ad26afafeb78d631d5b4414c19057db597f0a7de228a155769397fac897f94043f24b6ed0edebc0686c79426aa426abb0b6554c7b259559c9511b78e53c1c1742d1a21bf787aa134c2ec7ae4be3ff0e667c6eb9b10890980cb6bcc4f054be8801d8e16a72cd315726da6a7fdaf3811461dee81f63f9beb5886bb2b3a1636956ae6e849057073b73b5a3d17278ce76e3c24a8e74d86c5cabd43a9116f40920866df8897dd99151b5785eceeceb4b4d900f5ba044d0a69af5b2512bed5dba5fd687568f89b123b3baca9cc138d7ea5336f80317d110bdd7f1949b154368b8bf33fe72ca4dfb45aaa034d18226283261e4eb015b29ad7787d78488d7292bb250b5f04feacc89d64bcafbb79fe7cbda444fb6b6adcda711970646f0faf0305c779a3a86c233b19c02649d622324037aa33b3b26c4d11788eb66e300eecb62fba9b5d631025f0b636506e632237b17b3cef78bb1fd5dfe3a43187be01e9b869b57a81add8151a93b578224520e94c6039262d68b28795804da66732eb52e7c4b316c7c169e8a2b4b1aafa6eaa939acf7a8a5c2f48bd4f883c006b5cdba8dcd1d7598ff874df20f2373adcb74fd7a8047e08b3ba8365a616528e77d6ed9d7f0a8381ff29a0a59e3d2aab2dc09d39cbd397bd701528ab95bfd1ce3219c38827df12ea7182b157319c57a82996602056dd04c4adb33f8375288a7464baa8dcc785f5d4e7cd315808fee874d61aa4dc1b493505473019ce6811f61707a114ba1dc498e84957cb571da9b02c4d9a677c5dd57a839d16e1d6903521d3c43194ffa8948d27cf3c956434fd8ff072360d58c1f9d8b494d430fc2a4fe54651385bc79691147171d5dc7c973e64117e2491a2955c40506d05f0380b592f5e038d164a6ca1f5263022ffed2da6eef6b2190dfa000a9df4c8f0c866a72c21279c108d6e1da8631afc35ad6ac62c4c7af9e0f5fc0a83419fe2a5612e0c1d20c0641e97f614388061e4308f38eb153f08674ccb248eb4cfdc3d08cfba126f61a5344c140b3d515c7d9306348345375efe9ce5abafde7f9b32bcd535cf063d40b1e596b3c22e85d943849ddbc75a9439cdb1b79d5bb5d8d797feb608decbaac1fd98281adcd71ea9203943af4a75565b4c6c49265554b9dcfc20b3cdb71dacc51a622efe41a02c10d34f61969bed909a5f1dd660c91bcf265e993edfa2b97634052c092f902faa7db5e61e87d73ea795407fa96762db724a2e71f7bea80350ea6c16131b8131e5d14a467df4512ce44d8bad867b924fdffc20433dd7d4e4a17087c999b549a6ffb039cb5f905c48e179cdb88cdc4efbda322faa3af4b128dd81770830654c59728332fb70353f73d6bce5049372c6b7e112abdc1d806fa8f2839e68353ed60d15f87358385319284eb7a973d0b9f935bdb01ec6ee1d72a1d6de13b23ba96d8d9b07f22655bb052f8f3d35ea884aab735100d284e5eda2207ef7203e17d19db815e44cf98c3f2e6306670d4a3c08546f94bf52b5f08b7f52a6e3bbf00afd5f479b0c36713a1b9c397bbad1adfae1eb9e910250ce9a8b937deab5a26b39806be609a8adb58dc0e3845e5764d5993ed164b94691e7d2802ca20beb15cf0a36de90a7bd8f3489d3d39fe183f96185b2cb2425d28f9625a64665239c42feef6e99c0256d3f469accee8cdb28d6ebf8f921ea727d21c36e7258ad89fb05dfc84f8c505b6b5d995da188302ab99789c2a925aa43ceaa3a5e831b6286e492a700acfd224085f81801ae3a1a9012af0301dac9577516f2dbf52e5bd1f18f130753ba740d108b23797b4bdfec887df7c8e61345bbe2c557154a7b4a72b56a5ca7fb91c464f5063527a9cc3f12291d46b948c1e71e41a3723e382546c278e98aa21fe4f169a1e87c9cf93c70ddb16e27f62d6600d850d92e1c7c4159fa9772f6a5c7f3579e089f4bad392c65ae89e28d9047b1b05709aa962271d43e80984c5ade17e4c422f2ad6cc48cbd3376b06bac6a6c6a456d920f71a9e8f17c9e660760167eb07560fa224b291ad5793639a879d1fb34804c604846c57cd19c90df6b3ba45ad1baa7fac88e5013b9a0e83e4a08788a93b20789f2f3b803a80069e36d850c7b384aaf93130d85b3043287abe1dfb712542080a5568cf4168b199d6272135144662906969d2aa9e23a8429e0bdae1dfd1590dbb03e26357193f9a75e400cfa3642cba5bf8daf0b9b66c5e1fb5fb074720ba6d3ffd9fac7c1e299babc0a8656b28d3a210afdd656189625e93d982baa1ca56fc163000d8012ed56d9326106e6e9567cfe71180bcf4b951001592bd5ef34c985e374e101ddc9e202ce082b0c03c5a65eb1a1e3eb591aad7eab29f5a14560e4736591ebcf5736be411a3250d4f5304b0af77248e7d98a9a79591c34c60ca0ba91d5115e6d6464d4871835c9dc17916a994d8118cc1216721445b34096b89dff735908b9e18388e34585db776ff38d9652817e9f5bf3299365517863169452bf2feaf641778f6758056a91d91ebffbb0ae96259cc34f48edb4ddd2c96fa534f447447e9df32747c57e2aa2c3d9598de6b3df4c6a05383c6989664b3cc787fd2567bcb068ad903dcd74bcf99ee4e3681a3d42f368eed00ed72a07ef84384521f9dfda9fc9dabfbba6122fc95bf21a67c184136d3f375a0ad1866f24d8691c7c8052526720815427f20d9aa4e8f284958f2df66099e2f08815d8113f0721823f7b6f1944ed5424d20f901efcee3798a1681397d447133280d858e174f57c0fdf564036510fa6a1571c7cfb1dd26a73b05dab04ab1de8dcc68dcecb9ab6357212973a2677f8efb3640919fb0b4f0a9ac39c53692b974dfcfb1e489457e2cc8e32f8ac41a30b92dd4d8ffe5c4ceade2f014c2e90f1bc38d003f6c8f6f756b3582e954000ad4bb535775e80e88b6e9818e2150869d222238b4c84193b630da882ea360478c0945ef119bb664e54f400fd7cac4f3ca7bc74ba62af0ecb170b438412c5125ff210964a9ebdfb43367256c7c123d43b5bf88168872b69525653f1eaed8628c917c40992e1d43258850226ae1d8c6bc3931605636f2ab8cbb8590cbf8f0971868d4a609669ff7c5208379d7202a1dc2aaec98d3e97bfb84cadd0a3246d612a614ae6fd6ed7c20ee683d000f976c41343eb150e28ef237a8cd4fc47e0520ce922584e6eae51cdc6d694c6d25b45723e32ad19abf85820d8ff788fb3f8b640384e4425d295907c3675ba90de777b651cc1127a87222ee26b63066590b024bec0b8e5f1f8e6387f11aeda2e57de82339ea082d272554b8209a35ddab90a5a468459e5c1b3ae7873c353c77cd49053065d9fc2ebc3e6b8b4333325648db8ca66fc8b7afe906beaebd57cb35920cb646e43f3bb8b730eb7b1e68c2bd3bf334b61f613c939f82e93884582723e60469621714740d1c4bec57c0844e5faaf207008862e9f04b4a3eda00c15cf3b7344ce4149902b13a274d5adcab9551c1751525c1283d3899dc6d9699061160cfce582088ef09f9668f387ff6df76013f3d54a56fc81a5572ae4525f61271ff4f0bc02b9e1a33acb84209d4adc941acfc17fff27ecd35908fe9ab3a3d7870dd39cfdcb9a8274448455002a848f5e18dd6086703d6bc044947629a33f5973b8bb6f9d3810a19f688344518f3515c000013e2e002f9fa7d15b685b912947a967b664018dff9b2c2bed2f332d4c5662f938809b1ffa7dac896bdbbf8c6f81ba9dfc10086bc67d00adc6364a0962edd3f62d4e25c530ef7478af6f8bc72d99549531cea536ef95aa737b5699cda9b4f1a3c175e2b2fb8b8b7fa2769f2bfa6763e942a856deb1aa93760a937418ce27b6ad010d5173f91bfb2f625b68696934505545b62e658e8e3544a37b68a624564a787cad51942a28057adfd0070d6bc676c64a039c9858babe2fc807e4acbc3e8131e97385c15d4db1ac9b0b66ff4b327979c30d4919f0db13175c1e28400f7f51534024812286fc95649cc4e76665e1e557030d755eea3927defe084db17125eca2b9e559a1a4ef515cd0e170448891dcf94bcf1df77bd5eb56178640d4ad7dedbb146d0dda1893ad7fe560db42cf7e1c3ae3e1ce124f854a1182e51181e89cd224b8e248c8f53e191d210ae2845cf78acde06906722ec7b5774e66a34c89a4239bde85366cf5fc155c6cf6dfdd08b9acaffe5a6cd8b747d39c29bc1ad9c06ad7b4207ad68628a98e5a434bc435668a7af9f6fd6bee5c3938aa70034198f9bd82e47ef16c89f8352fa55b1ebb19dfd446f1878d496bdad1619dbe1f917fc48a27b724c702894889608a3979a78b62b67dd1a4871223985b2d76c6f41fdde7a150ec842fe66f03685a9cb190cc7ddae2d5c8b691073550213af0966679c769da1abfdcfc045efacc1a4a060df28c8fda5aa62c500f03a3686dfd1ab9eb9d916b99933a4867ddb21ddb875c57172a3bb79ecacc724123478eec9117745a24748c04dad280dc4d8efbc83c3e8990d6b12d00dd9975957ab8338afcbb063df97a34f18e1bdd06e3fcf50aa701798b49627a09c8974d4c96a27837974d62914f2da42402241bffccf3638aa5758be98363603d9ca8ea2f8e7d927b89c1665e6479494be625a57c720a7df2865793d6add701135b65b35e537318f5d882487541c5f84809491da422b60686f01ffe1712aed3604cc5d1806613c2a441da4865f48150b8e4b66c19ae6ad6af0f46b9d2c1104f9abddd37eeec90aeb4cdf705ea44b6e84979180bd815dd447ae4d41793544e5f5e3d447f385eb5935e1c02189efceb7b2780ce73a9f6a35022d434f82457fc89f874ada25483ee7688b13fe5c57a9d10b15120df900ef0ecc5b4052e1060c4f20079c25d50616dd8e2f265d6000d8a5d263ba4c84751bfe11c83e3758fee435b7eb13838b9d21ca47a93e13055bfbaa6bdb7a6199f0d77955ffc633a252322f5c6aa3ad3b9c61171d63282ecef214c6fdf79121159661da96a9e5a97b2c611c841a569517f07f35ad65c396845c24f0326c564e0f5e6aa51c00d87ad47bd559fa4d97657f30917d22c7ab6317ac285e4b96d071cbe4495524d62ec74f86270b1f1fbd8721e46478fdca8be8534c266723db51fdbbfb20e60a14f27afe1b4ed6bb81c5e5cd67419b7887f6f78211c7b6d4cfd46796d37c15f11663b63ae3f177ad66c74dd67f66db599cf9e9419114a40fd71eeb7a6a42b2d37f371c84155ecfacf7c72b1c72b13bd5650d141f8820e90f6ffad1bcc6764d03061b1248bd666d62b42e8524ced36e38cb820ae66a67115a33908a3412268b2be2012fbccfd56247f1986083062f1c9b4bf684954d2a913bdfe3fe52c585f14df08284d036dccd093bd934c84c9b32a943bfe140c596b39d28758bfa4d6c764a00000ad55660a2616f99529e3fb564787bc345cf46e9ac55ab1c2256b3a99ba401bc2624f3f53124c3ccfad1871ded77198ee39ac41727e8b3944b7c006924331267b66973d03d2ea637b708008051ed4313646025fc5f4e38b706d69e2624e8dc7ce90c83998fbea806134ff03bab6652036943221f7f2ea3f55438ebd99860b7f87edf9c0a2d73de9e3eaa40c5f56256ef11d7bcbe2641a7795b17f7e6cfe6293f740814d43b167f54b3720af3fa6b3c572c1094c2a0219bcf08dbdc6c0d4d8bc7e5154fe56d0a1d16d8f5e7338a821678d126306cf85107852eb42f2247c1fd84a8f90a77b2151327de4013b16eda754f1a75767dcb908970861d61d4fb746d5b35ab13dfe248318523423b2c796dfc57e163fd41e5fca27fa4204731654754a8714f971eb3428c4d3ae515e7669c18a6999a5fc8e83bcda0e06a6b7e070b1f71f221fbef94e35027508e8de296da16872a30ac9d7b56169a2ee8d2a4903a237b7b999c55140d299cf82ea8830a053c83f2074702aaf194e6b8975ae215ed9617ab998f20ae88b417861c29e53994762695fe8148505a7f64e6161868bde93313b0bfcbc67fe5bc68ea19d171f3c96e6d0146e92c2ce117288befcd46309e2c444e25bd38dc043ffdc54904c05d52d819690ab86dfb46597215c89249753584feaf72c92e3c011fe20d7b9b3ee4c34a6c585152bd875db7f62b59c8b33339ae922b60aabcecb470e81074dee1e72c854ca2a429366a7b0ed1769f8930f6756ebe252723e7b1d7970c8fe355aeb3193b2a69133ab73e2c549071cd09e0b1fedbb2719e5138ee308b615b5efcbba4f102c6fd8a70febc09d10e788ff3776935c4b9cde9394f1bdcc09ea8d620ea11069727b59769e67e6bb4b9a275fa8bd92f54b063d69ddcd60dba06d2341ad01a0f5cc944998bafebfa86c8bf3e63a9d315ba2debe6c560d72bf3f37f453adcf3687e0f22711b99c0c1a13bb32adfc1f7812c5c17e9af481df6c983a84b333a0589b6a6035990720cc8e8a347297f9288dec5e12c7f36fa514bf9a0ccdd2a70cfc37527a2975d9f2cb4893f31c512d6be4f5857b11a22aabe77abda4de3587fdf69750b2aefdc41c3125bba0b76baee597ab9b3c1d0629a6f18f1021f2889c862334de39d791ce4bd334854efeccd8a5bc543c9c32990b0f6ac03a9439ad95a648f0e4682dc260980f4b7c7e6003ca297db236ff45c705e794f7edc4b65df6223f3f37283885d3fb9fd102ae1fefafcca933b225687306d0ba303469283cf2017cf68e0c34f84080b3876f2ae5feae3543051779c7b03178af711e940e972f861ffd6d420341c985a58635968da78736540747f15d2f52adf54465d43b5cfaee77468ee76ac274b094884864d21db532d554bfd22f6e1f40334c160d51b6fc83ac25d38d167d32692b12a45098a7782ea5d7003b0d1287e14be81c64085e38258d08b2585f2690c875a77d1f813dce49e8ade2a5d4597ea4fe05e76d01ffa5e4d887eb851111acb5063da522aed3ffa893245f7eef77895ef1cedd6cfb38ad8efdb529bc0f67cdbc49984833cd1737051848fbf226ec38929202902c01cea42d880b7c898133a52cee4d4b2ff3e8240f49e4d328e8cff451b503570cb6a2f8d2400a8dd7aa0fa78248f9193d8500497957cd150e86953b68d88fe87f520e51d5cb6f32a95d6ee4218ef850ea74b340b36cf19e2a58d269c1cf500000419419c3a4bcf6d70d63801ef6a253e3e91088c17f9c76408c20d884c220065b842a4597d05b4378b36219fb047e5ca6de6612c53c1fb0ccf8f647126bb644385974217edf2b6fb9ff04bd423ef1aa874b2a7c6d423315e1c8142bff7b4c4de96d2f8acf1e953e576138026d1d6da41c440815dc65133daa6fd1ffdc8b5b4396ad65f3341766349bb57175e80ea50d2b3f308261cd2d5c12981d6a7c0f362349d60095402dfb2a27ff7d965bd9ae52f9bec70bbf1e670961cd0f8cd50628c7869f75e74781f78cc28684827b8dc62ee378c75653ba5490818cc4b3c9263bf6cccdb49bd78a1f4d327ab62cee09a9fd3dd2858e284e16901190aad12d8a5981d6aae84735ecf8145b1497cdeedcc4c25a35c02974c7b2b9a154fbc6f465497045078d14a8923c6a61be72b0bfba5a151d3777c2fd699234347a4f59c4a8700afb8c826eb690e4b8d4c03761c537971924b940e8db5ae07525b76564516190838450ca3e372c2fbd76ae5e4ea87180fc1d004e543c70213f2d4641454d34909dca8cf9abcfdbb520a244f3a3962a9c5bd0b989777b5c4684c22ff945f54384f0da971126f2343ee464ece47f0d425887fdc7c94a0999338ca601a0dd741760db7cfdf1de64f0d49347272947ffcd273ff29bb8c56bd0bc7d62ff84ae960d3de2194e534bda2216ddd1fd3697605de357c5172935eaad7fbc663de90894b995daba06e324df23ac20d1c2b1ec9b253e6f0d525f0968067a33d0a2e23fc23b9e3138069ddd55c8ff1222b0e469ad1ef7b383d3d9543ab30d01a6d686271ca70da4d1a87b50942d64cf2851300f2aabf746fc7132dd2a4cc9a3bc6f90f8fce17803d2a132e5acc8fa33611f528eca31416d268ca0c1f44e622246a0cf15a4f1516c15e289594640cf9d08a29d1233569aa99e5e1fc9910fa509d33bef33c0002a5a0c4808ae4c9516ae05713c0345cc46e5c0d025dbd197470338582db8d32d191a83a2eedc49ddceae42d281bf3f0e5515abbaf6e4f368abe2470006a25884f50b1350e3b2d6b3ea45414bcbbae6f45603689734c7887bfe3f9236464cdfaf83a2a44eff7876503fd27ef050f9ce31271ede3365cf660a2b3059b45c903f79bab6d87a2de023d87df878d1f075a23d798f6013f5863eb09e41a0363b2b75b49daec7e85580535bf75257a17515bc1f5b2da7fdcb2047070389302daf584822783dfc1d5080cbf8f71dd199da9b90936aed7803aa2bac748668254517c1a910056bca98f20d68a0fc2622b683d79ce725542334200fa089193cca2bb139845bee24a18c1be015c21e4abd85f56d4745aa08a51ddf310bba36f9a68d17b55a40321fff41ab72a1dc03faaf7a2fe9212dbe02a68cd3857a4ba68a4f547549fe1791e212d11bf9608bdf6dea082b5de51b1cac3e64980ce7bda3e49639b48ea5bfa628f65a18e3008fd226788cf4c94907de8368eee3f8cd9bfa4d3f52767d83169804cf59ab8c3423fcf60c17dbfe105c75382986c400f411493226c45d0f7561cd6ea6a5f231bc08cddebb8ee4f0cb320d9c9e8f774dbbe2f563e2d4784e2bf44923a8648aaa3b47128f394eeec7f7ca97d072fae54343fafb6dcd1a7840c4787333db964f54f609565e4a46560eb8fb642c0b5a7c71895727d38f7025a8ac7abe45a128302d032909a8d400f92e6b7e839f3a3d37a2bdac2ad5b7bf6e69aac7c4618f3281de4a90795a2a9746875ad114b9984b43d81ea76494288f82ac6c15044b6d409b3b20128a3540b14341acd07da8571e78e40b1d380a7fa547b27af792f42e7f416727c34919ff94cca5044a3ba277dc20bf46b1c830e89973bb196d8bbac0d4b2e7529af87abdc2be5e04eb7961a1870bb7dffa4619cf153fa1b6c9453e9843d4c7747e0cd4a83094e279c8427c38c4f39063af25da1ba64cf26f00257edd4d8ae7b59a62a28a4bfb8c51962cc6825204b08fae9dc9a8cb3273249fe8d16b4f5e6ba1685d36d2b14de2bf0e53dd4ba"}]"##;

    fn empty_block(
        height: u64,
        prev_hash: Vec<u8>,
    ) -> zcash_client_backend::proto::compact_formats::CompactBlock {
        use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock};
        let mut hash = vec![0; 32];
        hash[..8].copy_from_slice(&height.to_le_bytes());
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

    /// Empty blocks from the wallet's next height through `to`.
    fn extend_chain(w: &mut WebWallet, to: u32) {
        let mut prev = match w.block_hashes.values().next_back() {
            Some(h) => crate::web::from_hex(h).unwrap(),
            None => vec![0; 32],
        };
        let blocks: Vec<_> = (w.next_height()..=to)
            .map(|h| {
                let block = empty_block(h.into(), prev.clone());
                prev = block.hash.clone();
                block
            })
            .collect();
        w.apply_compact_blocks_blob(&crate::web::framed::encode_delimited(blocks))
            .unwrap();
    }

    fn shielded_ironwood_available(balance: &crate::Balance) -> u64 {
        balance.ironwood_available
    }

    fn wallet() -> WebWallet {
        // Pin per-thread: a process-global write here would corrupt unrelated
        // parallel native scans that re-verify their activation schedule.
        crate::set_regtest_nu6_3_height_for_thread(150);
        #[cfg(test)]
        crate::set_regtest_nu7_nu8_heights_for_thread(170, 200);
        #[cfg(not(test))]
        {
            crate::set_regtest_nu7_height(170);
            crate::set_regtest_nu8_height(200);
        }
        let acct = account_from_mnemonic(REGTEST_FAUCET_MNEMONIC, Network::Regtest, 0).unwrap();
        WebWallet::from_account(acct, 1).unwrap()
    }

    fn history() -> Vec<(u32, Transaction)> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Row {
            height: u32,
            tx_hex: String,
        }
        let rows: Vec<Row> = serde_json::from_str(HISTORY_JSON).unwrap();
        rows.into_iter()
            .map(|row| {
                let raw = unhex(&row.tx_hex).unwrap();
                (
                    row.height,
                    read_history_transaction(&raw, BranchId::Nu8).unwrap(),
                )
            })
            .collect()
    }

    /// The PQ part of a compact transaction, as an indexer fills it in.
    fn compact(tx: &Transaction) -> PqTx {
        let parts = tx.pq_parts().unwrap();
        let legacy = tx.transparent_bundle().map_or(0, |b| b.vout.len()) as u32;
        PqTx {
            index: 1,
            txid: tx.txid().as_ref().to_vec(),
            pq_vin: parts
                .inputs()
                .iter()
                .map(|i| PqIn {
                    prevout_txid: i.prevout().hash().to_vec(),
                    prevout_index: i.prevout().n(),
                })
                .collect(),
            pq_vout: parts
                .outputs()
                .iter()
                .zip(legacy..)
                .map(|(o, index)| PqOut {
                    value: o.value().into_u64(),
                    format: o.format().into(),
                    scheme: o.scheme().into(),
                    commitment: o.commitment().to_vec(),
                    index,
                })
                .collect(),
        }
    }

    /// PQ blocks matching the empty chain of `extend_chain`, with the live history.
    fn pq_blocks(range: std::ops::RangeInclusive<u32>) -> Vec<PqBlock> {
        let history = history();
        range
            .map(|height| {
                let block = empty_block(height.into(), vec![]);
                PqBlock {
                    height: block.height,
                    hash: block.hash,
                    prev_hash: empty_block(u64::from(height) - 1, vec![]).hash,
                    vtx: history
                        .iter()
                        .filter(|(h, _)| *h == height)
                        .map(|(_, tx)| compact(tx))
                        .collect(),
                }
            })
            .collect()
    }

    fn receiver(w: &WebWallet) -> serde_json::Value {
        serde_json::from_str(&w.pq_receiver_encoded(REGTEST_FAUCET_MNEMONIC, 242).unwrap()).unwrap()
    }

    fn commitment(w: &WebWallet) -> String {
        receiver(w)["commitmentHex"].as_str().unwrap().to_owned()
    }

    /// A wallet scanned to 241 that has read every PQ block, so 242 is the target.
    fn scanned_wallet() -> WebWallet {
        let mut w = wallet();
        extend_chain(&mut w, 241);
        let commitment = commitment(&w);
        assert_eq!(w.pq_watch(&commitment).unwrap(), 200);
        assert_eq!(
            w.apply_pq_blocks(&encode(&pq_blocks(200..=241))).unwrap(),
            242
        );
        w
    }

    fn assert_incomplete(w: &WebWallet) {
        let to = receiver(w)["unifiedAddress"].as_str().unwrap().to_owned();
        for result in [
            w.pq_coins(&commitment(w)),
            w.pq_quote(REGTEST_FAUCET_MNEMONIC, &to, 1, 242),
            w.pq_sign(REGTEST_FAUCET_MNEMONIC, &to, 1, 242),
        ] {
            assert!(result.unwrap_err().to_string().contains("pq_incomplete"));
        }
    }

    #[test]
    fn pq_scan_matches_live_chain_coins() {
        let w = scanned_wallet();
        let commitment = commitment(&w);
        assert!(receiver(&w)["unifiedAddress"]
            .as_str()
            .unwrap()
            .starts_with('t'));
        let scan: serde_json::Value =
            serde_json::from_str(&w.pq_coins(&commitment).unwrap()).unwrap();
        let coins = scan["coins"].as_array().unwrap();
        assert_eq!(coins.len(), 4, "{scan}");
        let unspent: Vec<_> = coins.iter().filter(|c| c["spent"] == false).collect();
        // Both live coins are the outputs of the h241 self-funding: the 1 ZEC
        // payment output plus its spent-key change output.
        assert_eq!(unspent.len(), 2);
        for coin in &unspent {
            assert_eq!(coin["height"], 241);
            assert_eq!(
                coin["txid"],
                "7e42b9997f83a5807505098db75c3cbf3bee2a909e6c45c50e6d0615dd61080e"
            );
        }
        assert_eq!(scan["spendableZat"], 189_976_000);
        assert_eq!(scan["height"], 241);
    }

    #[test]
    fn pq_coins_are_never_reported_from_a_partial_read() {
        let mut w = wallet();
        extend_chain(&mut w, 241);
        assert_incomplete(&w);
        let own = commitment(&w);
        w.pq_watch(&own).unwrap();
        assert_incomplete(&w);
        w.apply_pq_blocks(&encode(&pq_blocks(200..=230))).unwrap();
        assert_incomplete(&w);
        // One new block makes a finished read incomplete again.
        w.apply_pq_blocks(&encode(&pq_blocks(231..=241))).unwrap();
        assert!(w.pq_coins(&own).is_ok());
        extend_chain(&mut w, 242);
        assert_incomplete(&w);
        // Another commitment has its own history, back to NU8.
        assert_eq!(w.pq_watch(&"11".repeat(32)).unwrap(), 200);
        assert!(w.pq_coins(&own).is_err());
    }

    /// Snapshots from before this field, or saved again by an older build that dropped it,
    /// load normally and read the PQ blocks again. Shielded state is untouched.
    #[test]
    fn a_snapshot_without_pq_data_rescans_once() {
        let w = scanned_wallet();
        let own = commitment(&w);
        let kept = WebWallet::from_snapshot(&w.to_snapshot().unwrap()).unwrap();
        assert_eq!(kept.pq_coins(&own).unwrap(), w.pq_coins(&own).unwrap());

        let mut json: serde_json::Value =
            serde_json::from_slice(&w.to_snapshot().unwrap()).unwrap();
        assert_eq!(
            json["version"], 4,
            "older builds still accept this snapshot"
        );
        assert!(json.as_object_mut().unwrap().remove("pqLedger").is_some());
        let stripped = serde_json::to_vec(&json).unwrap();
        let mut old = WebWallet::from_snapshot(&stripped).unwrap();
        assert_eq!(old.scanned_height(), 241);
        assert!(!String::from_utf8(old.to_snapshot().unwrap())
            .unwrap()
            .contains("pqLedger"));
        assert_incomplete(&old);
        assert_eq!(old.pq_watch(&own).unwrap(), 200, "one scan from NU8");
        old.apply_pq_blocks(&encode(&pq_blocks(200..=241))).unwrap();
        assert_eq!(old.pq_coins(&own).unwrap(), w.pq_coins(&own).unwrap());
        assert_eq!(old.pq_watch(&own).unwrap(), 242, "and only one");

        // Damaged coverage is dropped, never trusted, and never blocks the wallet.
        let mut json: serde_json::Value =
            serde_json::from_slice(&w.to_snapshot().unwrap()).unwrap();
        json["pqLedger"]["coverage"]["hash"] = "ab".repeat(32).into();
        let mut damaged = WebWallet::from_snapshot(&serde_json::to_vec(&json).unwrap()).unwrap();
        assert_incomplete(&damaged);
        assert_eq!(damaged.pq_watch(&own).unwrap(), 200);
    }

    #[test]
    fn pq_coins_follow_a_wallet_rewind_and_reset() {
        let mut w = scanned_wallet();
        let own = commitment(&w);
        w.rewind_to_height(230).unwrap();
        let scan: serde_json::Value = serde_json::from_str(&w.pq_coins(&own).unwrap()).unwrap();
        assert_eq!(scan["coins"].as_array().unwrap().len(), 2);
        // The h241 payment spent the h224 change, so dropping it frees that coin.
        assert_eq!(scan["spendableZat"], 189_986_000);
        w.rewind_to_height(222).unwrap();
        let scan: serde_json::Value = serde_json::from_str(&w.pq_coins(&own).unwrap()).unwrap();
        assert_eq!(scan["spendableZat"], 50_000_000, "the h224 spend is undone");
        w.reset_scan();
        assert!(w.pq_coins(&own).is_err());
        assert_eq!(w.pq_watch(&own).unwrap(), 200);
    }

    /// The payment is signed from compact blocks alone. Its inputs must then verify, with
    /// the consensus code, against the outputs of the real funding transaction.
    #[test]
    fn pq_sign_needs_no_funding_transaction() {
        let spent_outputs = |tx: &Transaction| -> Vec<PqTxOut> {
            let history = history();
            tx.pq_parts()
                .unwrap()
                .inputs()
                .iter()
                .map(|input| {
                    let point = input.prevout();
                    let (_, funding) = history
                        .iter()
                        .find(|(_, t)| t.txid().as_ref() == point.hash())
                        .unwrap();
                    let legacy = funding.transparent_bundle().map_or(0, |b| b.vout.len());
                    funding.pq_parts().unwrap().outputs()[point.n() as usize - legacy]
                })
                .collect()
        };
        let sign = |w: &WebWallet| {
            let to = receiver(w)["unifiedAddress"].as_str().unwrap().to_owned();
            let signed = w
                .pq_sign(REGTEST_FAUCET_MNEMONIC, &to, 150_000_000, 242)
                .unwrap();
            read_history_transaction(&signed_bytes(&signed), BranchId::Nu8).unwrap()
        };
        let tx = sign(&scanned_wallet());
        let coins = spent_outputs(&tx);
        assert_eq!(coins.len(), 2);
        let prepared = tx.prepare_pq_inputs(&[], &coins).unwrap();
        for index in 0..coins.len() {
            prepared.verify(index).unwrap();
        }

        // The signature commits to the coin value from the compact block: with a wrong
        // one, the network refuses the payment instead of taking a different fee.
        let mut w = wallet();
        extend_chain(&mut w, 241);
        w.pq_watch(&commitment(&w)).unwrap();
        let mut blocks = pq_blocks(200..=241);
        blocks.last_mut().unwrap().vtx[0].pq_vout[0].value += 1_000;
        w.apply_pq_blocks(&encode(&blocks)).unwrap();
        let tx = sign(&w);
        assert!(tx.prepare_pq_inputs(&[], &spent_outputs(&tx)).is_err());
        // With the claimed value itself, each signature is valid: value is the only fault.
        let mut claimed = spent_outputs(&tx);
        for coin in &mut claimed {
            if coin.value().into_u64() == 100_000_000 {
                *coin = PqTxOut::new(
                    Zatoshis::const_from_u64(100_001_000),
                    ParameterSet::Bonsai,
                    *coin.commitment(),
                );
            }
        }
        let prepared = tx.prepare_pq_inputs(&[], &claimed).unwrap();
        prepared.verify(0).unwrap();
    }

    #[test]
    fn pq_quote_and_sign_round_trip_live_fixture() {
        let w = scanned_wallet();
        let receiver = receiver(&w);
        // Pay 0.5 ZEC back to our own PQ-only address: receiver-type check and
        // change math both exercise the real proposal path.
        let to = receiver["unifiedAddress"].as_str().unwrap().to_string();
        let quote: serde_json::Value = serde_json::from_str(
            &w.pq_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 242)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(quote["recipientZat"].as_u64().unwrap(), 50_000_000);
        assert!(quote["pcztHex"].as_str().unwrap().len() > 200);
        let signed: serde_json::Value = serde_json::from_str(
            &w.pq_sign(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 242)
                .unwrap(),
        )
        .unwrap();
        let tx_hex = signed["txHex"].as_str().unwrap();
        assert_eq!(tx_hex.len() % 2, 0);
        assert!(signed["txid"].as_str().unwrap().len() == 64);
        // The signed transaction parses back as a NU8 v7 transaction with one
        // authorized PQ input.
        let bytes = (0..tx_hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&tx_hex[i..i + 2], 16).unwrap())
            .collect::<Vec<_>>();
        let tx = read_history_transaction(&bytes, BranchId::Nu8).unwrap();
        let parts = tx.pq_parts().expect("v7 pq parts");
        assert!(
            !parts.inputs().is_empty(),
            "at least one authorized PQ input"
        );
        assert!(parts.outputs().len() >= 2, "payment + change");
    }

    #[test]
    fn pq_sign_pays_a_shielded_recipient_with_a_verified_proof() {
        let w = scanned_wallet();
        // Shield: pay the wallet's own unified address, whose Orchard receiver
        // the resolution must map to an Ironwood output.
        let to = w.unified_address().to_string();
        assert!(
            zcash_keys::address::Address::decode(&w.network(), &to)
                .and_then(|a| match a {
                    zcash_keys::address::Address::Unified(ua) => ua.orchard().copied(),
                    _ => None,
                })
                .is_some(),
            "test wallet unified address carries an Orchard receiver"
        );
        let quote: serde_json::Value = serde_json::from_str(
            &w.pq_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 242)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(quote["recipientZat"].as_u64().unwrap(), 50_000_000);
        assert!(
            quote["inputCount"].as_u64().unwrap() >= 1,
            "quote reports the spent coin count"
        );
        let signed: serde_json::Value = serde_json::from_str(
            &w.pq_sign(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 242)
                .unwrap(),
        )
        .unwrap();
        let tx_hex = signed["txHex"].as_str().unwrap();
        let bytes = (0..tx_hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&tx_hex[i..i + 2], 16).unwrap())
            .collect::<Vec<_>>();
        let tx = read_history_transaction(&bytes, BranchId::Nu8).unwrap();
        // The payment's Ironwood output carries a proven, extractable action;
        // extraction in pq_sign already verified the binding signature, so a
        // missing proof could never reach this point — still, prove the proof
        // verifies against the NU8 circuit's verifying key.
        // Send-max shielding (amount 0) has no transparent change output at
        // all: the recipient receives everything minus the exact fee.
        let max_quote: serde_json::Value =
            serde_json::from_str(&w.pq_quote(REGTEST_FAUCET_MNEMONIC, &to, 0, 242).unwrap())
                .unwrap();
        assert!(max_quote["sendMax"].as_bool().unwrap());
        assert_eq!(max_quote["changeZat"].as_u64().unwrap(), 0);
        assert!(max_quote["recipientZat"].as_u64().unwrap() > 0);

        let bundle = tx.ironwood_bundle().expect("shielded payment bundle");
        assert!(
            !bundle.actions().is_empty(),
            "Ironwood actions carry the shielded recipient output"
        );
        let vk = orchard::circuit::VerifyingKey::build(bundle.bundle_version().circuit_version());
        bundle
            .verify_proof(&vk)
            .expect("the extracted Ironwood proof verifies");
        // Transparent change of the spent coins is a PQ transparent output
        // back to the spent key; the payment never mixes transparent change
        // with a shielded recipient.
        let parts = tx.pq_parts().expect("v7 pq parts");
        assert!(!parts.inputs().is_empty());
    }

    /// A wallet whose shielded notes were scanned applies the PQ payment API
    /// in reverse: notes in, a PQ transparent output to the recipient, and
    /// Ironwood change back to the wallet. The quote, the signed bytes and
    /// the proven proof all go through the same code the wasm exports serve.
    #[cfg(feature = "transparent-inputs")]
    #[test]
    fn pq_shielded_payment_pays_a_pq_receiver_from_notes() {
        let mut w = wallet();
        // Activation pins come after `wallet()`: its own pin would otherwise
        // overwrite these, and NU7/NU8 are filtered out unless they follow
        // the NU6.3 height.
        crate::set_regtest_nu6_3_height_for_thread(2);
        crate::set_regtest_nu7_nu8_heights_for_thread(5, 10);
        extend_chain(&mut w, 12);
        w.apply_utxos_json(
            r#"{"utxos":[{"txid":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f","index":0,"script":"76a914d3c0870e8e13a9ec320f1280889127aa15a4c0a188ac","valueZat":625000000,"height":2,"address":"tmV1zYhR2xisn6VWdCNKHpeD4S7L1U1nPH6"}]}"#,
        )
        .unwrap();
        crate::web::scan_address_fixture_structure(&mut w);
        let shield = w.prove_shield(REGTEST_FAUCET_MNEMONIC, 1).unwrap();
        w.apply_mined_raw_tx(&shield, 1).unwrap();
        assert!(
            shielded_ironwood_available(&w.balance()) > 0,
            "the shielding mined into Ironwood notes"
        );

        let receiver: serde_json::Value =
            serde_json::from_str(&w.pq_receiver_encoded(REGTEST_FAUCET_MNEMONIC, 13).unwrap())
                .unwrap();
        let commitment = receiver["commitmentHex"].as_str().unwrap().to_string();
        let to = receiver["unifiedAddress"].as_str().unwrap().to_string();

        let quote: serde_json::Value = serde_json::from_str(
            &w.pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 13)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(quote["recipientZat"].as_u64().unwrap(), 50_000_000);
        assert!(quote["feeZat"].as_u64().unwrap() > 0);
        assert!(
            quote["changeZat"].as_u64().unwrap() > 0,
            "notes overpay; change returns"
        );
        assert!(quote["inputCount"].as_u64().unwrap() >= 1);

        // Send-max (zero amount) pays the whole note value minus the exact
        // fee and creates no change. Quoted before signing: the signed
        // payment reserves the note.
        let max_quote: serde_json::Value = serde_json::from_str(
            &w.pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 0, 13)
                .unwrap(),
        )
        .unwrap();
        assert!(max_quote["sendMax"].as_bool().unwrap());
        assert_eq!(max_quote["changeZat"].as_u64().unwrap(), 0);
        assert!(max_quote["recipientZat"].as_u64().unwrap() > 0);
        assert_eq!(
            max_quote["recipientZat"].as_u64().unwrap() + max_quote["feeZat"].as_u64().unwrap(),
            shielded_ironwood_available(&w.balance()),
            "send-max pays the whole spendable balance minus the fee"
        );

        let signed: serde_json::Value = serde_json::from_str(
            &w.pq_shielded_sign(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 13)
                .unwrap(),
        )
        .unwrap();
        let tx_hex = signed["txHex"].as_str().unwrap();
        let bytes = (0..tx_hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&tx_hex[i..i + 2], 16).unwrap())
            .collect::<Vec<_>>();
        let tx = read_history_transaction(&bytes, BranchId::Nu8).unwrap();
        let parts = tx.pq_parts().expect("v7 pq parts");
        assert!(
            parts.inputs().is_empty(),
            "no transparent coins were spent; only notes funded the payment"
        );
        // The recipient output pays the receiver's key commitment exactly.
        let want_commitment: [u8; 32] = crate::web::from_hex(&commitment)
            .unwrap()
            .try_into()
            .unwrap();
        let paid = parts
            .outputs()
            .iter()
            .filter(|o| o.commitment() == &want_commitment)
            .map(|o| o.value().into_u64())
            .collect::<Vec<_>>();
        assert!(
            paid.contains(&50_000_000),
            "the recipient output is exactly the payment: {paid:?}"
        );
        // The note spend carries a proven Ironwood bundle (payment inputs
        // plus change), and extraction already verified its signatures.
        let bundle = tx.ironwood_bundle().expect("note spends and change");
        assert!(bundle.actions().len() >= 2, "spend plus change action");
        let vk = orchard::circuit::VerifyingKey::build(bundle.bundle_version().circuit_version());
        bundle.verify_proof(&vk).expect("proof verifies");
    }

    /// Send-max from notes spends every note worth more than its marginal
    /// fee, not only the largest, and leaves smaller notes behind.
    #[test]
    fn pq_shielded_send_max_spends_every_note_above_the_fee() {
        let mut w = wallet();
        crate::set_regtest_nu6_3_height_for_thread(2);
        crate::set_regtest_nu7_nu8_heights_for_thread(5, 10);
        extend_chain(&mut w, 12);
        w.apply_utxos_json(
            r#"{"utxos":[{"txid":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f","index":0,"script":"76a914d3c0870e8e13a9ec320f1280889127aa15a4c0a188ac","valueZat":625000000,"height":2,"address":"tmV1zYhR2xisn6VWdCNKHpeD4S7L1U1nPH6"}]}"#,
        )
        .unwrap();
        crate::web::scan_address_fixture_structure(&mut w);
        let shield = w.prove_shield(REGTEST_FAUCET_MNEMONIC, 1).unwrap();
        w.apply_mined_raw_tx(&shield, 1).unwrap();

        // Ordinary sends to the wallet's own address split the shielded note:
        // a 1 ZEC note, a 500 zat note below the 1_000 zat marginal fee, and
        // the change.
        let own = w.unified_address().to_string();
        let split = w
            .prove_send(REGTEST_FAUCET_MNEMONIC, &own, "1", None)
            .unwrap();
        w.apply_mined_raw_tx(&split, 2).unwrap();
        let dust = w
            .prove_send(REGTEST_FAUCET_MNEMONIC, &own, "0.000005", None)
            .unwrap();
        w.apply_mined_raw_tx(&dust, 3).unwrap();
        let unspent = |w: &WebWallet| {
            w.spend_notes
                .iter()
                .filter(|n| n.pool == "ironwood" && !n.spent && n.spent_in.is_none())
                .map(|n| n.value_zat)
                .collect::<Vec<_>>()
        };
        let notes = unspent(&w);
        assert_eq!(notes.len(), 3, "three notes after the splits: {notes:?}");
        assert!(notes.contains(&500), "the small note: {notes:?}");

        let receiver: serde_json::Value =
            serde_json::from_str(&w.pq_receiver_encoded(REGTEST_FAUCET_MNEMONIC, 15).unwrap())
                .unwrap();
        let to = receiver["unifiedAddress"].as_str().unwrap().to_string();
        let max_quote: serde_json::Value = serde_json::from_str(
            &w.pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 0, 15)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            max_quote["inputCount"].as_u64().unwrap(),
            2,
            "send-max spends both notes above the fee"
        );
        assert_eq!(max_quote["changeZat"].as_u64().unwrap(), 0);
        assert_eq!(
            max_quote["recipientZat"].as_u64().unwrap() + max_quote["feeZat"].as_u64().unwrap(),
            shielded_ironwood_available(&w.balance()) - 500,
            "send-max pays every note but the small one, minus the fee"
        );
    }

    /// A wallet holding one shielded note, at regtest heights where NU8 is
    /// active, plus a PQ receiver to pay.
    fn one_note_wallet() -> (WebWallet, String) {
        let mut w = wallet();
        crate::set_regtest_nu6_3_height_for_thread(2);
        crate::set_regtest_nu7_nu8_heights_for_thread(5, 10);
        extend_chain(&mut w, 12);
        w.apply_utxos_json(
            r#"{"utxos":[{"txid":"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f","index":0,"script":"76a914d3c0870e8e13a9ec320f1280889127aa15a4c0a188ac","valueZat":625000000,"height":2,"address":"tmV1zYhR2xisn6VWdCNKHpeD4S7L1U1nPH6"}]}"#,
        )
        .unwrap();
        crate::web::scan_address_fixture_structure(&mut w);
        let shield = w.prove_shield(REGTEST_FAUCET_MNEMONIC, 1).unwrap();
        w.apply_mined_raw_tx(&shield, 1).unwrap();
        let receiver: serde_json::Value =
            serde_json::from_str(&w.pq_receiver_encoded(REGTEST_FAUCET_MNEMONIC, 13).unwrap())
                .unwrap();
        let to = receiver["unifiedAddress"].as_str().unwrap().to_string();
        (w, to)
    }

    fn signed_bytes(signed: &str) -> Vec<u8> {
        let signed: serde_json::Value = serde_json::from_str(signed).unwrap();
        let hex = signed["txHex"].as_str().unwrap();
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    /// A signed shielded-input PQ payment reserves its notes like any other
    /// send: the balance drops at once, its change shows as pending, and a
    /// second payment cannot pick the same notes before the first is mined.
    #[test]
    fn pq_shielded_sign_records_the_payment_as_pending() {
        let (mut w, to) = one_note_wallet();
        let quote: serde_json::Value = serde_json::from_str(
            &w.pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 13)
                .unwrap(),
        )
        .unwrap();
        let change = quote["changeZat"].as_u64().unwrap();
        assert!(change > 0);

        let raw = signed_bytes(
            &w.pq_shielded_sign(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 13)
                .unwrap(),
        );
        let balance = w.balance();
        assert_eq!(balance.ironwood_available, 0, "the only note is reserved");
        assert_eq!(balance.ironwood_pending, change, "the change is pending");
        let again = w
            .pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 13)
            .unwrap_err();
        assert!(
            again.to_string().contains("pq_insufficient_funds"),
            "the reserved note cannot fund a second payment: {again}"
        );

        // Once mined, the change is spendable and nothing stays pending.
        w.apply_mined_raw_tx(&raw, 2).unwrap();
        let balance = w.balance();
        assert_eq!(balance.ironwood_available, change);
        assert_eq!(balance.ironwood_pending, 0);
    }

    /// A v7 Ironwood -> PQ transparent payment is NOT pure-Ironwood: its
    /// recorded fee must be the builder/chain fee (excluding the PQ output),
    /// both immediately upon signing and after full-transaction enhancement.
    #[test]
    fn pq_shielded_send_records_exact_fee_and_not_pure_ironwood_fee() {
        let (mut w, to) = one_note_wallet();
        let amount = 50_000_000u64;
        let quote: serde_json::Value = serde_json::from_str(
            &w.pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, amount, 13)
                .unwrap(),
        )
        .unwrap();
        let expected_fee = quote["feeZat"].as_u64().unwrap();
        assert!(expected_fee > 0 && expected_fee < amount);

        let signed: serde_json::Value = serde_json::from_str(
            &w.pq_shielded_sign(REGTEST_FAUCET_MNEMONIC, &to, amount, 13)
                .unwrap(),
        )
        .unwrap();
        let raw = signed_bytes(&signed.to_string());
        let tx = read_history_transaction(&raw, BranchId::Nu8).unwrap();
        let wire_id = to_hex(tx.txid().as_ref());

        // Immediately after signing: fee_zat must be the real fee, never amount + fee.
        assert_eq!(WebWallet::pure_ironwood_fee(&tx), None);
        let agg = w.txs().get(&wire_id).expect("pending pq tx tracked");
        assert_eq!(agg.fee_zat, Some(expected_fee));
        assert_eq!(agg.ironwood_fee_from_full_transaction, None);

        // After mining & full-tx enhancement: chain_fee must subtract pq_outputs and
        // value-balanced dummy Ironwood padding must retire so memoStatus becomes Empty.
        w.apply_mined_raw_tx(&raw, 2).unwrap();
        w.enhance_raw_tx(&raw).unwrap();
        let enhanced = w.txs().get(&wire_id).expect("mined pq tx tracked");
        assert_eq!(enhanced.fee_zat, Some(expected_fee));
        assert_eq!(enhanced.ironwood_fee_from_full_transaction, None);
        assert!(enhanced.enhancement_complete);
        let row = w
            .history(20)
            .into_iter()
            .find(|h| h.txid == tx.txid().to_string())
            .expect("pq tx in history");
        assert_eq!(row.memo_status, crate::MemoStatus::Empty);
        assert!(
            w.private_enhance_work().unwrap().is_empty(),
            "value-balanced dummy Ironwood padding retires after full-tx enhancement"
        );
    }

    /// A signed payment that never gets mined gives its notes back once it
    /// expires, like any other send.
    #[test]
    fn pq_shielded_sign_reservation_ends_at_expiry() {
        let (mut w, to) = one_note_wallet();
        let available = w.balance().ironwood_available;
        let raw = signed_bytes(
            &w.pq_shielded_sign(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 13)
                .unwrap(),
        );
        assert_eq!(w.balance().ironwood_available, 0);
        let tx = read_history_transaction(&raw, BranchId::Nu8).unwrap();
        let expiry = u32::from(tx.expiry_height());
        assert!(expiry > 13, "the payment expires after the tip");

        extend_chain(&mut w, expiry);
        let balance = w.balance();
        assert_eq!(balance.ironwood_available, available, "the note is back");
        assert_eq!(balance.ironwood_pending, 0);
        assert!(w
            .pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, expiry)
            .is_ok());
    }

    /// A wallet holding two legacy transparent coins of 5 and 1 ZEC and one coinbase
    /// coin, at heights where NU8 is active, plus a PQ receiver to pay.
    #[cfg(feature = "transparent-inputs")]
    fn legacy_wallet() -> (WebWallet, String, String) {
        use crate::web::store::CoinbaseStatus;
        let mut w = wallet();
        crate::set_regtest_nu6_3_height_for_thread(2);
        crate::set_regtest_nu7_nu8_heights_for_thread(5, 10);
        extend_chain(&mut w, 150);
        let coin = |byte: &str, value: u64| {
            format!(
                r#"{{"txid":"{}","index":0,"script":"76a914d3c0870e8e13a9ec320f1280889127aa15a4c0a188ac","valueZat":{value},"height":2,"address":"tmV1zYhR2xisn6VWdCNKHpeD4S7L1U1nPH6"}}"#,
                byte.repeat(32)
            )
        };
        w.apply_utxos_json(&format!(
            r#"{{"utxos":[{},{},{}]}}"#,
            coin("01", 500_000_000),
            coin("02", 100_000_000),
            coin("03", 900_000_000)
        ))
        .unwrap();
        for utxo in &mut w.utxos {
            utxo.coinbase = CoinbaseStatus::from_transaction(utxo.value_zat == 900_000_000);
        }
        let receiver: serde_json::Value =
            serde_json::from_str(&w.pq_receiver_encoded(REGTEST_FAUCET_MNEMONIC, 151).unwrap())
                .unwrap();
        (
            w,
            receiver["unifiedAddress"].as_str().unwrap().to_string(),
            receiver["commitmentHex"].as_str().unwrap().to_string(),
        )
    }

    #[cfg(feature = "transparent-inputs")]
    fn funded_quote(w: &mut WebWallet, to: &str, amount: u64) -> serde_json::Value {
        serde_json::from_str(&w.pq_transparent_funded_quote(to, amount, 151).unwrap()).unwrap()
    }

    /// Legacy coins pay a PQ receiver directly, with change into the shielded pool, and
    /// the coin stays reserved until the payment is mined.
    #[cfg(feature = "transparent-inputs")]
    #[test]
    fn pq_transparent_funded_payment_spends_only_legacy_coins() {
        let (mut w, to, commitment) = legacy_wallet();
        let quote = funded_quote(&mut w, &to, 50_000_000);
        assert_eq!(quote["inputCount"], 1);
        let change = quote["changeZat"].as_u64().unwrap();
        let fee = quote["feeZat"].as_u64().unwrap();
        assert!(fee > 0);
        assert_eq!(50_000_000 + change + fee, 500_000_000);

        let raw = signed_bytes(
            &w.pq_transparent_funded_sign(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 151)
                .unwrap(),
        );
        let tx = read_history_transaction(&raw, BranchId::Nu8).unwrap();
        let legacy = tx.transparent_bundle().expect("legacy input");
        assert_eq!(legacy.vin.len(), 1);
        assert_eq!(legacy.vin[0].prevout().hash(), &[1; 32]);
        assert!(legacy.vout.is_empty(), "no public change");
        let parts = tx.pq_parts().expect("pq output");
        assert!(parts.inputs().is_empty());
        assert_eq!(parts.outputs().len(), 1);
        assert_eq!(to_hex(parts.outputs()[0].commitment()), commitment);
        assert_eq!(parts.outputs()[0].value().into_u64(), 50_000_000);
        let bundle = tx.ironwood_bundle().expect("shielded change");
        let vk = orchard::circuit::VerifyingKey::build(bundle.bundle_version().circuit_version());
        bundle.verify_proof(&vk).expect("proof verifies");

        assert!(w
            .utxos
            .iter()
            .any(|u| u.value_zat == 500_000_000 && u.spent));
        assert_eq!(w.balance().ironwood_pending, change);
        // Only the 1 ZEC coin is left; the coinbase coin never funds this payment.
        let again = w
            .pq_transparent_funded_quote(&to, 200_000_000, 151)
            .unwrap_err();
        assert!(again.to_string().contains("pq_insufficient_funds"));

        w.apply_mined_raw_tx(&raw, 1).unwrap();
        assert_eq!(w.balance().ironwood_available, change);
    }

    /// Send-max spends every eligible coin with no change, and asking for that exact
    /// amount builds the same payment.
    #[cfg(feature = "transparent-inputs")]
    #[test]
    fn pq_transparent_funded_send_max_has_no_change() {
        let (mut w, to, _) = legacy_wallet();
        let max = funded_quote(&mut w, &to, 0);
        assert_eq!(max["inputCount"], 2);
        assert_eq!(max["changeZat"], 0);
        let amount = max["recipientZat"].as_u64().unwrap();
        assert_eq!(amount + max["feeZat"].as_u64().unwrap(), 600_000_000);
        let exact = funded_quote(&mut w, &to, amount);
        assert_eq!(exact["changeZat"], 0);
        assert_eq!(exact["feeZat"], max["feeZat"]);

        let raw = signed_bytes(
            &w.pq_transparent_funded_sign(REGTEST_FAUCET_MNEMONIC, &to, amount, 151)
                .unwrap(),
        );
        let tx = read_history_transaction(&raw, BranchId::Nu8).unwrap();
        assert_eq!(tx.transparent_bundle().unwrap().vin.len(), 2);
        assert!(tx.ironwood_bundle().is_none());
    }

    /// An unmined payment gives its coin back at expiry.
    #[cfg(feature = "transparent-inputs")]
    #[test]
    fn pq_transparent_funded_reservation_ends_at_expiry() {
        let (mut w, to, _) = legacy_wallet();
        let raw = signed_bytes(
            &w.pq_transparent_funded_sign(REGTEST_FAUCET_MNEMONIC, &to, 450_000_000, 151)
                .unwrap(),
        );
        assert!(w
            .pq_transparent_funded_quote(&to, 450_000_000, 151)
            .is_err());
        let tx = read_history_transaction(&raw, BranchId::Nu8).unwrap();
        let expiry = u32::from(tx.expiry_height());
        extend_chain(&mut w, expiry);
        assert!(w
            .pq_transparent_funded_quote(&to, 450_000_000, expiry + 1)
            .is_ok());
    }

    /// Notes the wallet does not have cannot fund a PQ payment, and a target
    /// before NU8 activation is refused before any input is read.
    #[test]
    fn pq_shielded_payment_refuses_unfunded_and_inactive() {
        crate::set_regtest_nu7_nu8_heights_for_thread(170, 200);
        let mut w = wallet();
        let receiver: serde_json::Value =
            serde_json::from_str(&w.pq_receiver_encoded(REGTEST_FAUCET_MNEMONIC, 242).unwrap())
                .unwrap();
        let to = receiver["unifiedAddress"].as_str().unwrap().to_string();
        // No scanned chain at all: no anchor, no notes.
        assert!(w
            .pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 242)
            .is_err());
        // NU8 has not activated at this target height.
        assert!(w
            .pq_shielded_quote(REGTEST_FAUCET_MNEMONIC, &to, 50_000_000, 180)
            .is_err());
    }
}
