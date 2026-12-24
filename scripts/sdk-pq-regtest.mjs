#!/usr/bin/env node
// The web wallet receives and spends post-quantum coins found in compact blocks only.
// Loopback regtest past NU8 with the built-in public test mnemonic. Address lookups and
// transaction reads by ID fail the run.
//
//   export ZAKURAD=/path/to/zakurad ZINGOD=/path/to/zingod Z_STACK_REGTEST_DIR=/path/to/disposable-chain
//   export Z_STACK_REGTEST_NU6_3=150 Z_STACK_REGTEST_NU7=170 Z_STACK_REGTEST_NU8=200
//   node scripts/regtest-native.mjs up --fresh
//   node --conditions=@z-stack/source --import tsx scripts/sdk-pq-regtest.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createGrpcWebProxy } from "./grpc-web-proxy.mjs";
import { assertLocalRegtestChain } from "./sdk-harness.mjs";
import { generate, regtestLwdUrl, zebraRpc, ZEBRA_RPC } from "./regtest-rpc.mjs";
import { initialize, REGTEST_FAUCET_MNEMONIC, REGTEST_FAUCET_TRANSPARENT } from "../packages/sdk/src/lab.ts";
import { createWasmClient } from "../packages/sdk/src/wasm-client.ts";
import { grpcWebTransport } from "../packages/sdk/src/lwd.ts";
import { memoryIndexedDb } from "../packages/sdk/test/idb-fixture.ts";

const nu8 = Number(process.env.Z_STACK_REGTEST_NU8);
assert.ok(nu8 > 0, "set Z_STACK_REGTEST_NU8 (and NU6_3/NU7) to the validator's schedule");
assertLocalRegtestChain(await zebraRpc("getblockchaininfo"), ZEBRA_RPC);
const storage = memoryIndexedDb();
Object.assign(globalThis, { indexedDB: storage.indexedDB, IDBKeyRange: storage.IDBKeyRange });

const proxy = createGrpcWebProxy({ upstream: regtestLwdUrl(), allowTransparent: true });
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
const url = `http://127.0.0.1:${proxy.address().port}`;
const fetchOriginal = globalThis.fetch;
let watching = false;
globalThis.fetch = (input, init) => {
  if (watching && String(input).startsWith(url))
    assert.ok(!/GetAddress|GetTaddress|GetTransaction$/.test(new URL(String(input)).pathname), `private read used ${input}`);
  return fetchOriginal(input, init);
};
const height = async () => Number((await zebraRpc("getblockchaininfo")).blocks);
try {
  if (await height() < nu8 + 5) await generate(nu8 + 5 - await height());
  await initialize({
    wasmModule: readFileSync(new URL("../packages/sdk/src/generated/z_wasm_bg.wasm", import.meta.url)),
    regtestNu63Height: Number(process.env.Z_STACK_REGTEST_NU6_3 || 150),
    regtestNu7Height: Number(process.env.Z_STACK_REGTEST_NU7), regtestNu8Height: nu8,
    prewarmProvingKey: false, prewarmProveWorker: false,
  });
  const transport = grpcWebTransport(url, { network: "regtest" });
  const wallet = createWasmClient({ network: "regtest", transport, transparentScan: "compact", autoShield: false });
  const settle = async (blocks) => {
    if (blocks) await generate(blocks);
    const target = await height();
    for (let i = 0; i < 150 && await transport.tip() < target; i++) await new Promise((r) => setTimeout(r, 200));
    const state = await wallet.sync();
    assert.ok(state.scannedHeight >= target, `scanned ${state.scannedHeight} of ${target}`);
    return state;
  };
  await wallet.restore(REGTEST_FAUCET_MNEMONIC, "regtest", 1);
  await settle(0);
  await wallet.attachSeed(REGTEST_FAUCET_MNEMONIC);
  await wallet.shield(100000);
  await settle(2);
  const receiver = await wallet.pqReceive(REGTEST_FAUCET_MNEMONIC, await height());
  watching = true;
  const before = await wallet.pqScan(receiver.commitmentHex);
  console.log(`ok  first scan reads every PQ block: ${before.coins.length} coins at ${before.height}`);

  const received = 50_000_000;
  await wallet.attachSeed(REGTEST_FAUCET_MNEMONIC);
  const funding = await wallet.pqShieldedSend(REGTEST_FAUCET_MNEMONIC, receiver.unifiedAddress, String(received), await height());
  await settle(1);
  const after = await wallet.pqScan(receiver.commitmentHex);
  const coin = after.coins.find((row) => row.txid === funding.txid);
  assert.equal(coin?.valueZat, received);
  assert.equal(coin.spent, false);
  assert.equal(after.spendableZat, before.spendableZat + received);
  console.log("ok  receive found in compact blocks");

  const quote = await wallet.pqQuote(REGTEST_FAUCET_MNEMONIC, REGTEST_FAUCET_TRANSPARENT, 20_000_000, await height());
  const sent = await wallet.pqSend(REGTEST_FAUCET_MNEMONIC, REGTEST_FAUCET_TRANSPARENT, 20_000_000, await height());
  await settle(1);
  const spent = await wallet.pqScan(receiver.commitmentHex);
  assert.equal(spent.coins.find((row) => row.txid === funding.txid).spentBy, sent.txid);
  assert.equal(spent.spendableZat, after.spendableZat - 20_000_000 - quote.feeZat);
  console.log("ok  spend accepted by the node, change and spender found in compact blocks");

  // Replace the block with the spend. Whether the node mines the spend again is its
  // choice; the wallet must agree with the new chain either way.
  await zebraRpc("invalidateblock", [await zebraRpc("getblockhash", [await height()])]);
  await settle(2);
  const mined = (await Promise.all([1, 0].map(async (back) => zebraRpc("getblock", [String(await height() - back), 1]))))
    .some((block) => block.tx.includes(sent.txid));
  const reorged = await wallet.pqScan(receiver.commitmentHex);
  assert.equal(reorged.coins.find((row) => row.txid === funding.txid).spent, mined);
  assert.equal(reorged.spendableZat, mined ? spent.spendableZat : after.spendableZat);
  console.log(`ok  reorg followed; the spend is ${mined ? "mined again" : "gone and the coin is unspent"}`);
  console.log(`PASS web PQ receive and spend on regtest; tip ${reorged.height}`);
} finally {
  globalThis.fetch = fetchOriginal;
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
}
