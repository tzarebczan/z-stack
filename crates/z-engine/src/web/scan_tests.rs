//! The small-update budget must preserve decryption, ordering and failure behavior.

use super::*;
use crate::keys::{account_from_mnemonic, REGTEST_FAUCET_MNEMONIC};
use crate::Network;
use orchard::{
    note::{ExtractedNoteCommitment, NoteVersion, RandomSeed, Rho},
    note_encryption::{
        IronwoodDomain, IronwoodNoteEncryption, OrchardDomain, OrchardNoteEncryption,
    },
    value::NoteValue,
    Note,
};
use prost::Message;
use zcash_note_encryption::Domain;

const BIRTHDAY: u32 = 1_000_001;

fn wallet(mnemonic: &str) -> WebWallet {
    WebWallet::from_account(
        account_from_mnemonic(mnemonic, Network::Regtest, 0).unwrap(),
        BIRTHDAY,
    )
    .unwrap()
}

/// Real note encryption; compact scanning does not require a transaction proof.
fn action(
    recipient: &WebWallet,
    value: u64,
    nullifier: [u8; 32],
    ironwood: bool,
) -> (CompactOrchardAction, [u8; 32]) {
    let ufvk = recipient.decode_ufvk().unwrap();
    let address = ufvk.orchard().unwrap().address_at(0u32, Scope::External);
    action_to(recipient, address, value, nullifier, ironwood)
}

fn action_to(
    recipient: &WebWallet,
    address: orchard::Address,
    value: u64,
    nullifier: [u8; 32],
    ironwood: bool,
) -> (CompactOrchardAction, [u8; 32]) {
    let ufvk = recipient.decode_ufvk().unwrap();
    let fvk = ufvk.orchard().unwrap();
    let rho = Rho::from_bytes(&nullifier).unwrap();
    let rseed = RandomSeed::from_bytes([7; 32], &rho).unwrap();
    let note = Note::from_parts(
        address,
        NoteValue::from_raw(value),
        rho,
        rseed,
        if ironwood {
            NoteVersion::V3
        } else {
            NoteVersion::V2
        },
    )
    .unwrap();
    let cmx = ExtractedNoteCommitment::from(note.commitment());
    let (ephemeral_key, ciphertext) = if ironwood {
        let enc = IronwoodNoteEncryption::new(None, note, [0; 512]);
        (
            IronwoodDomain::epk_bytes(enc.epk()).0.to_vec(),
            enc.encrypt_note_plaintext()[..52].to_vec(),
        )
    } else {
        let enc = OrchardNoteEncryption::new(None, note, [0; 512]);
        (
            OrchardDomain::epk_bytes(enc.epk()).0.to_vec(),
            enc.encrypt_note_plaintext()[..52].to_vec(),
        )
    };
    (
        CompactOrchardAction {
            nullifier: nullifier.to_vec(),
            cmx: cmx.to_bytes().to_vec(),
            ephemeral_key,
            ciphertext,
        },
        note.nullifier(fvk).to_bytes(),
    )
}

fn chain(ironwood: bool) -> Vec<CompactBlock> {
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let stranger =
        wallet("legal winner thank year wave sausage worth useful legal winner thank yellow");
    let mut previous = vec![0; 32];
    let mut spent = [0; 32];
    (0..64u32)
        .map(|i| {
            let height = BIRTHDAY + i;
            let mut hash = vec![0; 32];
            hash[..4].copy_from_slice(&height.to_le_bytes());
            let mut block = CompactBlock {
                height: height.into(),
                hash: hash.clone(),
                prev_hash: previous.clone(),
                time: height,
                // Exercise the ordinary metadata-fill path too.
                chain_metadata: None,
                ..Default::default()
            };
            previous = hash.clone();
            let recipient_value = match i {
                0 => Some((&owner, 50_000)),
                15 => Some((&stranger, 7_000)),
                31 => Some((&owner, 30_000)),
                40 => Some((&stranger, 50_000)),
                63 => Some((&owner, 20_000)),
                _ => None,
            };
            if let Some((recipient, value)) = recipient_value {
                let mut nullifier = [0; 32];
                nullifier[0] = (i + 1) as u8;
                let (action, nf) = action(
                    recipient,
                    value,
                    if i == 40 { spent } else { nullifier },
                    ironwood,
                );
                if i == 0 {
                    spent = nf;
                }
                let mut tx = CompactTx {
                    index: 1,
                    txid: hash,
                    ..Default::default()
                };
                if ironwood {
                    tx.ironwood_actions.push(action);
                } else {
                    tx.actions.push(action);
                }
                block.vtx.push(tx);
            }
            block
        })
        .collect()
}

fn apply(wallet: &mut WebWallet, blocks: &[CompactBlock], chunk: usize) -> Vec<ScanDelta> {
    blocks
        .chunks(chunk)
        .flat_map(|blocks| {
            wallet
                .apply_compact_blocks_blob(&super::super::encode_delimited(blocks.iter().cloned()))
                .unwrap()
        })
        .collect()
}

#[test]
fn small_batches_stay_serial_inside_a_multicore_pool() {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(4)
        .build()
        .unwrap();
    pool.install(|| {
        for n in [0, 1, SERIAL_SCAN_MAX_BLOCKS] {
            let decrypts = Decrypts::new(Network::Regtest, n);
            assert!(!decrypts.parallel);
            assert!(decrypts.stream.is_none());
        }
        let catchup = Decrypts::new(Network::Regtest, SERIAL_SCAN_MAX_BLOCKS + 1);
        assert!(catchup.parallel, "catch-up retains multicore decryption");
        assert!(
            catchup.stream.is_none(),
            "a pool thread cannot wait on its own stream"
        );
    });
}

#[test]
fn serial_and_parallel_batches_preserve_notes_spends_and_snapshot() {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(4)
        .build()
        .unwrap();
    for ironwood in [false, true] {
        let blocks = chain(ironwood);
        let (serial, parallel, serial_deltas, parallel_deltas) = pool.install(|| {
            let mut serial = wallet(REGTEST_FAUCET_MNEMONIC);
            let mut parallel = wallet(REGTEST_FAUCET_MNEMONIC);
            // Compare the cached preparation path with the original upstream
            // key implementation, including received-note nullifiers and spends.
            serial.cached_scan_keys = Some(std::sync::Arc::new(ScanningKeys::from_account_ufvks(
                [(0u32, serial.decode_ufvk().unwrap())],
            )));
            let serial_deltas = apply(&mut serial, &blocks, SERIAL_SCAN_MAX_BLOCKS);
            let parallel_deltas = apply(&mut parallel, &blocks, blocks.len());
            (serial, parallel, serial_deltas, parallel_deltas)
        });
        assert_eq!(
            serde_json::to_value(&serial_deltas).unwrap(),
            serde_json::to_value(&parallel_deltas).unwrap()
        );
        assert_eq!(serial_deltas.iter().map(|d| d.notes_found).sum::<u32>(), 3);
        assert_eq!(serial_deltas.iter().map(|d| d.spends_found).sum::<u32>(), 1);
        assert_eq!(
            serial
                .notes()
                .iter()
                .filter(|note| !note.spent)
                .map(|note| note.value_zat)
                .sum::<u64>(),
            50_000
        );
        assert_eq!(serial.scanned_height(), BIRTHDAY + 63);
        let snapshot = |w: &WebWallet| {
            serde_json::from_slice::<serde_json::Value>(&w.to_snapshot().unwrap()).unwrap()
        };
        assert_eq!(snapshot(&serial), snapshot(&parallel));
        assert_eq!(serial.history_json(10), parallel.history_json(10));

        // The usual browser/native call is outside the pool: also compare its
        // streaming catch-up path to the bounded serial path.
        let mut streaming = wallet(REGTEST_FAUCET_MNEMONIC);
        apply(&mut streaming, &blocks, blocks.len());
        assert_eq!(snapshot(&serial), snapshot(&streaming));
    }
}

#[test]
fn scanning_detects_orchard_notes_at_a_chosen_diversifier_index() {
    use zcash_keys::address::Address as ZkAddress;
    let mut w = wallet(REGTEST_FAUCET_MNEMONIC);
    let index = 7_340_033u128;
    let at = crate::keys::unified_address_at(
        &w.decode_ufvk().unwrap().encode(&Network::Regtest).unwrap(),
        Network::Regtest,
        crate::keys::UaReceiverSet::Orchard,
        index,
        crate::keys::InvalidDiversifier::Reject,
        false,
    )
    .unwrap();
    let Some(ZkAddress::Unified(ua)) = ZkAddress::decode(&Network::Regtest, &at.address) else {
        panic!("unified address");
    };
    let address = *ua.orchard().unwrap();
    assert_ne!(
        address,
        w.decode_ufvk()
            .unwrap()
            .orchard()
            .unwrap()
            .address_at(0u32, Scope::External),
        "a non-default receiver"
    );
    let mut nullifier = [0; 32];
    nullifier[0] = 9;
    let (action, _) = action_to(&w, address, 42_000, nullifier, false);
    let block = CompactBlock {
        height: BIRTHDAY.into(),
        hash: vec![1; 32],
        prev_hash: vec![0; 32],
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![2; 32],
            actions: vec![action],
            ..Default::default()
        }],
        ..Default::default()
    };
    let deltas = apply(&mut w, &[block], 1);
    assert_eq!(deltas.iter().map(|d| d.notes_found).sum::<u32>(), 1);
    assert_eq!(
        w.notes().iter().map(|note| note.value_zat).sum::<u64>(),
        42_000
    );
}

