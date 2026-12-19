//! Post-quantum (ZIP 333 / NU8) transparent keys, discovery, balances, and payments.
//!
//! Discovery is *public*: every provisioned PQ transparent address is sent to the
//! configured gRPC server, exactly like legacy transparent discovery. This module
//! therefore requires the wallet's transparent ledger mode to retain public
//! authority (the z-engine default); when private transparent retrieval is in
//! force it refuses before sending anything rather than falling back silently.
//!
//! Provisioning derives public keys only through [`SeedPqSigner`]; the seed never
//! enters the wallet database. Spending signs a ZIP 374 v3 PCZT inside one call:
//! the reviewed proposal is reserved first (durable reservations survive process
//! loss), the signer reply is verified against the saved request and committed
//! atomically by `store_signed_pq_transparent_payment`, and only committed bytes
//! are broadcast.
use super::*;

use tonic::transport::Channel;
use zakura_pq_keys::{PqSignRequest, PqSigner, SeedPqSigner};
use zcash_client_backend::{
    pq_transparent::{
        self as pq_payment_api,
        payment::{Change, PaymentAmount, SelectedCoin},
    },
    proto::service::compact_tx_streamer_client::CompactTxStreamerClient,
};
use zcash_client_sqlite::wallet::pq_transparent::{IssuedReceiver, PqTransparentSync};
use zcash_primitives::transaction::fees::zip317 as prim_zip317;
use zcash_primitives::transaction::pq::pczt::KeyOrigin;
use zcash_protocol::consensus::{NetworkConstants, NetworkUpgrade, Parameters};

fn failed(code: &str) -> EngineError {
    EngineError::Message(code.into())
}

/// NU7 halves the marginal fee. ZIP 317 `MARGINAL_FEE` is the pre-NU7 5_000.
fn marginal_fee(network: ZNetwork, target: BlockHeight) -> u64 {
    if network.is_nu_active(NetworkUpgrade::Nu7, target) {
        1_000
    } else {
        5_000
    }
}

/// PQ transparent state of this wallet's primary account.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct PqStatus {
    /// NU8 consensus rules are active at the wallet's next (target) height.
    pub nu8_active: bool,
    /// Index-zero keys are provisioned.
    pub provisioned: bool,
    /// Discovery is complete through the wallet's scanned tip.
    pub discovery_complete: bool,
    /// Keys the signer still has to provide for the initial discovery window.
    pub refill_required: bool,
    /// Zipatoshis confirmed through the wallet tip.
    pub spendable_zat: u64,
    /// Zipatoshis discovered but not yet confirmed.
    pub pending_zat: u64,
}

/// A quoted PQ transparent payment. The quote carries no reservation; it expires
/// with the chain tip and input set it was computed from.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct PqQuote {
    pub recipient_zat: u64,
    pub change_zat: u64,
    pub fee_zat: u64,
    pub input_count: usize,
}

fn coin_type(network: ZNetwork) -> u32 {
    network.coin_type()
}

/// PCZT origin for a key of ZIP 333 account `account` of this seed.
fn key_origin_for(
    seed_fingerprint: &zip32::fingerprint::SeedFingerprint,
    network: ZNetwork,
    account: zip32::AccountId,
    key: &zakura_pq_keys::PqPublicKeyRecord,
) -> KeyOrigin {
    KeyOrigin::new(
        seed_fingerprint.to_bytes(),
        333,
        vec![
            coin_type(network),
            u32::from(account),
            u32::from(key.origin.scope.code()),
            key.origin.index.index(),
        ],
        key.origin.policy.scheme.code(),
        key.origin.policy.profile.code(),
    )
}

