//! Capture `GetTaddressTransactions` history for one watched PQ transparent
//! receiver as JSON (`[{height, txHex}]`), the same shape the wasm wallet's
//! `pq_scan` consumes. Regtest tool: the SDK transport performs this fetch in
//! production; this example exists to pin real fixtures for the web-pq tests.
//!
//! Usage: `pq_history_capture <server> <watch-address> <start-height>`

use zcash_client_backend::proto::service::compact_tx_streamer_client::CompactTxStreamerClient;
use zcash_client_backend::proto::service::{BlockId, BlockRange, TransparentAddressBlockFilter};

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    let server = args
        .get(1)
        .cloned()
        .unwrap_or_else(|| "http://127.0.0.1:8137".into());
    let address = args.get(2).cloned().expect("watch address");
    let start: u64 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1);
    let end: u64 = args
        .get(4)
        .and_then(|s| s.parse().ok())
        .unwrap_or(u32::MAX as u64);
    let mut client = CompactTxStreamerClient::connect(server).await?;
    let height = |height| {
        Some(BlockId {
            height,
            hash: vec![],
        })
    };
    let filter = TransparentAddressBlockFilter {
        address,
        range: Some(BlockRange {
            start: height(start),
            end: height(end),
            pool_types: vec![],
        }),
    };
    let mut stream = client.get_taddress_transactions(filter).await?.into_inner();
    let mut rows = Vec::new();
    while let Some(raw) = stream.message().await? {
        rows.push(format!(
            "{{\"height\":{},\"txHex\":\"{}\"}}",
            raw.height,
            to_hex(&raw.data)
        ));
    }
    println!("[{}]", rows.join(","));
    Ok(())
}