#[test]
fn serial_and_parallel_batches_reject_bad_shielded_data_and_chain_order() {
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(4)
        .build()
        .unwrap();
    let valid = chain(false);
    for defect in ["ciphertext", "height", "previous hash"] {
        let mut errors = Vec::new();
        for n in [SERIAL_SCAN_MAX_BLOCKS, SERIAL_SCAN_MAX_BLOCKS + 1] {
            let mut blocks = valid[..n].to_vec();
            match defect {
                "ciphertext" => {
                    blocks[0].vtx[0].actions[0].ciphertext.pop();
                }
                "height" => blocks[5].height += 1,
                _ => blocks[5].prev_hash[0] ^= 1,
            }
            pool.install(|| {
                let mut w = wallet(REGTEST_FAUCET_MNEMONIC);
                let error = w
                    .apply_compact_blocks_blob(&super::super::encode_delimited(blocks))
                    .unwrap_err();
                errors.push(error.to_string());
                assert_eq!(w.scanned_height(), BIRTHDAY - 1);
                assert!(w.notes().is_empty());
                assert!(
                    w.ensure_scan_healthy().is_err(),
                    "invalid scans cannot publish a usable wallet"
                );
            });
        }
        assert_eq!(errors[0], errors[1], "{defect}");
    }
}

#[test]
fn observed_spend_before_same_block_receipt_is_not_wallet_construction() {
    for ironwood in [false, true] {
        let mut w = wallet(REGTEST_FAUCET_MNEMONIC);
        let (first, nf) = action(
            &w,
            700,
            {
                let mut n = [0; 32];
                n[0] = 1;
                n
            },
            ironwood,
        );
        let (second, _) = action(&w, 500, nf, ironwood);
        let mut blocks = Vec::new();
        for (offset, a) in [first, second].into_iter().enumerate() {
            let mut tx = CompactTx {
                txid: vec![offset as u8 + 1; 32],
                ..Default::default()
            };
            if ironwood {
                tx.ironwood_actions.push(a);
            } else {
                tx.actions.push(a);
            }
            blocks.push(CompactBlock {
                height: u64::from(BIRTHDAY) + offset as u64,
                hash: vec![offset as u8 + 1; 32],
                prev_hash: vec![offset as u8; 32],
                vtx: vec![tx],
                ..Default::default()
            });
        }
        apply(&mut w, &blocks, 1);
        w.recompute_pool_fields();
        let row = w
            .history(20)
            .into_iter()
            .find(|r| r.txid == WebWallet::display_txid(&"02".repeat(32)))
            .unwrap();
        assert_eq!((row.spent_zat, row.sent_note_count), (700, 1));
        assert_eq!(
            (row.received_zat, row.received_note_count),
            (500, 1),
            "passive scan spend is not a constructed transaction"
        );
        let cold = WebWallet::from_snapshot(&w.to_snapshot().unwrap()).unwrap();
        let row = cold
            .history(20)
            .into_iter()
            .find(|r| r.txid == WebWallet::display_txid(&"02".repeat(32)))
            .unwrap();
        assert_eq!((row.received_zat, row.received_note_count), (500, 1));
    }
}

#[cfg(feature = "native")]
#[test]
fn old_wallet_write_pending_change_keeps_accounting_through_cold_confirmation() {
    use zcash_client_backend::data_api::{SentTransaction, SentTransactionOutput, WalletWrite};
    use zcash_client_backend::wallet::{Note as WalletNote, Recipient};
    use zcash_primitives::transaction::Transaction;
    use zcash_protocol::{
        consensus::{BlockHeight, BranchId},
        value::Zatoshis,
    };
    let mut w = wallet(REGTEST_FAUCET_MNEMONIC);
    let raw = crate::web::shielded_memo_transaction(&w, &w, "saved change", 30000, true);
    let tx = Transaction::read(&raw[..], BranchId::Nu6_3).unwrap();
    let keys = std::collections::HashMap::from([(0u32, w.decode_ufvk().unwrap())]);
    let decrypted = zcash_client_backend::decrypt_transaction(
        &Network::Regtest,
        None,
        Some(BlockHeight::from_u32(BIRTHDAY)),
        &tx,
        &keys,
    );
    let o = &decrypted.ironwood_outputs()[0];
    let outputs = [SentTransactionOutput::from_parts(
        o.index(),
        Recipient::InternalShielded {
            receiving_account: 0,
            external_address: None,
            note: Box::new(WalletNote::Orchard {
                note: o.note().0.clone(),
                pool: o.note().1,
            }),
        },
        Zatoshis::from_u64(30000).unwrap(),
        None,
    )];
    let sent = SentTransaction::new(
        &tx,
        std::time::UNIX_EPOCH.into(),
        BIRTHDAY.into(),
        0,
        &outputs,
        Zatoshis::from_u64(10000).unwrap(),
        &[],
    );
    w.store_transactions_to_be_sent(&[sent]).unwrap();
    let pending = w.pending_txs.clone();
    let id = to_hex(tx.txid().as_ref());
    let mut old: serde_json::Value = serde_json::from_slice(&w.to_snapshot().unwrap()).unwrap();
    old["txs"][&id]
        .as_object_mut()
        .unwrap()
        .remove("receiptTotalsRecorded");
    let mut cold = WebWallet::from_snapshot(&serde_json::to_vec(&old).unwrap()).unwrap();
    assert_eq!(cold.pending_txs, pending);
    assert_eq!(
        cold.balance().ironwood_pending,
        30000,
        "saved signed construction preserves its pool before confirmation"
    );
    assert_eq!(cold.balance().orchard_pending, 0);
    let block = cold.mined_raw_tx_block(&raw, 1).unwrap();
    cold.apply_compact_blocks_blob(&super::super::encode_delimited([block]))
        .unwrap();
    cold.recompute_pool_fields();
    let row = cold
        .history_matching(1, None, Some(&tx.txid().to_string()))
        .remove(0);
    assert_eq!((row.received_zat, row.received_note_count), (30000, 1));
    let reopened = WebWallet::from_snapshot(&cold.to_snapshot().unwrap()).unwrap();
    let row = reopened
        .history_matching(1, None, Some(&tx.txid().to_string()))
        .remove(0);
    assert_eq!((row.received_zat, row.received_note_count), (30000, 1));
    assert_eq!(reopened.pending_txs, pending);
}