impl NativeWallet {
    /// A plain tonic channel for the PQ transparent address-RPCs. Upstream's
    /// signed payment broadcast re-verification is typed on `Channel`, so this
    /// cannot reuse the Ironwood-subtree translating `LwdChannel`; PQ discovery
    /// never calls subtree-root RPCs, so no translation is needed.
    async fn connect_pq_channel(&self) -> Result<CompactTxStreamerClient<Channel>> {
        use tonic::transport::{ClientTlsConfig, Endpoint};
        self.require_network_access()?;
        let url = crate::normalize_grpc_url(&self.server.as_url());
        let mut endpoint = Endpoint::from_shared(url.clone())
            .map_err(|e| EngineError::Transport(format!("invalid url {url}: {e}")))?
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .tcp_nodelay(true)
            .initial_stream_window_size(8 * 1024 * 1024)
            .initial_connection_window_size(64 * 1024 * 1024)
            .http2_keep_alive_interval(Duration::from_secs(15))
            .keep_alive_while_idle(true);
        if url.starts_with("https://") {
            endpoint = endpoint
                .tls_config(ClientTlsConfig::new().with_webpki_roots())
                .map_err(|e| EngineError::Transport(format!("tls: {e}")))?;
        }
        let channel = endpoint
            .connect()
            .await
            .map_err(|e| EngineError::Transport(format!("connect {url}: {e}")))?;
        Ok(CompactTxStreamerClient::new(channel))
    }

    fn open_pq_db(&self) -> Result<(SyncDb, AccountUuid)> {
        let mut db = self.open_db()?;
        db.set_transparent_ledger_mode(
            zcash_client_backend::data_api::transparent_ledger::TransparentLedgerMode::Public,
        );
        let account = Self::primary_account_id(&db)?;
        Ok((db, account))
    }

    fn pq_target(&self, db: &SyncDb) -> Result<BlockHeight> {
        Ok(db
            .chain_height()
            .map_err(|e| EngineError::WalletDb(format!("chain height: {e:?}")))?
            .ok_or(EngineError::WalletDb(
                "scan required before PQ transparent operations".into(),
            ))?
            + 1)
    }

    fn check_nu8(&self, target: BlockHeight) -> Result<()> {
        if !self.network.is_nu_active(NetworkUpgrade::Nu8, target) {
            return Err(EngineError::Message(
                "pq_nu8_inactive: NU8 is not active at the target height".into(),
            ));
        }
        Ok(())
    }

    /// Derive and store any missing keys of the initial discovery window. Key
    /// derivation happens outside the database transaction; the seed is dropped
    /// before provisioning commits.
    fn pq_provision(&self, auth: &SeedAuth) -> Result<()> {
        let (mut db, account) = self.open_pq_db()?;
        let Some(range) = db
            .pq_transparent_refill_range(account)
            .map_err(|e| EngineError::WalletDb(format!("pq refill range: {e}")))?
        else {
            return Ok(());
        };
        let target = self.pq_target(&db)?;
        self.check_nu8(target)?;
        if range.end.index() - range.start.index() > 1_000 {
            return Err(failed("pq_invalid_provisioning_range"));
        }
        // Drop the database handle while the seed is live.
        drop(db);
        let seed = self.load_seed(auth)?;
        let mut signer = SeedPqSigner::new(&seed, &self.network, target)
            .map_err(|e| failed(&format!("pq_signer: {e}")))?;
        let (mut db, account) = self.open_pq_db()?;
        db.provision_pq_transparent_keys(account, &mut signer, range)
            .map_err(|e| EngineError::WalletDb(format!("pq provision: {e}")))
    }

    /// Discovery status and balance of the primary account. Never contacts the
    /// network and never reveals key material.
    pub fn pq_status(&self) -> Result<PqStatus> {
        let (mut db, account) = self.open_pq_db()?;
        let target = db.chain_height().ok().flatten().map(|h| h + 1);
        let nu8_active = target
            .map(|t| self.network.is_nu_active(NetworkUpgrade::Nu8, t))
            .unwrap_or(false);
        let provisioned = db
            .has_pq_transparent_keys(account)
            .map_err(|e| EngineError::WalletDb(format!("pq keys: {e}")))?;
        let refill_required = db
            .pq_transparent_refill_range(account)
            .map_err(|e| EngineError::WalletDb(format!("pq refill: {e}")))?
            .is_some();
        use zcash_client_sqlite::wallet::pq_transparent::PqTransparentBalanceStatus;
        let (discovery_complete, spendable_zat, pending_zat) = match db
            .pq_transparent_balance(account, crate::confirmations_policy(self.network))
            .map_err(|e| EngineError::WalletDb(format!("pq balance: {e}")))?
        {
            PqTransparentBalanceStatus::Complete(balance) => (
                true,
                balance.spendable_value.into_u64(),
                balance.value_pending_spendability.into_u64(),
            ),
            _ => (false, 0, 0),
        };
        Ok(PqStatus {
            nu8_active,
            provisioned,
            discovery_complete,
            refill_required,
            spendable_zat,
            pending_zat,
        })
    }

