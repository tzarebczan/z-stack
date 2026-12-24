import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REGTEST_FAUCET_MNEMONIC, initialize } from "../src/lab.ts";
import { createWasmClient, forgetWasmWallet } from "../src/wasm-client.ts";
import type { BlockTransport } from "../src/index.ts";
import { memoryIndexedDb } from "./idb-fixture.ts";
import { pqBlob, type PqTx } from "./pq-blocks.fixture.ts";

/**
 * The PQ transparent lifecycle in the real wasm build. The coin values and heights are
 * those of the faucet wallet on a zakurad 1.10.1 + zingod 1.3.0 regtest chain; Rust tests
 * verify signatures against its real funding transactions (`web/pq.rs`).
 */
const gen = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "generated", "z_wasm_bg.wasm");
const NU8 = 200, TIP = 241, TARGET = 242;
const PAID = "7e42b9997f83a5807505098db75c3cbf3bee2a909e6c45c50e6d0615dd61080e", FIRST = "11".repeat(32);
const history = (commitment: string): Record<number, PqTx[]> => ({
  221: [{ txid: FIRST, outputs: [{ value: 50_000_000, commitment, n: 1 }] }],
  241: [{ txid: PAID, spends: [{ txid: FIRST, n: 1 }], outputs: [{ value: 100_000_000, commitment, n: 0 }, { value: 89_976_000, commitment, n: 1 }] }],
});

async function bindings() {
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const loaded = requireBindings() as unknown as typeof import("../src/generated/z_wasm.js");
  loaded.setRegtestNu63Height(150);
  loaded.setRegtestNu7Height(170);
  loaded.setRegtestNu8Height(NU8);
  return loaded;
}

function storage(t: TestContext) {
  const db = memoryIndexedDb();
  for (const [name, value] of Object.entries({ indexedDB: db.indexedDB, IDBKeyRange: db.IDBKeyRange })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
}

test("wasm PQ transparent: receiver, block read, quote and sign", async () => {
  const { WasmWallet } = await bindings();
  const w = WasmWallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 1, 0);
  try {
    const receiver = JSON.parse(w.pqReceiver(REGTEST_FAUCET_MNEMONIC, TARGET)) as { unifiedAddress: string; commitmentHex: string };
    assert.match(receiver.commitmentHex, /^[0-9a-f]{64}$/);
    w.applyCompactBlocks(pqBlob(1, TIP));
    assert.equal(w.pqWatch(receiver.commitmentHex), NU8);
    assert.throws(() => w.pqCoins(receiver.commitmentHex), /pq_incomplete/);
    assert.equal(w.applyPqBlocks(pqBlob(NU8, TIP, history(receiver.commitmentHex))), TARGET);
    const scan = JSON.parse(w.pqCoins(receiver.commitmentHex)) as { coins: Array<{ spent: boolean; spentBy?: string }>; spendableZat: number };
    assert.deepEqual(scan.coins.map((c) => c.spentBy), [PAID, undefined, undefined]);
    assert.equal(scan.spendableZat, 189_976_000);

    const quote = JSON.parse(w.pqQuote(REGTEST_FAUCET_MNEMONIC, receiver.unifiedAddress, 50_000_000n, TARGET)) as { recipientZat: number; inputCount: number };
    assert.deepEqual([quote.recipientZat, quote.inputCount], [50_000_000, 1 + 1]);
    const sign = () => JSON.parse(w.pqSign(REGTEST_FAUCET_MNEMONIC, receiver.unifiedAddress, 50_000_000n, TARGET)) as { txHex: string; txid: string };
    const signed = sign();
    assert.match(signed.txid, /^[0-9a-f]{64}$/);
    assert.equal(signed.txHex.slice(0, 8), "07000080", "extracted transaction is v7");
    assert.deepEqual(sign(), signed, "the same payment gives the same bytes");
  } finally { w.free(); }
});

/** A wallet on an empty chain whose server answers `pqBlocks` as given. */
async function client(t: TestContext, pqBlocks: BlockTransport["pqBlocks"], fork?: (height: number) => number) {
  // Hooks run in order: forget the wallet while its test storage is still in place.
  t.after(() => forgetWasmWallet());
  storage(t);
  const { WasmWallet } = await bindings();
  const probe = WasmWallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 1, 0);
  const { commitmentHex } = JSON.parse(probe.pqReceiver(REGTEST_FAUCET_MNEMONIC, TARGET)) as { commitmentHex: string };
  probe.free();
  let tip = TIP;
  const c = createWasmClient({ unlockPolicy: "session", network: "regtest", autoShield: false, transport: {
    kind: "mock", label: "pq", tip: async () => tip, blocks: async (a, b) => pqBlob(a, b, {}, fork), pqBlocks,
  } });
  await c.restore(REGTEST_FAUCET_MNEMONIC, "regtest", 1);
  await c.sync();
  return { c, commitmentHex, mine: async (to: number) => { tip = to; await c.sync(); } };
}
const incomplete = (error: { code?: string; message?: string }) => error.code === "sync_required" && /pq_incomplete/.test(error.message ?? "");

test("pqScan reads each block once, on a shared grid, and never names the receiver", async (t) => {
  const ranges: Array<[number, number]> = [];
  let txs: Record<number, PqTx[]> = {};
  const { c, commitmentHex, mine } = await client(t, async (...args) => {
    ranges.push([args[0], args[1]]);
    assert.deepEqual(args.map((a) => typeof a), ["number", "number", "object"], "heights and a signal only");
    return pqBlob(args[0], args[1], txs);
  });
  txs = history(commitmentHex);
  const scan = await c.pqScan(commitmentHex);
  assert.deepEqual([scan.spendableZat, scan.coins.length, scan.height], [189_976_000, 3, TIP]);
  await c.pqScan(commitmentHex);
  await mine(245);
  assert.equal((await c.pqScan(commitmentHex)).height, 245);
  assert.deepEqual(ranges, [[NU8, TIP], [242, 245]]);
});

test("pqScan rejects instead of reporting an empty balance", async (t) => {
  let answer: BlockTransport["pqBlocks"] = async () => { throw new Error("pq_unavailable"); };
  const { c, commitmentHex } = await client(t, (...args) => answer!(...args));
  const txs = history(commitmentHex);
  await assert.rejects(c.pqScan(commitmentHex), incomplete, "server without PQ data");
  answer = async () => new Uint8Array();
  await assert.rejects(c.pqScan(commitmentHex), incomplete, "no blocks");
  answer = async (a) => pqBlob(a, 220, txs);
  await assert.rejects(c.pqScan(commitmentHex), incomplete, "short range");
  await assert.rejects(c.pqQuote(REGTEST_FAUCET_MNEMONIC, "tu1x", "1", TARGET), incomplete);
  // A reorg between the two reads: the PQ range is on a chain the wallet did not scan.
  answer = async (a, b) => pqBlob(a, b, txs, (h) => h > 230 ? 1 : 0);
  await assert.rejects(c.pqScan(commitmentHex), incomplete, "other chain");
  answer = async (a, b) => pqBlob(a, b, txs);
  assert.equal((await c.pqScan(commitmentHex)).spendableZat, 189_976_000);
});

test("a connection without pqBlocks is incomplete, not empty", async (t) => {
  const { c, commitmentHex } = await client(t, undefined);
  await assert.rejects(c.pqScan(commitmentHex), incomplete);
});