#[cfg(all(feature = "native", feature = "transparent-pir"))]
#[test]
fn public_pir_spend_transfer_then_real_receipt_uses_independent_accounting() {
    use crate::transparent_pir::acquisition::Coverage;
    use crate::transparent_pir::{
        TransparentPirCheckpoint, TransparentPirRecord, TransparentPirScope,
    };
    use transparent_events::{ReceiveEvent, SpendEvent, TransparentEvent, Txid};
    use zcash_client_backend::proto::compact_formats::CompactTxIn;
    use zcash_primitives::transaction::{Authorized, Transaction, TransactionData};
    use zcash_protocol::consensus::{BlockHeight, BranchId};
    let mut decryptor = wallet(REGTEST_FAUCET_MNEMONIC);
    let raw = crate::web::shielded_memo_transaction(
        &decryptor,
        &decryptor,
        "independent receipt",
        30000,
        true,
    );
    let template = Transaction::read(&raw[..], BranchId::Nu6_3).unwrap();
    // One parsed transaction supplies both the real encrypted action and its
    // actual public input. Proof/signature bytes are inert; no consensus claim.
    let tx = TransactionData::<Authorized>::from_parts_v6(
        BranchId::Nu6_3,
        0,
        BlockHeight::from_u32(BIRTHDAY + 20),
        Some(transparent::bundle::Bundle {
            vin: vec![transparent::bundle::TxIn::from_parts(
                transparent::bundle::OutPoint::new([1; 32], 0),
                transparent::address::Script::default(),
                u32::MAX,
            )],
            vout: vec![],
            authorization: transparent::bundle::Authorized,
        }),
        None,
        None,
        template.ironwood_bundle().cloned(),
    )
    .freeze()
    .unwrap();
    let mut raw = Vec::new();
    tx.write(&mut raw).unwrap();
    let id = to_hex(tx.txid().as_ref());
    let mut block = decryptor.mined_raw_tx_block(&raw, 1).unwrap();
    // The scanner independently trial-decrypts the real note before its later
    // ingestion boundary is exercised in the target wallet.
    decryptor
        .apply_compact_blocks_blob(&super::super::encode_delimited([block.clone()]))
        .unwrap();
    decryptor.recompute_pool_fields();
    let note = decryptor
        .notes()
        .iter()
        .find(|n| n.txid == id)
        .unwrap()
        .clone();
    assert_eq!(note.value_zat, 30000);
    block.vtx[0].vin = vec![CompactTxIn {
        prevout_txid: vec![1; 32],
        prevout_index: 0,
    }];
    let mut w = wallet(REGTEST_FAUCET_MNEMONIC);
    w.set_scanned(
        BIRTHDAY + 2,
        WebWallet::make_prior(
            BIRTHDAY + 2,
            zcash_primitives::block::BlockHash([3; 32]),
            0,
            0,
            0,
        ),
    )
    .unwrap();
    for (offset, byte) in [(0, 1), (1, 2), (2, 3)] {
        w.block_hashes
            .insert(BIRTHDAY + offset, format!("{byte:02x}").repeat(32));
    }
    w.block_hashes.insert(BIRTHDAY - 1, "00".repeat(32));
    let scope: TransparentPirScope =
        serde_json::from_str(&w.begin_transparent_pir(&"ab".repeat(32)).unwrap()).unwrap();
    let script = to_hex(&w.public_transparent_scripts().unwrap()[0].0);
    let events = [
        TransparentEvent::Receive(ReceiveEvent {
            metadata: None,
            height: BIRTHDAY - 1,
            txid: Txid([1; 32]),
            transaction_index: 1,
            output_index: 0,
            value: 150000,
            coinbase: false,
        }),
        TransparentEvent::Spend(SpendEvent {
            metadata: None,
            height: BIRTHDAY,
            spending_txid: Txid(*tx.txid().as_ref()),
            transaction_index: 1,
            input_index: 0,
            spent_txid: Txid([1; 32]),
            spent_output_index: 0,
        }),
    ];
    let cp = TransparentPirCheckpoint {
        source_id: scope.source_id,
        generation: scope.generation,
        scope_id: scope.scope_id,
        anchor: scope.anchor,
        checkpoint_id: "cd".repeat(32),
        previous_checkpoint_id: None,
        covered_through: u64::from(BIRTHDAY + 2),
        complete: true,
        pending_pages: 0,
        unresolved_spends: 0,
        records: events
            .into_iter()
            .map(|e| TransparentPirRecord {
                script: script.clone(),
                event: to_hex(&e.to_bytes()),
                shard_id: 0,
                revision: "ef".repeat(32),
            })
            .collect(),
        coverage: scope
            .scripts
            .into_iter()
            .map(|s| Coverage {
                script: s.script,
                required_from: s.required_from,
                through: u64::from(BIRTHDAY + 2),
                revision: "ef".repeat(32),
            })
            .collect(),
        rewind_to: None,
        continuation: String::new(),
    };
    w.apply_transparent_pir_checkpoint(&serde_json::to_string(&cp).unwrap())
        .unwrap();
    w.acknowledge_transparent_pir_checkpoint(&cp.checkpoint_id)
        .unwrap();
    let mut blocks: Vec<_> = (0..3)
        .map(|i| CompactBlock {
            height: u64::from(BIRTHDAY + i),
            hash: vec![i as u8 + 1; 32],
            prev_hash: vec![i as u8; 32],
            vtx: vec![CompactTx {
                index: 0,
                txid: vec![100 + i as u8; 32],
                ..Default::default()
            }],
            ..Default::default()
        })
        .collect();
    blocks[0].vtx.push(block.vtx.remove(0));
    w.apply_transparent_blocks(&super::super::encode_delimited(blocks))
        .unwrap();
    assert_eq!(
        (w.txs()[&id].spent_zat, w.txs()[&id].spent_notes),
        (150000, 1)
    );
    assert_eq!(
        (w.txs()[&id].pir_spent_zat, w.txs()[&id].pir_spent_notes),
        (0, 0)
    );
    assert!(w.pending_txs.is_empty());
    // This is an ingestion-boundary test, not a claim that normal scheduling
    // scans transparent blocks before shielded blocks at a new height. The
    // public range above is checked against the target's accepted saved headers.
    w.push_note(note.clone());
    w.recompute_pool_fields();
    w.push_note(note);
    let assert_history = |wallet: &WebWallet| {
        let row = wallet
            .history_matching(1, None, Some(&tx.txid().to_string()))
            .remove(0);
        assert_eq!((row.received_zat, row.received_note_count), (30000, 1));
        assert_eq!((row.spent_zat, row.sent_note_count), (150000, 1));
        assert_eq!(row.account_delta_zat, -120000);
    };
    assert_history(&w);
    assert_history(&WebWallet::from_snapshot(&w.to_snapshot().unwrap()).unwrap());
}

#[test]
fn deferred_output_limit_is_eight() {
    use zcash_client_backend::proto::compact_formats::{
        CompactBlock, CompactOrchardAction, CompactTx,
    };
    assert_eq!(super::deferred_scan::DEFERRED_OUTPUT_LIMIT, 8);
    assert_eq!(super::deferred_scan::DEFERRED_DECRYPT_CHUNK, 32);
    let mut tx = CompactTx::default();
    tx.actions.resize(
        super::deferred_scan::DEFERRED_OUTPUT_LIMIT,
        CompactOrchardAction::default(),
    );
    let mut block = CompactBlock::default();
    block.vtx.push(tx);
    assert!(!super::deferred_scan::block_should_defer(&block));
    block.vtx[0].actions.push(CompactOrchardAction::default());
    assert!(super::deferred_scan::block_should_defer(&block));
}

fn rho_bytes(tag: u8) -> [u8; 32] {
    let mut bytes = [0u8; 32];
    bytes[0] = tag;
    bytes
}

fn deferred_pair() -> [CompactBlock; 2] {
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let stranger =
        wallet("legal winner thank year wave sausage worth useful legal winner thank yellow");
    let (first, spent) = action(&owner, 50_000, rho_bytes(1), false);
    let (second, _) = action(&owner, 30_000, rho_bytes(2), false);
    // Orchard recovers an output's rho from that action's revealed nullifier.
    // This note spends the 50_000 note, so its rho is that nullifier.
    let (received, _) = action(&owner, 15_000, spent, false);
    let mut actions = vec![received];
    for i in 0..super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&stranger, 1_000, rho_bytes(10 + i as u8), false).0);
    }
    let hash1 = {
        let mut hash = [0u8; 32];
        hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
        hash
    };
    let hash2 = {
        let mut hash = [0u8; 32];
        hash[..4].copy_from_slice(&(BIRTHDAY + 1).to_le_bytes());
        hash
    };
    let tx1 = [0x11u8; 32];
    let tx2 = [0x22u8; 32];
    let first_block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: hash1.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: tx1.to_vec(),
            actions: vec![first, second],
            ..Default::default()
        }],
        ..Default::default()
    };
    let second_block = CompactBlock {
        height: u64::from(BIRTHDAY + 1),
        hash: hash2.to_vec(),
        prev_hash: hash1.to_vec(),
        time: BIRTHDAY + 1,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: tx2.to_vec(),
            actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    [first_block, second_block]
}

fn apply_deferred_pair(wallet: &mut WebWallet, blocks: &[CompactBlock; 2], mode: u8) {
    match mode {
        0 => {
            let mut first = blocks[0].clone();
            crate::scan::ensure_compact_chain_metadata(std::slice::from_mut(&mut first), 0, 0, 0);
            wallet.apply_compact_block(&first.encode_to_vec()).unwrap();
            wallet
                .apply_compact_block(&blocks[1].encode_to_vec())
                .unwrap();
        }
        1 => {
            for block in blocks {
                wallet
                    .apply_compact_blocks_blob(&super::super::encode_delimited([block.clone()]))
                    .unwrap();
            }
        }
        _ => {
            wallet
                .apply_compact_blocks_blob(&super::super::encode_delimited(blocks.clone()))
                .unwrap();
        }
    }
}

fn orchard_spendable(wallet: &WebWallet) -> Vec<u64> {
    use zcash_client_backend::data_api::wallet::input_selection::{LockFilter, LockedInputPolicy};
    use zcash_client_backend::data_api::wallet::TargetHeight;
    use zcash_client_backend::data_api::{InputSource, MaxSpendMode, TargetValue};
    use zcash_protocol::ShieldedPool;
    let policy = LockedInputPolicy::Exclude;
    let notes = wallet
        .select_spendable_notes(
            super::super::write::ACCOUNT,
            TargetValue::AllFunds(MaxSpendMode::MaxSpendable),
            &[ShieldedPool::Orchard],
            TargetHeight::from(wallet.scanned_height().saturating_add(100)),
            crate::confirmations_policy(Network::Regtest),
            &[],
            LockFilter::Policy(&policy),
        )
        .unwrap();
    let mut values: Vec<u64> = notes
        .orchard()
        .iter()
        .map(|note| note.note().value().inner())
        .collect();
    values.sort_unstable();
    values
}

fn note_is_spendable(wallet: &WebWallet, txid: [u8; 32], index: u32) -> bool {
    use zcash_client_backend::data_api::wallet::input_selection::{LockFilter, LockedInputPolicy};
    use zcash_client_backend::data_api::wallet::TargetHeight;
    use zcash_client_backend::data_api::InputSource;
    use zcash_protocol::{ShieldedPool, TxId};
    let policy = LockedInputPolicy::Exclude;
    wallet
        .get_spendable_note(
            &TxId::from_bytes(txid),
            ShieldedPool::Orchard,
            index,
            TargetHeight::from(wallet.scanned_height().saturating_add(100)),
            LockFilter::Policy(&policy),
        )
        .unwrap()
        .is_some()
}

fn orchard_note(wallet: &WebWallet, value: u64) -> (u64, String, bool) {
    let note = wallet
        .spend_notes
        .iter()
        .find(|note| note.pool == "orchard" && note.value_zat == value)
        .unwrap();
    (note.position, note.nf.clone(), note.spent)
}

fn orchard_tree_size(wallet: &WebWallet) -> u64 {
    let value: serde_json::Value = serde_json::from_slice(&wallet.to_snapshot().unwrap()).unwrap();
    value["orchardNext"].as_u64().unwrap()
}

fn orchard_leaf(wallet: &WebWallet, position: u64) -> (Option<[u8; 32]>, u8) {
    let leaf = wallet
        .orchard_leaves
        .iter()
        .find(|leaf| leaf.position == position)
        .unwrap();
    (leaf.hash.as_bytes(), leaf.kind)
}