    /// Run public PQ transparent discovery against the configured server. With
    /// `auth`, any missing keys of the initial window are provisioned first; the
    /// scan then resynchronizes from the account birthday. Returns the balance
    /// snapshot when discovery is complete, or `None` while a refill round is
    /// still pending.
    pub async fn pq_sync(&self, auth: Option<&SeedAuth>) -> Result<Option<PqStatus>> {
        if let Some(auth) = auth {
            self.pq_provision(auth)?;
        }
        let (mut db, account) = self.open_pq_db()?;
        let mut client = self.connect_pq_channel().await?;
        match db
            .sync_pq_transparent_account(
                &mut client,
                account,
                crate::confirmations_policy(self.network),
            )
            .await
        {
            Ok(PqTransparentSync::Complete(_)) => Ok(Some(self.pq_status()?)),
            Ok(PqTransparentSync::Provision(range)) => {
                if let Some(auth) = auth {
                    // Provision exactly the requested window and rescan once.
                    let (mut db, _account) = self.open_pq_db()?;
                    let target = self.pq_target(&db)?;
                    self.check_nu8(target)?;
                    drop(db);
                    let seed = self.load_seed(auth)?;
                    let mut signer = SeedPqSigner::new(&seed, &self.network, target)
                        .map_err(|e| failed(&format!("pq_signer: {e}")))?;
                    let (mut db, account2) = self.open_pq_db()?;
                    db.provision_pq_transparent_keys(account2, &mut signer, range)
                        .map_err(|e| EngineError::WalletDb(format!("pq provision: {e}")))?;
                    match db
                        .sync_pq_transparent_account(
                            &mut client,
                            account,
                            crate::confirmations_policy(self.network),
                        )
                        .await
                    {
                        Ok(PqTransparentSync::Complete(_)) => Ok(Some(self.pq_status()?)),
                        Ok(PqTransparentSync::Provision(_)) => Ok(None),
                        Err(status) => Err(EngineError::Transport(format!(
                            "pq discovery: {}",
                            status.message()
                        ))),
                    }
                } else {
                    Ok(None)
                }
            }
            Err(status) => Err(EngineError::Transport(format!(
                "pq discovery: {}",
                status.message()
            ))),
        }
    }

    /// Issue the account's PQ transparent address. The Orchard-paired unified
    /// address is preferred when the receiver has never been shared; otherwise
    /// the PQ-only form comes back. `RefillRequired` and `SyncRequired` are
    /// explicit results so applications can drive provisioning or discovery and
    /// ask again instead of guessing.
    pub fn pq_address(&self, auth: &SeedAuth) -> Result<String> {
        self.pq_provision(auth)?;
        let (mut db, account) = self.open_pq_db()?;
        match db
            .issue_pq_transparent_address(account)
            .map_err(|e| EngineError::WalletDb(format!("pq address: {e}")))?
        {
            IssuedReceiver::Fresh(address) | IssuedReceiver::Reused(address) => Ok(address),
            IssuedReceiver::RefillRequired => Err(failed("pq_refill_required")),
            IssuedReceiver::SyncRequired => Err(failed("pq_sync_required")),
            _ => Err(failed("pq_address_unavailable")),
        }
    }

