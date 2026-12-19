//! NU8 post-quantum transparent (ZIP 333) migration and spend against a local
//! zakurad + zingod regtest.
//!
//! ```text
//! export ZAKURAD=/path/to/zakurad-1.10.1-or-later ZINGOD=/path/to/zingod-1.3.0
//! export Z_STACK_REGTEST_DIR=/path/to/disposable-chain
//! export Z_STACK_REGTEST_NU6_3=150 Z_STACK_REGTEST_NU7=170 Z_STACK_REGTEST_NU8=200
//! node scripts/regtest-native.mjs up --fresh
//! Z_STACK_REGTEST=1 cargo test -p z-engine --test pq_regtest -- --ignored --nocapture --test-threads=1
//! ```
//!
//! The chain must be past NU8. The test mines what it needs, so it can run on
//! a chain that is already past activation (it never re-activates anything).

use anyhow::Context;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use z_engine::keys::{REGTEST_FAUCET_MNEMONIC, REGTEST_FAUCET_TRANSPARENT};
use z_engine::native::{NativeWallet, SeedAuth};
use z_engine::{LightServer, Network};

fn zebra_rpc(method: &str, params: serde_json::Value) -> anyhow::Result<serde_json::Value> {
    let body = serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        .to_string();
    let mut stream = TcpStream::connect("127.0.0.1:29232")?;
    stream.set_read_timeout(Some(Duration::from_secs(60)))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;
    let req = format!(
        "POST / HTTP/1.1\r\nHost: 127.0.0.1:29232\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    stream.write_all(req.as_bytes())?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp)?;
    let json = resp
        .split("\r\n\r\n")
        .nth(1)
        .ok_or_else(|| anyhow::anyhow!("no HTTP body: {resp}"))?;
    let v: serde_json::Value = serde_json::from_str(json.trim())?;
    if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
        anyhow::bail!("RPC {method}: {err}");
    }
    Ok(v["result"].clone())
}

fn chain_height() -> anyhow::Result<u32> {
    let info = zebra_rpc("getblockchaininfo", serde_json::json!([]))?;
    Ok(u32::try_from(
        info["blocks"].as_u64().context("missing height")?,
    )?)
}