#[test]
fn deferred_trial_decrypt_matches_immediate_and_fail_closes() {
    let blocks = deferred_pair();
    let tx1 = [0x11u8; 32];
    let tx2 = [0x22u8; 32];
    let mut immediate = wallet(REGTEST_FAUCET_MNEMONIC);
    apply_deferred_pair(&mut immediate, &blocks, 2);
    assert!(!immediate.balance().verification_pending);
    assert!(immediate.deferred.is_empty());
    assert_eq!(orchard_tree_size(&immediate), 11);
    assert_eq!(orchard_spendable(&immediate), vec![15_000, 30_000]);
    assert!(note_is_spendable(&immediate, tx2, 0));
    assert!(orchard_note(&immediate, 50_000).2);

    for mode in [0u8, 1, 2] {
        let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
        deferred.set_defer_large_outputs(true);
        apply_deferred_pair(&mut deferred, &blocks, mode);
        assert!(
            deferred.balance().verification_pending,
            "mode {mode} queued {}",
            deferred.deferred_output_count()
        );
        assert_eq!(
            deferred.wallet_summary("test")["balance"]["verificationPending"],
            serde_json::json!(true)
        );
        let queued_snap: serde_json::Value =
            serde_json::from_slice(&deferred.to_snapshot().unwrap()).unwrap();
        assert_eq!(queued_snap["version"], 5);
        let mut readable_v4 = queued_snap.clone();
        readable_v4["version"] = serde_json::json!(4);
        let loaded_v4 =
            WebWallet::from_snapshot(&serde_json::to_vec(&readable_v4).unwrap()).unwrap();
        assert_eq!(loaded_v4.deferred.len(), 9);
        assert_eq!(deferred.deferred_output_count(), 9);
        assert!(deferred
            .deferred
            .iter()
            .all(|item| item.txid == to_hex(&tx2)));
        assert_eq!(orchard_tree_size(&deferred), orchard_tree_size(&immediate));
        assert_eq!(orchard_leaf(&deferred, 2), orchard_leaf(&immediate, 2));
        assert_eq!(orchard_leaf(&deferred, 2).1, 1);
        assert_eq!(
            orchard_note(&deferred, 50_000),
            orchard_note(&immediate, 50_000)
        );
        assert_eq!(
            orchard_note(&deferred, 30_000),
            orchard_note(&immediate, 30_000)
        );
        assert!(deferred
            .spend_notes
            .iter()
            .all(|note| note.value_zat != 15_000));
        let pending = deferred.balance();
        assert_eq!(pending.orchard_available, 30_000);
        assert_eq!(pending.orchard_pending, 0);
        assert_eq!(orchard_spendable(&deferred), vec![30_000]);
        assert!(note_is_spendable(&deferred, tx1, 1));
        assert!(!note_is_spendable(&deferred, tx2, 0));

        let mut corrupt = WebWallet::from_snapshot(&deferred.to_snapshot().unwrap()).unwrap();
        corrupt.deferred[0].ciphertext = "abcd".into();
        let err = corrupt.decrypt_deferred(1).unwrap_err().to_string();
        assert_eq!(err, "deferred output");
        assert_eq!(corrupt.deferred.len(), 9);
        assert!(corrupt
            .spend_notes
            .iter()
            .all(|note| note.value_zat != 15_000));

        assert_eq!(deferred.decrypt_deferred(1).unwrap(), 1);
        assert_eq!(deferred.deferred.len(), 8);
        assert_eq!(deferred.txs()[&to_hex(&tx2)].block_time, Some(BIRTHDAY + 1));
        assert_eq!(orchard_note(&deferred, 15_000).0, 2);
        assert!(!note_is_spendable(&deferred, tx2, 0));
        assert_eq!(orchard_spendable(&deferred), vec![30_000]);
        let partial = deferred.balance();
        assert_eq!(partial.orchard_available, 30_000);
        assert_eq!(partial.orchard_pending, 15_000);
        assert!(partial.verification_pending);
        assert_eq!(orchard_tree_size(&deferred), 11);
        let raw = deferred.to_snapshot().unwrap();
        let text = String::from_utf8(raw.clone()).unwrap();
        let partial_snap: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(partial_snap["verificationPending"], true);
        assert_eq!(partial_snap["orchardAvailable"], 30_000);
        assert_eq!(partial_snap["totalPending"], partial.total_pending);
        assert!(text.find("\"verificationPending\"").unwrap() < text.find("\"notes\"").unwrap());
        let bytes = deferred.to_binary_snapshot().unwrap();
        assert!(bytes.starts_with(b"ZSTKCBR1"));
        let preview_len = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
        let preview: serde_json::Value =
            serde_json::from_slice(&bytes[12..12 + preview_len]).unwrap();
        assert_eq!(preview["verificationPending"], true);
        assert_eq!(preview["orchardAvailable"], 30_000);
        assert_eq!(preview["totalPending"], partial.total_pending);
        assert!(preview.get("notes").is_none());

        let mut restored = WebWallet::from_snapshot(&deferred.to_snapshot().unwrap()).unwrap();
        let mut binary = WebWallet::from_snapshot(&deferred.to_binary_snapshot().unwrap()).unwrap();
        for saved in [&restored, &binary] {
            assert!(!saved.defer_large_outputs);
            assert_eq!(saved.deferred.len(), 8);
            assert!(saved.balance().verification_pending);
            assert_eq!(orchard_spendable(saved), vec![30_000]);
            assert!(orchard_note(saved, 50_000).2);
        }
        assert_eq!(restored.decrypt_deferred(8).unwrap(), 0);
        assert_eq!(binary.decrypt_deferred(8).unwrap(), 0);
        assert_eq!(
            orchard_note(&restored, 15_000),
            orchard_note(&immediate, 15_000)
        );
        assert_eq!(orchard_leaf(&binary, 2), orchard_leaf(&immediate, 2));
        assert_eq!(orchard_spendable(&restored), vec![15_000, 30_000]);
        assert!(!restored.balance().verification_pending);
        assert_eq!(orchard_tree_size(&restored), 11);

        assert_eq!(deferred.decrypt_deferred(0).unwrap(), 0);
        assert_eq!(deferred.deferred.len(), 8);
        assert_eq!(deferred.decrypt_deferred(32).unwrap(), 0);
        assert!(deferred.deferred.is_empty());
        assert_eq!(
            orchard_note(&deferred, 15_000),
            orchard_note(&immediate, 15_000)
        );
        assert_eq!(orchard_leaf(&deferred, 2), orchard_leaf(&immediate, 2));
        assert_eq!(orchard_spendable(&deferred), vec![15_000, 30_000]);
        assert!(note_is_spendable(&deferred, tx2, 0));
        let done = deferred.balance();
        assert_eq!(done.orchard_available, 45_000);
        assert_eq!(done.total_available, 45_000);
        assert!(!done.verification_pending);
        assert_eq!(
            deferred.wallet_summary("test")["balance"]["verificationPending"],
            serde_json::json!(false)
        );
        let drained_snap: serde_json::Value =
            serde_json::from_slice(&deferred.to_snapshot().unwrap()).unwrap();
        assert_eq!(drained_snap["version"], 4);
        assert_eq!(orchard_leaf(&deferred, 2).1 & 1, 1);
        let final_pos = orchard_tree_size(&deferred) - 1;
        let final_kind = orchard_leaf(&deferred, final_pos).1;
        assert_eq!(final_kind & 1, 0);
        assert_eq!(final_kind & 2, 2);
        for pos in 3..final_pos {
            assert_eq!(orchard_leaf(&deferred, pos).1 & 1, 0, "position {pos}");
        }
        assert_eq!(orchard_tree_size(&deferred), 11);

        let mut rewound = wallet(REGTEST_FAUCET_MNEMONIC);
        rewound.set_defer_large_outputs(true);
        apply_deferred_pair(&mut rewound, &blocks, mode);
        assert_eq!(rewound.decrypt_deferred(1).unwrap(), 1);
        rewound.rewind_to_height(BIRTHDAY).unwrap();
        assert!(rewound.deferred.is_empty());
        assert_eq!(rewound.scanned_height(), BIRTHDAY);
        assert!(rewound
            .spend_notes
            .iter()
            .all(|note| note.value_zat != 15_000));
        assert!(!orchard_note(&rewound, 50_000).2);
        assert!(!rewound.balance().verification_pending);
        assert_eq!(orchard_spendable(&rewound), vec![30_000, 50_000]);
    }
}

fn received_note_nullifier() -> [u8; 32] {
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let (_, spent) = action(&owner, 50_000, rho_bytes(1), false);
    action(&owner, 15_000, spent, false).1
}

fn apply_blocks(wallet: &mut WebWallet, blocks: &[CompactBlock], mode: u8) {
    match mode {
        0 => {
            let mut first = blocks[0].clone();
            crate::scan::ensure_compact_chain_metadata(std::slice::from_mut(&mut first), 0, 0, 0);
            wallet.apply_compact_block(&first.encode_to_vec()).unwrap();
            for block in &blocks[1..] {
                wallet.apply_compact_block(&block.encode_to_vec()).unwrap();
            }
        }
        1 => {
            for block in blocks {
                wallet
                    .apply_compact_blocks_blob(&super::super::encode_delimited([block.clone()]))
                    .unwrap();
            }
        }
        _ => {
            wallet
                .apply_compact_blocks_blob(&super::super::encode_delimited(blocks.to_vec()))
                .unwrap();
        }
    }
}