    /// The PQ-only receiver for this account. Unlike [`Self::pq_address`], which
    /// pairs the PQ receiver with a shielded receiver so shielded-capable
    /// senders use the shielded flow, this carries no shielded receiver and is
    /// the target for migrations and senders that must pay PQ transparent.
    pub fn pq_receiver(&self, auth: &SeedAuth) -> Result<String> {
        self.pq_provision(auth)?;
        let (mut db, account) = self.open_pq_db()?;
        match db
            .issue_pq_transparent_receiver(account)
            .map_err(|e| EngineError::WalletDb(format!("pq receiver: {e}")))?
        {
            IssuedReceiver::Fresh(address) | IssuedReceiver::Reused(address) => Ok(address),
            IssuedReceiver::RefillRequired => Err(failed("pq_refill_required")),
            IssuedReceiver::SyncRequired => Err(failed("pq_sync_required")),
            _ => Err(failed("pq_address_unavailable")),
        }
    }

    /// Select spendable PQ coins and legacy transparent outputs for the primary
    /// account at `target`. Mirrors the upstream reference integration: PQ coins
    /// come from the discovery index (raw funding transaction verified against
    /// the outpoint, key and commitment), legacy P2PKH outputs come from the
    /// wallet's transparent receivers with the same confirmations and lock
    /// policy as ordinary transparent spends.
    fn select_inputs(
        &self,
        db: &mut SyncDb,
        account: AccountUuid,
        target: BlockHeight,
    ) -> Result<(
        Vec<SelectedCoin>,
        Vec<zcash_primitives::transaction::Transaction>,
        Vec<(
            transparent::keys::TransparentKeyScope,
            transparent::keys::NonHardenedChildIndex,
        )>,
    )> {
        use zcash_client_backend::data_api::locking::{LockFilter, LockedInputPolicy};
        let mut selected: Vec<SelectedCoin> = vec![];
        let mut funding: Vec<zcash_primitives::transaction::Transaction> = vec![];
        let mut legacy: Vec<(
            transparent::keys::TransparentKeyScope,
            transparent::keys::NonHardenedChildIndex,
        )> = vec![];
        let confirmations = crate::confirmations_policy(self.network);
        let coins = db
            .spendable_pq_transparent_coins(account, target, confirmations)
            .map_err(|e| EngineError::WalletDb(format!("pq coins: {e}")))?;
        let account_info = db
            .get_account(account)
            .map_err(|e| EngineError::WalletDb(format!("account: {e}")))?
            .ok_or_else(|| failed("payment_key_failed"))?;
        let derivation = account_info
            .source()
            .key_derivation()
            .ok_or_else(|| failed("payment_key_failed"))?;
        let seed_fingerprint = derivation.seed_fingerprint();
        let account_index = derivation.account_index();
        for coin in &coins {
            if coin.funding.is_coinbase() {
                continue;
            }
            funding.push(coin.funding.clone());
            selected.push(SelectedCoin::PqTransparent {
                outpoint: coin.outpoint.clone(),
                coin: coin.output.clone(),
                public_key: coin.key.public_key,
                origin: key_origin_for(seed_fingerprint, self.network, account_index, &coin.key),
            });
        }
        // Legacy transparent inputs: receivers only, never coinbase. Mixed inputs
        // fund migration off legacy transparent; the change of a mixed payment
        // returns to a spent PQ key.
        let receivers = db
            .get_transparent_receivers(account, true, false)
            .map_err(|e| EngineError::WalletDb(format!("transparent receivers: {e}")))?;
        let addresses: Vec<transparent::address::TransparentAddress> =
            receivers.keys().copied().collect();
        if !addresses.is_empty() {
            let outputs = db
                .get_spendable_transparent_outputs_for_addresses(
                    &addresses,
                    target.into(),
                    confirmations,
                    CoinbaseFilter::NonCoinbaseOnly,
                    LockFilter::Policy(&LockedInputPolicy::default()),
                )
                .map_err(|e| EngineError::WalletDb(format!("transparent outputs: {e}")))?;
            let ufvks = db
                .get_unified_full_viewing_keys()
                .map_err(|e| EngineError::WalletDb(format!("ufvks: {e}")))?;
            let transparent_key = ufvks
                .get(&account)
                .and_then(|v| v.p2pkh().cloned())
                .ok_or_else(|| failed("payment_key_failed"))?;
            for output in outputs {
                let Some(metadata) = receivers.get(output.recipient_address()) else {
                    continue;
                };
                let (Some(scope), Some(index)) = (metadata.scope(), metadata.address_index())
                else {
                    continue;
                };
                let public_key = transparent_key
                    .derive_address_pubkey(scope, index)
                    .map_err(|_| failed("payment_key_failed"))?;
                let point = output.outpoint().clone();
                let Some(funding_tx) = db
                    .get_transaction(*point.txid())
                    .map_err(|e| EngineError::WalletDb(format!("funding transaction: {e}")))?
                else {
                    continue;
                };
                if funding_tx.is_coinbase() {
                    continue;
                }
                legacy.push((scope, index));
                funding.push(funding_tx);
                selected.push(SelectedCoin::Legacy {
                    outpoint: point,
                    coin: output.txout().clone(),
                    public_key,
                });
            }
        }
        Ok((selected, funding, legacy))
    }