async fn wait_light_server(min: u32) -> anyhow::Result<u32> {
    let server = LightServer::LocalRegtest;
    let deadline = Instant::now() + Duration::from_secs(90);
    let mut last = String::new();
    while Instant::now() < deadline {
        match NativeWallet::fetch_tip(&server).await {
            Ok(h) if h >= min => return Ok(h),
            Ok(h) => last = format!("tip {h} < {min}"),
            Err(e) => last = e.to_string(),
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    anyhow::bail!("light server not at height {min}: {last}")
}

/// Mine `n` blocks and wait for the light server to serve them.
async fn mine(n: u32) -> anyhow::Result<u32> {
    zebra_rpc("generate", serde_json::json!([n]))?;
    let height = chain_height()?;
    wait_light_server(height).await
}

async fn sync_to(wallet: &NativeWallet, height: u32, phase: &str) -> anyhow::Result<()> {
    wait_light_server(height).await?;
    if wallet.scanned_height()? < height {
        let (scanned, _) = wallet.sync().await.with_context(|| phase.to_owned())?;
        anyhow::ensure!(scanned >= height, "{phase}: scanned {scanned} < {height}");
    }
    Ok(())
}

fn auth() -> SeedAuth {
    SeedAuth::passphrase("regtest")
}

#[tokio::test]
#[ignore = "needs zakurad >=1.10.1 + zingod 1.3.0 regtest past NU8 (Z_STACK_REGTEST=1)"]
async fn pq_transparent_migrate_and_spend() -> anyhow::Result<()> {
    anyhow::ensure!(
        std::env::var("Z_STACK_REGTEST").as_deref() == Ok("1"),
        "set Z_STACK_REGTEST=1"
    );
    let nu8 = z_engine::regtest_nu8_height()
        .context("set Z_STACK_REGTEST_NU8 (and NU6_3/NU7) to the validator's schedule")?;

    // Past NU8 with plenty of mature coinbase for the faucet.
    let mut height = chain_height()?;
    if height < nu8 + 5 {
        height = mine(nu8 + 5 - height).await?;
    }
    wait_light_server(height).await?;
    anyhow::ensure!(
        height + 1 >= nu8,
        "chain must be past NU8 ({nu8}); tip {height}"
    );

    let server = LightServer::LocalRegtest;
    let faucet_dir = TempDir::new()?;
    let (faucet, _) = NativeWallet::restore(
        faucet_dir.path(),
        REGTEST_FAUCET_MNEMONIC,
        Network::Regtest,
        Some(server.clone()),
        1,
        auth(),
        0,
    )
    .await?;
    anyhow::ensure!(
        faucet.transparent_address()?.as_deref() == Some(REGTEST_FAUCET_TRANSPARENT),
        "chain miner address must be {REGTEST_FAUCET_TRANSPARENT}"
    );
    sync_to(&faucet, height, "faucet").await?;
    let faucet_t = faucet.balance()?.transparent_available;
    anyhow::ensure!(
        faucet_t > 1_000_000,
        "faucet has no mature coinbase: {faucet_t}"
    );

    // PQ spending never selects coinbase, so launder the faucet's coinbase through
    // the shielded pool and pay it back to its own legacy t-address. That leaves
    // ordinary (non-coinbase) legacy funds, which is what a user migrates.
    let faucet_t_addr = faucet
        .transparent_address()?
        .context("faucet transparent address")?;
    let shielded = faucet.shield(&auth(), 100_000).await.context("shield")?;
    anyhow::ensure!(!shielded.is_empty(), "shield produced no transaction");
    height = mine(2).await?;
    sync_to(&faucet, height, "faucet after shield").await?;
    faucet
        .send_unshielding(&auth(), &faucet_t_addr, 100_000_000)
        .await
        .context("shielded -> legacy t-address")?;
    height = mine(2).await?;
    sync_to(&faucet, height, "faucet after t-address payment").await?;

    // A fresh wallet whose birthday is the current tip.
    let holder_dir = TempDir::new()?;
    let (holder, _created) = NativeWallet::create(
        holder_dir.path(),
        Network::Regtest,
        Some(server.clone()),
        Some(height),
        auth(),
        0,
    )
    .await?;
    sync_to(&holder, height, "holder").await?;

    let status = holder.pq_status()?;
    anyhow::ensure!(status.nu8_active, "NU8 must be active: {status:?}");
    anyhow::ensure!(
        status.spendable_zat == 0 && status.pending_zat == 0,
        "{status:?}"
    );

    // Provision, then derive the PQ-only receiver used for migration.
    holder
        .pq_sync(Some(&auth()))
        .await
        .context("holder pq_sync")?;
    let receiver = holder.pq_receiver(&auth()).context("pq_receiver")?;
    println!("pq receiver: {receiver}");
    anyhow::ensure!(!receiver.is_empty());

    // Spending selects from PQ and legacy coins, so the sender needs completed
    // PQ discovery too; it refuses (rather than guessing) until then.
    faucet
        .pq_sync(Some(&auth()))
        .await?
        .context("faucet discovery should complete")?;

    // Migration: faucet legacy transparent coins -> the holder's PQ receiver.
    let migrate_amount = 50_000_000u64;
    let quote = faucet
        .pq_quote(&receiver, Some(migrate_amount))
        .context("migration pq_quote")?;
    anyhow::ensure!(quote.recipient_zat == migrate_amount, "{quote:?}");
    let migrate_txid = faucet
        .pq_send(&auth(), &receiver, migrate_amount)
        .await
        .context("migration pq_send")?;
    println!("migration txid: {migrate_txid}");

    // Unconfirmed first: the mempool is not scanned, so nothing is spendable.
    height = mine(1).await?;
    sync_to(&holder, height, "holder after migration").await?;
    let status = holder
        .pq_sync(Some(&auth()))
        .await?
        .context("discovery should complete")?;
    println!("after migration: {status:?}");
    anyhow::ensure!(
        status.spendable_zat == migrate_amount,
        "PQ coin not discovered: {status:?}"
    );

    // Spend: PQ coin -> legacy transparent address (the faucet's).
    let spend_amount = 20_000_000u64;
    let quote = holder
        .pq_quote(REGTEST_FAUCET_TRANSPARENT, Some(spend_amount))
        .context("spend pq_quote")?;
    anyhow::ensure!(quote.recipient_zat == spend_amount, "{quote:?}");
    anyhow::ensure!(
        quote.recipient_zat + quote.change_zat + quote.fee_zat == migrate_amount,
        "quote does not balance: {quote:?}"
    );
    let faucet_before = faucet.balance()?.transparent_available;
    let spend_txid = holder
        .pq_send(&auth(), REGTEST_FAUCET_TRANSPARENT, spend_amount)
        .await
        .context("spend pq_send")?;
    println!("spend txid: {spend_txid}");

    height = mine(1).await?;
    sync_to(&holder, height, "holder after spend").await?;
    sync_to(&faucet, height, "faucet after spend").await?;
    let status = holder
        .pq_sync(Some(&auth()))
        .await?
        .context("discovery should complete")?;
    println!("after spend: {status:?}");
    anyhow::ensure!(
        status.spendable_zat == quote.change_zat,
        "change {} not accounted: {status:?}",
        quote.change_zat
    );
    anyhow::ensure!(
        faucet.balance()?.transparent_available > faucet_before,
        "legacy recipient did not receive the PQ spend"
    );

    // Send-max drains the PQ balance with no change.
    let max = holder
        .pq_quote(REGTEST_FAUCET_TRANSPARENT, None)
        .context("send-max pq_quote")?;
    anyhow::ensure!(
        max.change_zat == 0 && max.recipient_zat + max.fee_zat == quote.change_zat,
        "send-max quote: {max:?}"
    );
    let max_txid = holder
        .pq_send(&auth(), REGTEST_FAUCET_TRANSPARENT, max.recipient_zat)
        .await
        .context("send-max pq_send")?;
    println!("send-max txid: {max_txid}");
    height = mine(1).await?;
    sync_to(&holder, height, "holder after send-max").await?;
    let status = holder
        .pq_sync(Some(&auth()))
        .await?
        .context("discovery should complete")?;
    anyhow::ensure!(
        status.spendable_zat == 0 && status.pending_zat == 0,
        "PQ balance not drained: {status:?}"
    );
    println!("pq regtest: migration, discovery and spend passed");
    Ok(())
}