/// A spend mined after a deferred receipt has to mark that note spent once it
/// is decrypted. Draining only after the tip used to insert it as spendable.
#[test]
fn deferred_note_spent_in_a_later_block_stays_spent() {
    let pair = deferred_pair();
    let spend = {
        let stranger =
            wallet("legal winner thank year wave sausage worth useful legal winner thank yellow");
        let (spent_action, _) = action(&stranger, 1_000, received_note_nullifier(), false);
        let mut hash = [0u8; 32];
        hash[..4].copy_from_slice(&(BIRTHDAY + 2).to_le_bytes());
        CompactBlock {
            height: u64::from(BIRTHDAY + 2),
            hash: hash.to_vec(),
            prev_hash: pair[1].hash.clone(),
            time: BIRTHDAY + 2,
            chain_metadata: None,
            vtx: vec![CompactTx {
                index: 1,
                txid: vec![0x44; 32],
                actions: vec![spent_action],
                ..Default::default()
            }],
            ..Default::default()
        }
    };
    let blocks = [pair[0].clone(), pair[1].clone(), spend];
    let mut immediate = wallet(REGTEST_FAUCET_MNEMONIC);
    apply_blocks(&mut immediate, &blocks, 2);
    assert!(orchard_note(&immediate, 15_000).2);
    assert_eq!(orchard_spendable(&immediate), vec![30_000]);

    for mode in [0u8, 1, 2] {
        let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
        deferred.set_defer_large_outputs(true);
        apply_blocks(&mut deferred, &blocks, mode);
        assert!(deferred.deferred.is_empty());
        assert!(!deferred.balance().verification_pending);
        assert!(orchard_note(&deferred, 15_000).2);
        assert_eq!(
            orchard_note(&deferred, 15_000).1,
            orchard_note(&immediate, 15_000).1
        );
        assert_eq!(orchard_spendable(&deferred), vec![30_000]);
        assert!(!note_is_spendable(&deferred, [0x22; 32], 0));
        assert_eq!(deferred.balance().orchard_available, 30_000);
        assert_eq!(orchard_tree_size(&deferred), orchard_tree_size(&immediate));
        let restored = WebWallet::from_snapshot(&deferred.to_snapshot().unwrap()).unwrap();
        assert!(restored.deferred.is_empty());
        assert!(orchard_note(&restored, 15_000).2);
        assert_eq!(orchard_spendable(&restored), vec![30_000]);
    }
}

#[test]
fn reset_scan_drops_the_deferred_queue() {
    let blocks = deferred_pair();
    let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
    deferred.set_defer_large_outputs(true);
    apply_deferred_pair(&mut deferred, &blocks, 2);
    assert_eq!(deferred.deferred_output_count(), 9);
    deferred.reset_scan();
    assert_eq!(deferred.deferred_output_count(), 0);
    assert_eq!(deferred.scanned_height(), BIRTHDAY - 1);
    let restored = WebWallet::from_snapshot(&deferred.to_snapshot().unwrap()).unwrap();
    assert!(restored.deferred.is_empty());
    apply_deferred_pair(&mut deferred, &blocks, 0);
    assert_eq!(deferred.deferred_output_count(), 9);
    assert_eq!(deferred.decrypt_deferred(32).unwrap(), 1);
    assert!(deferred.history_totals_stale());
    deferred.refresh_history_totals();
    assert!(!deferred.history_totals_stale());
    assert!(deferred.deferred.is_empty());
    assert_eq!(
        deferred
            .spend_notes
            .iter()
            .filter(|note| note.value_zat == 15_000)
            .count(),
        1
    );
}

#[test]
fn truncated_deferred_ciphertext_does_not_advance_the_scan() {
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(20 + i as u8), false).0);
    }
    actions[3].ciphertext.truncate(8);
    let mut hash = [0u8; 32];
    hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x33; 32],
            actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
    // The note cursor is a seeded frontier. Missing metadata still defers,
    // and the bad ciphertext has to fail inside that path.
    deferred.set_trees_ready(true);
    deferred.set_defer_large_outputs(true);
    let err = deferred
        .apply_compact_block(&block.encode_to_vec())
        .unwrap_err()
        .to_string();
    assert!(err.contains("compact output"));
    assert!(!err.contains(&to_hex(&block.vtx[0].actions[3].ciphertext)));
    assert_eq!(deferred.scanned_height(), BIRTHDAY - 1);
    assert!(deferred.deferred.is_empty());
    assert!(deferred.orchard_leaves.is_empty());
    assert!(deferred.to_snapshot().is_err());
}

#[test]
fn malformed_deferred_spend_does_not_advance_the_scan() {
    use zcash_client_backend::proto::compact_formats::{
        CompactBlock, CompactSaplingSpend, CompactTx,
    };
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(40 + i as u8), false).0);
    }
    let mut hash = [0u8; 32];
    hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let mut block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x55; 32],
            actions,
            spends: vec![CompactSaplingSpend { nf: vec![1, 2, 3] }],
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
    deferred.set_trees_ready(true);
    deferred.set_defer_large_outputs(true);
    let err = deferred
        .apply_compact_block(&block.encode_to_vec())
        .unwrap_err()
        .to_string();
    assert!(err.contains("compact output"), "{err}");
    assert_eq!(deferred.scanned_height(), BIRTHDAY - 1);
    assert!(deferred.deferred.is_empty());
    assert!(deferred.orchard_leaves.is_empty());
    assert!(deferred.sapling_leaves.is_empty());

    block.vtx[0].spends.clear();
    block.vtx[0].txid = vec![0x66; 16];
    let mut short_id = wallet(REGTEST_FAUCET_MNEMONIC);
    short_id.set_trees_ready(true);
    short_id.set_defer_large_outputs(true);
    let err = short_id
        .apply_compact_block(&block.encode_to_vec())
        .unwrap_err()
        .to_string();
    assert!(err.contains("compact output"), "{err}");
    assert_eq!(short_id.scanned_height(), BIRTHDAY - 1);
    assert!(short_id.deferred.is_empty());
    assert!(short_id.orchard_leaves.is_empty());
}

#[test]
fn deferred_block_rejects_a_malformed_neighbor_spend() {
    use zcash_client_backend::proto::compact_formats::{
        CompactBlock, CompactSaplingSpend, CompactTx,
    };
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(50 + i as u8), false).0);
    }
    let mut hash = [0u8; 32];
    hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![
            CompactTx {
                index: 0,
                txid: vec![0x44; 32],
                spends: vec![CompactSaplingSpend { nf: vec![1, 2, 3] }],
                ..Default::default()
            },
            CompactTx {
                index: 1,
                txid: vec![0x55; 32],
                actions,
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
    deferred.set_trees_ready(true);
    deferred.set_defer_large_outputs(true);
    let err = deferred
        .apply_compact_block(&block.encode_to_vec())
        .unwrap_err()
        .to_string();
    assert!(err.contains("compact output"), "{err}");
    assert_eq!(deferred.scanned_height(), BIRTHDAY - 1);
    assert!(deferred.deferred.is_empty());
    assert!(deferred.orchard_leaves.is_empty());
    assert!(deferred.sapling_leaves.is_empty());
}

#[test]
fn deferred_block_keeps_an_ordinary_receipt_time() {
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let stranger =
        wallet("legal winner thank year wave sausage worth useful legal winner thank yellow");
    let (small, _) = action(&owner, 4_000, rho_bytes(7), false);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&stranger, 1_000, rho_bytes(80 + i as u8), false).0);
    }
    let mut hash = [0u8; 32];
    hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let small_txid = vec![0x77; 32];
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: hash.to_vec(),
        prev_hash: vec![0; 32],
        time: 1_700_000_321,
        chain_metadata: None,
        vtx: vec![
            CompactTx {
                index: 0,
                txid: small_txid.clone(),
                actions: vec![small],
                ..Default::default()
            },
            CompactTx {
                index: 1,
                txid: vec![0x88; 32],
                actions,
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
    deferred.set_defer_large_outputs(true);
    deferred
        .apply_compact_blocks_blob(&super::super::encode_delimited([block]))
        .unwrap();
    assert_eq!(
        deferred.txs()[&to_hex(&small_txid)].block_time,
        Some(1_700_000_321)
    );
}

#[test]
fn deferred_block_requires_the_note_cursors() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(90 + i as u8), false).0);
    }
    let count = u32::try_from(actions.len()).unwrap();
    let mut hash = [0u8; 32];
    hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let mismatched_block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x99; 32],
            actions: actions.clone(),
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut mismatched = wallet(REGTEST_FAUCET_MNEMONIC);
    assert!(mismatched.prior.is_none());
    mismatched.set_append_cursors(0, 4, 0);
    mismatched.set_trees_ready(true);
    mismatched.set_defer_large_outputs(true);
    let err = mismatched
        .apply_compact_block(&mismatched_block.encode_to_vec())
        .unwrap_err()
        .to_string();
    assert!(err.contains("compact block tree size"), "{err}");
    assert_eq!(mismatched.scanned_height(), BIRTHDAY - 1);
    assert!(mismatched.deferred.is_empty());
    assert_eq!(mismatched.append_cursors().1, 4);
    assert!(mismatched.orchard_leaves.is_empty());

    let mut matched_block = mismatched_block;
    matched_block.chain_metadata = Some(ChainMetadata {
        sapling_commitment_tree_size: 0,
        orchard_commitment_tree_size: 4 + count,
        ironwood_commitment_tree_size: 0,
    });
    let mut matched = wallet(REGTEST_FAUCET_MNEMONIC);
    assert!(matched.prior.is_none());
    matched.set_append_cursors(0, 4, 0);
    matched.set_trees_ready(true);
    matched.set_defer_large_outputs(true);
    matched
        .apply_compact_block(&matched_block.encode_to_vec())
        .unwrap();
    assert_eq!(matched.deferred.len(), actions.len());
    assert_eq!(matched.deferred.front().unwrap().position, 4);
    assert_eq!(matched.append_cursors().1, u64::from(4 + count));
}