    /// Quote a payment from PQ transparent and legacy transparent coins to `to`.
    /// `amount == None` is send-max. The recipient may be a legacy transparent
    /// address, a PQ transparent receiver, or a unified address with an Orchard
    /// receiver, which is paid into the Ironwood pool without a memo.
    pub fn pq_quote(&self, to: &str, amount: Option<u64>) -> Result<PqQuote> {
        let (mut db, account) = self.open_pq_db()?;
        let target = self.pq_target(&db)?;
        self.check_nu8(target)?;
        let recipient = crate::pq_recipient::resolve_pq_recipient(&self.network, target, to)?;
        let (selected, _funding, _legacy) = self.select_inputs(&mut db, account, target)?;
        if selected.is_empty() {
            return Err(failed("pq_insufficient_funds"));
        }
        // A payment that spends any PQ transparent coin pays its change to a key
        // the payment spends from; the caller change applies only when every
        // input is a legacy transparent coin.
        let has_pq_input = selected
            .iter()
            .any(|coin| matches!(coin, SelectedCoin::PqTransparent { .. }));
        let change = if has_pq_input {
            None
        } else {
            selected.iter().find_map(|coin| match coin {
                SelectedCoin::Legacy { public_key, .. } => Some(Change::Legacy {
                    network: self.network.network_type(),
                    address: transparent::address::TransparentAddress::from_pubkey(public_key),
                }),
                _ => None,
            })
        };
        let rule = prim_zip317::FeeRule::standard().with_marginal_fee(
            Zatoshis::from_u64(marginal_fee(self.network, target))
                .map_err(|_| failed("pq_amount_invalid"))?,
        );
        let value = amount
            .map(Zatoshis::from_u64)
            .transpose()
            .map_err(|_| failed("pq_amount_invalid"))?;
        let payment_amount = match value {
            Some(v) => PaymentAmount::Exact(v),
            None => PaymentAmount::Max,
        };
        let quote = pq_payment_api::payment::propose(
            &self.network,
            target,
            &selected,
            &recipient,
            payment_amount,
            change.as_ref(),
            &rule,
        )
        .map_err(|e| failed(&format!("pq_quote: {e:?}")))?;
        Ok(PqQuote {
            recipient_zat: quote.recipient_value.into_u64(),
            change_zat: quote.change_value.into_u64(),
            fee_zat: quote.fee.into_u64(),
            input_count: selected.len(),
        })
    }

