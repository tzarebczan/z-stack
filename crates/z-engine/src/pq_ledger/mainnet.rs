//! Read-only check that PQ coins and spends found in compact blocks equal the ones in an
//! indexer's address history. Uses public commitments seen on chain; no wallet or keys.
//!
//! `PQ_BLOCKS` is a length-delimited file of pool-5 blocks from 3,685,000. The pinned
//! protobuf types cannot request or decode them, so fetch it with another client.
//!
//! ```text
//! PQ_BLOCKS=blocks.bin PQ_SERVER=http://127.0.0.1:8138 \
//!   cargo test -p z-engine --features native --lib pq_ledger::mainnet -- --ignored --nocapture
//! ```

use super::{decode_blocks, hex, PqLedger};
use std::collections::{BTreeMap, BTreeSet};
use zcash_address::unified::PqScheme;
use zcash_client_backend::data_api::read_history_transaction;
use zcash_client_backend::proto::service::{
    compact_tx_streamer_client::CompactTxStreamerClient, BlockId, BlockRange,
    TransparentAddressBlockFilter,
};
use zcash_keys::address::UnifiedAddress;
use zcash_protocol::consensus::{BranchId, NetworkType};

type Coin = (String, u32, u64, u32, Option<(String, u32)>);
const START: u32 = 3_685_000;

fn id(height: u32) -> Option<BlockId> {
    Some(BlockId {
        height: height.into(),
        hash: vec![],
    })
}

#[tokio::test]
#[ignore = "needs a mainnet indexer"]
async fn matches_address_history() -> Result<(), Box<dyn std::error::Error>> {
    let blocks = decode_blocks(&std::fs::read(std::env::var("PQ_BLOCKS")?)?)?;
    let tip = u32::try_from(blocks.last().unwrap().height)?;
    let watch: BTreeSet<String> = blocks
        .iter()
        .flat_map(|b| b.vtx.iter().flat_map(|tx| &tx.pq_vout))
        .map(|out| hex(&out.commitment))
        .collect();
    let mut ledger = PqLedger::watching(watch.clone()).unwrap();
    ledger.apply(&blocks, START, tip, |_| None)?;
    assert!(ledger.complete_through(START, tip));
    let mut client = CompactTxStreamerClient::connect(std::env::var("PQ_SERVER")?).await?;

    let (mut coins, mut spends, mut txs) = (0, 0, BTreeSet::new());
    for commitment in &watch {
        let mut found: Vec<Coin> = ledger
            .coins()
            .iter()
            .filter(|c| &c.commitment == commitment)
            .map(|c| {
                let spent = c.spent_by.clone().zip(c.spent_height);
                (c.txid.clone(), c.outpoint_n, c.value_zat, c.height, spent)
            })
            .collect();
        let bytes: [u8; 32] = ::hex::decode(commitment)?.try_into().unwrap();
        let address =
            UnifiedAddress::from_pq_transparent_receiver(PqScheme::Bonsai, bytes, None, None)
                .to_zcash_address(NetworkType::Main)
                .to_string();
        let mut stream = client
            .get_taddress_transactions(TransparentAddressBlockFilter {
                address,
                range: Some(BlockRange {
                    start: id(START),
                    end: id(tip),
                    pool_types: vec![],
                }),
            })
            .await?
            .into_inner();
        let mut expected: BTreeMap<(String, u32), Coin> = BTreeMap::new();
        let mut spent = Vec::new();
        while let Some(raw) = stream.message().await? {
            let tx = read_history_transaction(&raw.data, BranchId::Nu8)?;
            let (txid, height) = (tx.txid().to_string(), u32::try_from(raw.height)?);
            txs.insert(txid.clone());
            let Some(parts) = tx.pq_parts() else { continue };
            let legacy = tx.transparent_bundle().map_or(0, |b| b.vout.len()) as u32;
            for (output, n) in parts.outputs().iter().zip(legacy..) {
                if output.commitment() == &bytes {
                    let coin = (txid.clone(), n, output.value().into_u64(), height, None);
                    expected.insert((txid.clone(), n), coin);
                }
            }
            for input in parts.inputs() {
                let point = input.prevout();
                spent.push((
                    (point.txid().to_string(), point.n()),
                    (txid.clone(), height),
                ));
            }
        }
        for (point, by) in spent {
            if let Some(coin) = expected.get_mut(&point) {
                coin.4 = Some(by);
            }
        }
        let mut expected: Vec<Coin> = expected.into_values().collect();
        expected.sort();
        found.sort();
        assert_eq!(found, expected, "commitment {commitment}");
        coins += found.len();
        spends += found.iter().filter(|c| c.4.is_some()).count();
    }
    println!(
        "{START}..={tip}: {} commitments, {coins} coins, {spends} spends, {} address-history transactions: equal",
        watch.len(),
        txs.len()
    );
    Ok(())
}