#[test]
fn deferred_history_without_a_frontier_stays_on_the_immediate_path() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(i as u8), false).0);
    }
    let count = u32::try_from(actions.len()).unwrap();
    let mut hash = [0u8; 32];
    hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: 50_000 + count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x41; 32],
            actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut history = wallet(REGTEST_FAUCET_MNEMONIC);
    assert!(!history.trees_ready());
    history.set_defer_large_outputs(true);
    assert!(!history.should_defer_block(&block));
    history.apply_compact_block(&block.encode_to_vec()).unwrap();
    assert!(history.deferred.is_empty());
    assert_eq!(history.scanned_height(), BIRTHDAY);
}

#[test]
fn deferred_history_batch_stays_on_the_immediate_path() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let first_actions = vec![action(&owner, 2_000, rho_bytes(1), false).0];
    let mut second_actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        second_actions.push(action(&owner, 3_000, rho_bytes(10 + i as u8), false).0);
    }
    let first_count = u32::try_from(first_actions.len()).unwrap();
    let second_count = u32::try_from(second_actions.len()).unwrap();
    let chain_base = 50_000;
    let mut first_hash = [0u8; 32];
    first_hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let mut second_hash = [0u8; 32];
    second_hash[..4].copy_from_slice(&(BIRTHDAY + 1).to_le_bytes());
    let first = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: first_hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: chain_base + first_count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x61; 32],
            actions: first_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let second = CompactBlock {
        height: u64::from(BIRTHDAY + 1),
        hash: second_hash.to_vec(),
        prev_hash: first_hash.to_vec(),
        time: BIRTHDAY + 1,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: chain_base + first_count + second_count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x62; 32],
            actions: second_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut history = wallet(REGTEST_FAUCET_MNEMONIC);
    assert!(!history.trees_ready());
    history.set_defer_large_outputs(true);
    history
        .apply_compact_blocks_blob(&super::super::encode_delimited([first, second]))
        .unwrap();
    assert!(history.deferred.is_empty());
    assert_eq!(history.scanned_height(), BIRTHDAY + 1);
    assert_eq!(history.notes().len(), (first_count + second_count) as usize);
    assert_eq!(
        history.append_cursors().1,
        u64::from(first_count + second_count)
    );
}

#[test]
fn deferred_history_block_without_metadata_stays_immediate() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut first_actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        first_actions.push(action(&owner, 2_000, rho_bytes(i as u8), false).0);
    }
    let mut second_actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        second_actions.push(action(&owner, 3_000, rho_bytes(40 + i as u8), false).0);
    }
    let first_count = u32::try_from(first_actions.len()).unwrap();
    let second_count = u32::try_from(second_actions.len()).unwrap();
    let mut first_hash = [0u8; 32];
    first_hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let mut second_hash = [0u8; 32];
    second_hash[..4].copy_from_slice(&(BIRTHDAY + 1).to_le_bytes());
    let first = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: first_hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: 50_000 + first_count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x71; 32],
            actions: first_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let second = CompactBlock {
        height: u64::from(BIRTHDAY + 1),
        hash: second_hash.to_vec(),
        prev_hash: first_hash.to_vec(),
        time: BIRTHDAY + 1,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x72; 32],
            actions: second_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut history = wallet(REGTEST_FAUCET_MNEMONIC);
    history.set_defer_large_outputs(true);
    history.apply_compact_block(&first.encode_to_vec()).unwrap();
    let prior = history.prior.as_ref().unwrap().orchard_tree_size;
    assert!(u64::from(prior) > history.append_cursors().1);
    assert!(!history.should_defer_block(&second));
    history
        .apply_compact_block(&second.encode_to_vec())
        .unwrap();
    assert!(history.deferred.is_empty());
    assert_eq!(history.scanned_height(), BIRTHDAY + 1);
    assert_eq!(history.notes().len(), (first_count + second_count) as usize);
}

#[test]
fn metadata_less_history_block_is_not_deferred() {
    use zcash_client_backend::proto::compact_formats::{CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(i as u8), false).0);
    }
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: vec![0x51; 32],
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x52; 32],
            actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut history = wallet(REGTEST_FAUCET_MNEMONIC);
    assert!(history.prior.is_none());
    assert!(!history.trees_ready());
    history.set_defer_large_outputs(true);
    assert!(!history.should_defer_block(&block));
    let err = history
        .apply_compact_block(&block.encode_to_vec())
        .unwrap_err()
        .to_string();
    assert!(err.contains("note commitment tree size"), "{err}");
    assert!(history.deferred.is_empty());
    assert_eq!(history.scanned_height(), BIRTHDAY - 1);

    let mut batch = wallet(REGTEST_FAUCET_MNEMONIC);
    batch.set_defer_large_outputs(true);
    batch
        .apply_compact_blocks_blob(&super::super::encode_delimited([block]))
        .unwrap();
    assert!(batch.deferred.is_empty());
    assert_eq!(batch.scanned_height(), BIRTHDAY);
    assert!(!batch.notes().is_empty());
}

#[test]
fn metadata_less_seeded_frontier_still_defers() {
    use zcash_client_backend::proto::compact_formats::{CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(20 + i as u8), false).0);
    }
    let count = actions.len();
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: vec![0x53; 32],
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x54; 32],
            actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut seeded = wallet(REGTEST_FAUCET_MNEMONIC);
    assert!(seeded.prior.is_none());
    seeded.set_append_cursors(0, 4, 0);
    seeded.set_trees_ready(true);
    seeded.set_defer_large_outputs(true);
    assert!(seeded.should_defer_block(&block));
    seeded.apply_compact_block(&block.encode_to_vec()).unwrap();
    assert_eq!(seeded.deferred.len(), count);
    assert_eq!(seeded.deferred.front().unwrap().position, 4);
}

#[test]
fn metadata_less_ironwood_keeps_enhance_candidates() {
    use zcash_client_backend::proto::compact_formats::{CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(30 + i as u8), true).0);
    }
    let count = actions.len();
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: vec![0x55; 32],
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x56; 32],
            ironwood_actions: actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut seeded = wallet(REGTEST_FAUCET_MNEMONIC);
    seeded.set_append_cursors(0, 0, 10);
    seeded.set_trees_ready(true);
    seeded.set_defer_large_outputs(true);
    seeded.apply_compact_block(&block.encode_to_vec()).unwrap();
    assert_eq!(seeded.deferred.len(), count);
    assert_eq!(seeded.private_enhance.len(), count);
    assert_eq!(seeded.private_enhance[0].position(), 10);
    assert_eq!(
        seeded.private_enhance.last().unwrap().position(),
        10 + count as u64 - 1
    );
}

#[test]
fn known_mempool_value_stays_pending_until_the_queued_note_exists() {
    let blocks = deferred_pair();
    let tx2 = [0x22u8; 32];
    let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
    deferred.set_defer_large_outputs(true);
    apply_deferred_pair(&mut deferred, &blocks, 0);
    let txid = to_hex(&tx2);
    {
        // The compact block marks a mempool receipt mined before trial
        // decryption creates its note row. The known amount has to stay pending.
        let agg = deferred.track_tx(&txid);
        agg.received_zat = 15_000;
        agg.orchard_received = 15_000;
        agg.mined_height = Some(BIRTHDAY + 1);
        // The mempool receipt already recorded this value. Trial decryption
        // must not add the same note on top of it.
        agg.receipt_totals_recorded = true;
    }
    assert!(deferred
        .spend_notes
        .iter()
        .all(|note| note.value_zat != 15_000));
    let waiting = deferred.balance();
    assert!(waiting.verification_pending);
    assert_eq!(waiting.orchard_available, 30_000);
    assert_eq!(waiting.orchard_pending, 15_000);
    assert_eq!(deferred.decrypt_deferred(1).unwrap(), 1);
    let partial = deferred.balance();
    assert_eq!(partial.orchard_available, 30_000);
    assert_eq!(partial.orchard_pending, 15_000);
    assert!(partial.verification_pending);
}