    /// Reserve, sign, commit and broadcast a PQ transparent payment in one
    /// operation. The reservation is durable before signing begins; a process
    /// loss between signing and broadcast is recovered by `pq_resubmit` without
    /// re-signing. Cancellation is unsupported once this call starts.
    pub async fn pq_send(&self, auth: &SeedAuth, to: &str, amount: u64) -> Result<String> {
        let _source_lease = database_lease::shared(&self.paths.data_db)?;
        let (mut db, account) = self.open_pq_db()?;
        let target = self.pq_target(&db)?;
        self.check_nu8(target)?;
        let recipient = crate::pq_recipient::resolve_pq_recipient(&self.network, target, to)?;
        let (selected, funding, legacy) = self.select_inputs(&mut db, account, target)?;
        if selected.is_empty() {
            return Err(failed("pq_insufficient_funds"));
        }
        let pq_keys: Vec<zakura_pq_keys::PqPublicKeyRecord> = {
            let coins = db
                .spendable_pq_transparent_coins(
                    account,
                    target,
                    crate::confirmations_policy(self.network),
                )
                .map_err(|e| EngineError::WalletDb(format!("pq coins: {e}")))?;
            coins.iter().map(|c| c.key.clone()).collect()
        };
        // A payment that spends any PQ transparent coin pays its change to a key
        // the payment spends from; the caller change applies only when every
        // input is a legacy transparent coin.
        let has_pq_input = selected
            .iter()
            .any(|coin| matches!(coin, SelectedCoin::PqTransparent { .. }));
        let change = if has_pq_input {
            None
        } else {
            selected.iter().find_map(|coin| match coin {
                SelectedCoin::Legacy { public_key, .. } => Some(Change::Legacy {
                    network: self.network.network_type(),
                    address: transparent::address::TransparentAddress::from_pubkey(public_key),
                }),
                _ => None,
            })
        };
        let rule = prim_zip317::FeeRule::standard().with_marginal_fee(
            Zatoshis::from_u64(marginal_fee(self.network, target))
                .map_err(|_| failed("pq_amount_invalid"))?,
        );
        let value = Zatoshis::from_u64(amount).map_err(|_| failed("pq_amount_invalid"))?;
        let quote = pq_payment_api::payment::propose(
            &self.network,
            target,
            &selected,
            &recipient,
            PaymentAmount::Exact(value),
            change.as_ref(),
            &rule,
        )
        .map_err(|e| failed(&format!("pq_quote: {e:?}")))?;

        // Reserve all inputs together; conflicting or expired requests roll back.
        let proposal_id = db
            .reserve_pq_transparent_payment(account, &quote.pczt)
            .map_err(|e| EngineError::WalletDb(format!("pq reserve: {e}")))?;

        // Sign the PCZT v3 request with the seed signer. The database handle is
        // dropped while seed material is live, then reopened for the commit.
        drop(db);
        let signed: Result<Vec<u8>> = (|| {
            let seed = self.load_seed(auth)?;
            let mut pczt = pczt::v3::Pczt::parse(&quote.pczt.serialize(), &self.network, target)
                .map_err(|e| failed(&format!("pq pczt: {e:?}")))?;
            pczt.verify_spent_coins(&funding)
                .map_err(|e| failed(&format!("pq coins verification: {e:?}")))?;
            // Shielded outputs (an Ironwood recipient or Ironwood change) are
            // proven in this same session before signing: the wallet plays the
            // IO Finalizer and Prover roles, exactly as upstream's shielding
            // reference does. Both are no-ops for transparent-only payments.
            pczt.finalize_io()
                .map_err(|e| failed(&format!("pq io finalize: {e:?}")))?;
            let pk = zcash_primitives::transaction::builder::cached_orchard_proving_key(
                orchard::circuit::OrchardCircuitVersion::PostNu6_3,
            )
            .map_err(|e| failed(&format!("pq proving key: {e:?}")))?;
            pczt.prove(&pk)
                .map_err(|e| failed(&format!("pq proving: {e:?}")))?;
            let usk = UnifiedSpendingKey::from_seed(
                &self.network,
                seed.expose_secret(),
                self.account_index(),
            )
            .map_err(|_| failed("payment_key_failed"))?;
            for (i, (scope, index)) in legacy.iter().enumerate() {
                let sk = usk
                    .transparent()
                    .derive_secret_key(*scope, *index)
                    .map_err(|_| failed("payment_key_failed"))?;
                pczt.sign_legacy(i, &sk)
                    .map_err(|e| failed(&format!("pq legacy signing: {e:?}")))?;
            }
            let mut signer = SeedPqSigner::new(&seed, &self.network, target)
                .map_err(|e| failed(&format!("pq_signer: {e}")))?;
            pczt.sign_bonsai(|request| {
                let key = pq_keys
                    .iter()
                    .find(|k| k.public_key == *request.public_key())
                    .ok_or(zakura_pq_keys::PqSignerError::InvalidRange)?;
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
            .map_err(|e| failed(&format!("pq signing: {e:?}")))?;
            Ok(pczt.serialize())
        })();

        let signed_envelope = match signed {
            Ok(bytes) => bytes,
            Err(error) => {
                // Signing never committed anything; release the reservation so
                // the coins are spendable again.
                if let Ok((mut db, _)) = self.open_pq_db() {
                    let _ = db.cancel_pq_transparent_payment(proposal_id);
                }
                return Err(error);
            }
        };

        let (mut db, _account) = self.open_pq_db()?;
        db.store_signed_pq_transparent_payment(proposal_id, &signed_envelope, &funding)
            .map_err(|e| EngineError::WalletDb(format!("pq commit: {e}")))?;

        // Re-verify freshness and extract the committed bytes for broadcast.
        // Every failure past the commit must carry the proposal id: the signed
        // payment and its reservations are durable, and `pq_resubmit` is the
        // only recovery path, so an error without the id would strand funds.
        let committed = |context: &str| {
            EngineError::Message(format!(
                "pq_committed_unresubmitted:{proposal_id}:{context}"
            ))
        };
        let mut client = self
            .connect_pq_channel()
            .await
            .map_err(|_| committed("pq channel unavailable"))?;
        let raw = db
            .pq_transparent_payment_for_broadcast(proposal_id, &mut client)
            .await
            .map_err(|e| committed(&format!("broadcast check: {e}")))?;
        drop(db);

        let tx = Transaction::read(&raw[..], BranchId::for_height(&self.network, target))
            .map_err(|_| failed("pq transaction invalid"))?;
        let txid = tx.txid().to_string();

        // Broadcast over the wallet's verified submission path. An unknown
        // outcome is not a failure: the committed bytes are idempotent and
        // `pq_resubmit` replays them.
        let mut client_conn = None;
        let lease = Arc::new(database_lease::shared(&self.paths.data_db)?);
        match self.submit_raw(&mut client_conn, raw.clone(), &lease).await {
            Ok(()) => Ok(txid),
            Err(error) if already_known_transaction(&error) => Ok(txid),
            Err(EngineError::Transport(_) | EngineError::BroadcastFailed(_)) => {
                // Unknown outcome. The payment is committed in the wallet; the
                // caller can reconcile via `pq_resubmit`.
                Err(EngineError::Message(format!(
                    "pq_broadcast_uncertain:{proposal_id}"
                )))
            }
            Err(error) => Err(EngineError::Message(format!(
                "pq_committed_unresubmitted:{proposal_id}:{error}"
            ))),
        }
    }

    /// Resubmit committed PQ payments that were signed but whose broadcast
    /// outcome is uncertain or whose initial broadcast failed. Replays the same
    /// bytes; never constructs a replacement payment.
    pub async fn pq_resubmit(&self, proposal_id: &str) -> Result<String> {
        let id = uuid::Uuid::parse_str(proposal_id).map_err(|_| failed("pq_unknown_payment"))?;
        let (mut db, _account) = self.open_pq_db()?;
        let mut client = self.connect_pq_channel().await?;
        let raw = db
            .pq_transparent_payment_for_broadcast(id, &mut client)
            .await
            .map_err(|e| EngineError::WalletDb(format!("pq broadcast check: {e}")))?;
        drop(db);
        let target = {
            let (db2, _) = self.open_pq_db()?;
            self.pq_target(&db2)?
        };
        let tx = Transaction::read(&raw[..], BranchId::for_height(&self.network, target))
            .map_err(|_| failed("pq transaction invalid"))?;
        let txid = tx.txid().to_string();
        let lease = Arc::new(database_lease::shared(&self.paths.data_db)?);
        let mut client_conn = None;
        match self.submit_raw(&mut client_conn, raw, &lease).await {
            Ok(()) => Ok(txid),
            Err(error) if already_known_transaction(&error) => Ok(txid),
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use secrecy::SecretVec;
    use zakura_pq_keys::{external_discovery_end, PqKeyIndex, PqKeyPolicy};
    use zip32::{fingerprint::SeedFingerprint, AccountId};

    fn pin_regtest() {
        // Per-thread, so parallel native tests keep their own schedules.
        crate::set_regtest_nu6_3_height_for_thread(150);
        crate::set_regtest_nu7_nu8_heights_for_thread(170, 200);
    }

    #[test]
    fn marginal_fee_halves_exactly_at_nu7() {
        pin_regtest();
        assert_eq!(
            marginal_fee(ZNetwork::Regtest, BlockHeight::from_u32(169)),
            5_000
        );
        assert_eq!(
            marginal_fee(ZNetwork::Regtest, BlockHeight::from_u32(170)),
            1_000
        );
        assert_eq!(
            marginal_fee(ZNetwork::Regtest, BlockHeight::from_u32(500)),
            1_000
        );
    }

    /// The PCZT key origin is what lets a hardware or remote signer re-derive
    /// the right key, so every component of the ZIP 333 path is pinned.
    #[test]
    fn key_origin_carries_the_zip333_path_of_the_derived_key() {
        pin_regtest();
        let seed = SecretVec::new(vec![7u8; 64]);
        let target = BlockHeight::from_u32(250);
        let account = AccountId::try_from(2).unwrap();
        let mut signer = SeedPqSigner::new(&seed, &ZNetwork::Regtest, target).unwrap();
        let key = signer
            .keygen_public(
                account,
                PqKeyPolicy::first_slice(),
                PqKeyIndex::ZERO..external_discovery_end([]),
            )
            .unwrap()
            .into_iter()
            .next()
            .expect("index zero key");

        let fingerprint = SeedFingerprint::from_seed(seed.expose_secret()).unwrap();
        let origin = key_origin_for(&fingerprint, ZNetwork::Regtest, account, &key);

        assert_eq!(origin.seed_fingerprint(), &fingerprint.to_bytes());
        assert_eq!(origin.zip_number(), 333);
        assert_eq!(
            origin.path(),
            &[
                coin_type(ZNetwork::Regtest),
                2,
                u32::from(key.origin.scope.code()),
                key.origin.index.index(),
            ]
        );
        assert_eq!(origin.scheme(), key.origin.policy.scheme.code());
        assert_eq!(origin.mode(), key.origin.policy.profile.code());
    }

    #[test]
    fn key_origin_differs_by_account_and_seed() {
        pin_regtest();
        let derive = |byte: u8, account: u32| {
            let seed = SecretVec::new(vec![byte; 64]);
            let account = AccountId::try_from(account).unwrap();
            let mut signer =
                SeedPqSigner::new(&seed, &ZNetwork::Regtest, BlockHeight::from_u32(250)).unwrap();
            let key = signer
                .keygen_public(
                    account,
                    PqKeyPolicy::first_slice(),
                    PqKeyIndex::ZERO..external_discovery_end([]),
                )
                .unwrap()
                .remove(0);
            let fp = SeedFingerprint::from_seed(seed.expose_secret()).unwrap();
            (
                key_origin_for(&fp, ZNetwork::Regtest, account, &key),
                key.public_key,
            )
        };
        let (a0, pk_a0) = derive(7, 0);
        let (a1, pk_a1) = derive(7, 1);
        let (b0, pk_b0) = derive(9, 0);
        assert_ne!(a0.path(), a1.path());
        assert_ne!(a0.seed_fingerprint(), b0.seed_fingerprint());
        assert_ne!(pk_a0, pk_a1, "accounts must not share keys");
        assert_ne!(pk_a0, pk_b0, "seeds must not share keys");
    }
}