#[test]
fn known_mempool_remainder_stays_pending_after_the_first_note() {
    let blocks = deferred_pair();
    let tx2 = [0x22u8; 32];
    let txid = to_hex(&tx2);
    let mut classified = wallet(REGTEST_FAUCET_MNEMONIC);
    classified.set_defer_large_outputs(true);
    apply_deferred_pair(&mut classified, &blocks, 0);
    {
        let agg = classified.track_tx(&txid);
        agg.received_zat = 25_000;
        agg.orchard_received = 25_000;
        agg.mined_height = Some(BIRTHDAY + 1);
        agg.receipt_totals_recorded = true;
    }
    let waiting = classified.balance();
    assert_eq!(waiting.orchard_available, 30_000);
    assert_eq!(waiting.orchard_pending, 25_000);
    assert_eq!(classified.decrypt_deferred(1).unwrap(), 1);
    assert_eq!(
        classified
            .notes()
            .iter()
            .filter(|note| note.txid == txid && !note.spent)
            .map(|note| note.value_zat)
            .sum::<u64>(),
        15_000
    );
    let partial = classified.balance();
    assert_eq!(partial.orchard_available, 30_000);
    // 15_000 is already in the note row. The other 10_000 is still queued.
    assert_eq!(partial.orchard_pending, 25_000);
    assert!(partial.verification_pending);
    for note in classified.notes_mut() {
        if note.txid == txid {
            note.spent = true;
        }
    }
    assert_eq!(classified.balance().orchard_pending, 10_000);

    // A snapshot that only stored `received_zat` still treats the unclassified
    // amount as Orchard, and that amount is combined before the note subtracts.
    let mut unclassified = wallet(REGTEST_FAUCET_MNEMONIC);
    unclassified.set_defer_large_outputs(true);
    apply_deferred_pair(&mut unclassified, &blocks, 0);
    {
        let agg = unclassified.track_tx(&txid);
        agg.received_zat = 25_000;
        agg.mined_height = Some(BIRTHDAY + 1);
        agg.receipt_totals_recorded = true;
    }
    assert_eq!(unclassified.decrypt_deferred(1).unwrap(), 1);
    let partial = unclassified.balance();
    assert_eq!(partial.orchard_available, 30_000);
    assert_eq!(partial.orchard_pending, 25_000);
    assert!(partial.verification_pending);
}

#[test]
fn spend_ready_excludes_a_note_whose_transaction_is_still_queued() {
    use super::super::store::{DeferredOutput, StoredNote};
    let mut w = wallet(REGTEST_FAUCET_MNEMONIC);
    w.set_trees_ready(true);
    let queued_txid = "ab".repeat(32);
    let clear_txid = "cd".repeat(32);
    let note = |txid: String, id: u32| StoredNote {
        id,
        pool: "orchard".into(),
        txid,
        output_index: 0,
        position: u64::from(id),
        mined_height: BIRTHDAY,
        scope: 0,
        recipient: String::new(),
        value_zat: 50_000,
        rho: String::new(),
        rseed: String::new(),
        version: 2,
        nf: format!("{id:02x}"),
        is_change: false,
        spent: false,
        spent_in: None,
    };
    w.spend_notes.push(note(queued_txid.clone(), 1));
    w.deferred.push_back(DeferredOutput {
        pool: "orchard".into(),
        height: BIRTHDAY,
        txid: queued_txid,
        index: 1,
        position: 2,
        commitment: String::new(),
        ephemeral_key: String::new(),
        ciphertext: String::new(),
        nullifier: String::new(),
        block_time: 1,
    });
    assert_eq!(w.wallet_summary("wasm")["spendReady"], false);
    w.spend_notes.push(note(clear_txid, 2));
    assert_eq!(w.wallet_summary("wasm")["spendReady"], true);
}

fn tracked(pool: &str, txid: &str, value: u64) -> super::super::store::TrackedNote {
    super::super::store::TrackedNote {
        pool: pool.into(),
        txid: txid.into(),
        output_index: 0,
        value_zat: value,
        nf: "aa".into(),
        is_change: false,
        spent: false,
        spent_in: None,
        spent_height: None,
        mined_height: BIRTHDAY + 1,
        diversifier: None,
    }
}

#[test]
fn partial_shielded_note_is_not_counted_again_as_orchard() {
    let blocks = deferred_pair();
    let txid = to_hex(&[0x22u8; 32]);
    let mut wallet = wallet(REGTEST_FAUCET_MNEMONIC);
    wallet.set_defer_large_outputs(true);
    apply_deferred_pair(&mut wallet, &blocks, 0);
    {
        let agg = wallet.track_tx(&txid);
        // Trial decryption of a not-yet-known receipt records the note in
        // `received_zat` only. Later outputs of the same transaction are queued.
        agg.received_zat = 12_000;
        agg.mined_height = Some(BIRTHDAY + 1);
    }
    wallet.append_tracked_note(tracked("sapling", &txid, 8_000));
    let mut ironwood = tracked("ironwood", &txid, 4_000);
    ironwood.output_index = 1;
    ironwood.nf = "bb".into();
    wallet.append_tracked_note(ironwood);
    let partial = wallet.balance();
    let sapling = partial.sapling_available + partial.sapling_pending;
    let ironwood = partial.ironwood_available + partial.ironwood_pending;
    assert_eq!(sapling, 8_000);
    assert_eq!(ironwood, 4_000);
    assert_eq!(partial.orchard_available, 30_000);
    assert_eq!(partial.orchard_pending, 0);
    assert!(partial.verification_pending);
}

#[test]
fn known_pool_receipt_survives_recompute_while_outputs_are_queued() {
    let blocks = deferred_pair();
    let txid = to_hex(&[0x22u8; 32]);
    let mut wallet = wallet(REGTEST_FAUCET_MNEMONIC);
    wallet.set_defer_large_outputs(true);
    apply_deferred_pair(&mut wallet, &blocks, 0);
    {
        let agg = wallet.track_tx(&txid);
        agg.received_zat = 34_000;
        agg.sapling_received = 25_000;
        agg.ironwood_received = 9_000;
        agg.mined_height = Some(BIRTHDAY + 1);
        agg.receipt_totals_recorded = true;
    }
    wallet.append_tracked_note(tracked("sapling", &txid, 15_000));
    let mut ironwood = tracked("ironwood", &txid, 2_000);
    ironwood.output_index = 1;
    ironwood.nf = "cc".into();
    wallet.append_tracked_note(ironwood);
    wallet.recompute_pool_fields();
    let agg = wallet.txs().get(&txid).unwrap();
    assert_eq!(agg.sapling_received, 25_000);
    assert_eq!(agg.ironwood_received, 9_000);
    let partial = wallet.balance();
    assert_eq!(partial.sapling_available + partial.sapling_pending, 25_000);
    assert_eq!(partial.ironwood_available + partial.ironwood_pending, 9_000);
    assert_eq!(partial.orchard_available, 30_000);
    assert_eq!(partial.orchard_pending, 0);
    assert!(partial.verification_pending);
}

#[test]
fn deferred_block_keeps_the_header_checkpoint() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    use zcash_primitives::block::{BlockHash, BlockHeader};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let parent = [0x11u8; 32];
    let header_for = |prev: [u8; 32]| {
        let mut raw = Vec::new();
        raw.extend_from_slice(&4i32.to_le_bytes());
        raw.extend_from_slice(&prev);
        raw.extend_from_slice(&[9u8; 32]);
        raw.extend_from_slice(&[0u8; 32]);
        raw.extend_from_slice(&1u32.to_le_bytes());
        raw.extend_from_slice(&0u32.to_le_bytes());
        raw.extend_from_slice(&[3u8; 32]);
        raw.push(0);
        let parsed = BlockHeader::read(raw.as_slice()).expect("parseable compact header");
        (raw, parsed.hash())
    };
    let (header, header_hash) = header_for(parent);
    let block_with = |actions: Vec<CompactOrchardAction>, header: Vec<u8>| {
        let count = u32::try_from(actions.len()).unwrap();
        CompactBlock {
            height: u64::from(BIRTHDAY),
            hash: vec![0x42; 32],
            prev_hash: parent.to_vec(),
            time: BIRTHDAY,
            header,
            chain_metadata: Some(ChainMetadata {
                sapling_commitment_tree_size: 0,
                orchard_commitment_tree_size: count,
                ironwood_commitment_tree_size: 0,
            }),
            vtx: vec![CompactTx {
                index: 1,
                txid: vec![0x43; 32],
                actions,
                ..Default::default()
            }],
            ..Default::default()
        }
    };
    let mut large = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        large.push(action(&owner, 2_000, rho_bytes(i as u8), false).0);
    }
    let prior = || WebWallet::make_prior(BIRTHDAY - 1, BlockHash(parent), 0, 0, 0);
    let mut deferred = wallet(REGTEST_FAUCET_MNEMONIC);
    deferred.set_defer_large_outputs(true);
    deferred.set_scanned(BIRTHDAY - 1, prior()).unwrap();
    deferred
        .apply_compact_block(&block_with(large, header.clone()).encode_to_vec())
        .unwrap();
    assert_eq!(
        deferred.hash_at(BIRTHDAY),
        Some(to_hex(&header_hash.0).as_str())
    );
    assert_ne!(to_hex(&header_hash.0), to_hex(&[0x42u8; 32]));

    let mut immediate = wallet(REGTEST_FAUCET_MNEMONIC);
    immediate.set_scanned(BIRTHDAY - 1, prior()).unwrap();
    immediate
        .apply_compact_block(
            &block_with(vec![action(&owner, 2_000, rho_bytes(40), false).0], header)
                .encode_to_vec(),
        )
        .unwrap();
    assert_eq!(immediate.hash_at(BIRTHDAY), deferred.hash_at(BIRTHDAY));

    let (bad_header, _) = header_for([0x22; 32]);
    let mut rejected = wallet(REGTEST_FAUCET_MNEMONIC);
    rejected.set_defer_large_outputs(true);
    rejected.set_scanned(BIRTHDAY - 1, prior()).unwrap();
    let mut bad_actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        bad_actions.push(action(&owner, 2_000, rho_bytes(50 + i as u8), false).0);
    }
    let err = rejected
        .apply_compact_block(&block_with(bad_actions, bad_header).encode_to_vec())
        .unwrap_err()
        .to_string();
    assert!(err.contains("parent hash"), "{err}");
    assert_eq!(rejected.scanned_height(), BIRTHDAY - 1);
    assert!(rejected.deferred.is_empty());
}

#[test]
fn deferred_reorg_fills_metadata_from_the_predecessor() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut orphan_hash = [0u8; 32];
    orphan_hash[0] = 0x42;
    let orphan = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: orphan_hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: 1,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x41; 32],
            actions: vec![action(&owner, 2_000, rho_bytes(1), false).0],
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut replacement_actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        replacement_actions.push(action(&owner, 3_000, rho_bytes(10 + i as u8), false).0);
    }
    let count = u32::try_from(replacement_actions.len()).unwrap();
    let mut replacement_hash = [0u8; 32];
    replacement_hash[0] = 0x99;
    let replacement = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: replacement_hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x91; 32],
            actions: replacement_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut wallet = wallet(REGTEST_FAUCET_MNEMONIC);
    wallet.set_defer_large_outputs(true);
    wallet.set_trees_ready(true);
    wallet.apply_compact_block(&orphan.encode_to_vec()).unwrap();
    wallet
        .apply_compact_blocks_blob(&super::super::encode_delimited([replacement]))
        .unwrap();
    assert_eq!(wallet.scanned_height(), BIRTHDAY);
    assert_eq!(
        wallet.hash_at(BIRTHDAY),
        Some(to_hex(&replacement_hash).as_str())
    );
    assert_eq!(wallet.deferred.len(), count as usize);
    assert_eq!(orchard_tree_size(&wallet), u64::from(count));
}

#[test]
fn deferred_queue_limit_stops_accepting_more_outputs() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        actions.push(action(&owner, 2_000, rho_bytes(i as u8), false).0);
    }
    let count = u32::try_from(actions.len()).unwrap();
    let block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: vec![0x42; 32],
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x43; 32],
            actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut queued = wallet(REGTEST_FAUCET_MNEMONIC);
    queued.set_defer_large_outputs(true);
    assert!(queued.should_defer_block(&block));
    for _ in 0..super::deferred_scan::DEFERRED_QUEUE_LIMIT {
        queued
            .deferred
            .push_back(super::super::store::DeferredOutput {
                pool: "sapling".into(),
                height: 1,
                txid: "aa".repeat(32),
                index: 0,
                position: 0,
                commitment: String::new(),
                ephemeral_key: String::new(),
                ciphertext: String::new(),
                nullifier: String::new(),
                block_time: 0,
            });
    }
    assert!(!queued.should_defer_block(&block));
}

#[test]
fn a_full_queue_decrypts_the_next_large_transaction_in_the_same_block() {
    use zcash_client_backend::proto::compact_formats::{CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let stranger =
        wallet("legal winner thank year wave sausage worth useful legal winner thank yellow");
    let mut first_actions = Vec::new();
    let mut second_actions = Vec::new();
    first_actions.push(action(&owner, 15_000, rho_bytes(1), false).0);
    second_actions.push(action(&owner, 21_000, rho_bytes(2), false).0);
    for i in 0..super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        first_actions.push(action(&stranger, 1_000, rho_bytes(10 + i as u8), false).0);
        second_actions.push(action(&stranger, 1_000, rho_bytes(80 + i as u8), false).0);
    }
    let per = first_actions.len();
    let mut block = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: vec![0x61; 32],
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: None,
        vtx: vec![
            CompactTx {
                index: 1,
                txid: vec![0x71; 32],
                actions: first_actions,
                ..Default::default()
            },
            CompactTx {
                index: 2,
                txid: vec![0x72; 32],
                actions: second_actions,
                ..Default::default()
            },
        ],
        ..Default::default()
    };
    crate::scan::ensure_compact_chain_metadata(std::slice::from_mut(&mut block), 0, 0, 0);
    let mut queued = wallet(REGTEST_FAUCET_MNEMONIC);
    queued.set_defer_large_outputs(true);
    for _ in 0..(super::deferred_scan::DEFERRED_QUEUE_LIMIT - 1) {
        queued
            .deferred
            .push_back(super::super::store::DeferredOutput {
                pool: "sapling".into(),
                height: 1,
                txid: "aa".repeat(32),
                index: 0,
                position: 0,
                commitment: String::new(),
                ephemeral_key: String::new(),
                ciphertext: String::new(),
                nullifier: String::new(),
                block_time: 0,
            });
    }
    let before = queued.deferred.len();
    queued.ingest_deferred_block(block).unwrap();
    let first_txid = to_hex(&[0x71; 32]);
    let second_txid = to_hex(&[0x72; 32]);
    assert_eq!(queued.deferred.len(), before + per);
    assert!(queued.deferred.iter().any(|row| row.txid == first_txid));
    assert!(queued.deferred.iter().all(|row| row.txid != second_txid));
    assert!(queued.notes().iter().any(|note| note.value_zat == 21_000));
    assert!(queued.notes().iter().all(|note| note.value_zat != 15_000));
}

#[test]
fn deferred_block_before_a_nullifier_stays_on_the_parallel_path() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut first_actions = Vec::new();
    let mut second_actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        first_actions.push(action(&owner, 2_000, rho_bytes(i as u8), false).0);
        second_actions.push(action(&owner, 3_000, rho_bytes(80 + i as u8), false).0);
    }
    let count = u32::try_from(first_actions.len()).unwrap();
    let mut first_hash = [0u8; 32];
    first_hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let mut second_hash = [0u8; 32];
    second_hash[..4].copy_from_slice(&(BIRTHDAY + 1).to_le_bytes());
    let first_txid = vec![0x51; 32];
    let second_txid = vec![0x52; 32];
    let first = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: first_hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: first_txid.clone(),
            actions: first_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let second = CompactBlock {
        height: u64::from(BIRTHDAY + 1),
        hash: second_hash.to_vec(),
        prev_hash: first_hash.to_vec(),
        time: BIRTHDAY + 1,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: count * 2,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: second_txid,
            actions: second_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut batched = wallet(REGTEST_FAUCET_MNEMONIC);
    batched.set_defer_large_outputs(true);
    batched
        .apply_compact_blocks_blob(&super::super::encode_delimited([first, second]))
        .unwrap();
    assert_eq!(batched.deferred.len(), count as usize);
    assert_eq!(batched.deferred.front().unwrap().position, u64::from(count));
    assert!(batched.txs().contains_key(&to_hex(&first_txid)));
}

#[test]
fn open_batch_keeps_the_last_spender_on_the_parallel_path() {
    use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock, CompactTx};
    let owner = wallet(REGTEST_FAUCET_MNEMONIC);
    let mut first_actions = Vec::new();
    let mut second_actions = Vec::new();
    let mut third_actions = Vec::new();
    for i in 0..=super::deferred_scan::DEFERRED_OUTPUT_LIMIT {
        first_actions.push(action(&owner, 2_000, rho_bytes(i as u8), false).0);
        second_actions.push(action(&owner, 3_000, rho_bytes(80 + i as u8), false).0);
        third_actions.push(action(&owner, 4_000, rho_bytes(160 + i as u8), false).0);
    }
    let count = u32::try_from(first_actions.len()).unwrap();
    let mut first_hash = [0u8; 32];
    first_hash[..4].copy_from_slice(&BIRTHDAY.to_le_bytes());
    let mut second_hash = [0u8; 32];
    second_hash[..4].copy_from_slice(&(BIRTHDAY + 1).to_le_bytes());
    let mut third_hash = [0u8; 32];
    third_hash[..4].copy_from_slice(&(BIRTHDAY + 2).to_le_bytes());
    let first = CompactBlock {
        height: u64::from(BIRTHDAY),
        hash: first_hash.to_vec(),
        prev_hash: vec![0; 32],
        time: BIRTHDAY,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: count,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x51; 32],
            actions: first_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let second = CompactBlock {
        height: u64::from(BIRTHDAY + 1),
        hash: second_hash.to_vec(),
        prev_hash: first_hash.to_vec(),
        time: BIRTHDAY + 1,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: count * 2,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x52; 32],
            actions: second_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let third = CompactBlock {
        height: u64::from(BIRTHDAY + 2),
        hash: third_hash.to_vec(),
        prev_hash: second_hash.to_vec(),
        time: BIRTHDAY + 2,
        chain_metadata: Some(ChainMetadata {
            sapling_commitment_tree_size: 0,
            orchard_commitment_tree_size: count * 3,
            ironwood_commitment_tree_size: 0,
        }),
        vtx: vec![CompactTx {
            index: 1,
            txid: vec![0x53; 32],
            actions: third_actions,
            ..Default::default()
        }],
        ..Default::default()
    };
    let mut open = wallet(REGTEST_FAUCET_MNEMONIC);
    open.set_defer_large_outputs(true);
    open.set_scan_continues(true);
    open.apply_compact_blocks_blob(&super::super::encode_delimited([first, second]))
        .unwrap();
    assert_eq!(open.deferred.len(), 0);
    assert!(open.notes().iter().any(|note| note.value_zat == 2_000));
    assert!(open.notes().iter().any(|note| note.value_zat == 3_000));
    open.set_scan_continues(false);
    open.apply_compact_blocks_blob(&super::super::encode_delimited([third]))
        .unwrap();
    assert_eq!(open.deferred.len(), count as usize);
    assert!(open.notes().iter().all(|note| note.value_zat != 4_000));
}
