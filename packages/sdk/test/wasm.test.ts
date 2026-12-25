import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_WASM_THREADS,
  MAX_WASM_THREADS,
  REGTEST_FAUCET_MNEMONIC,
  REGTEST_FAUCET_TRANSPARENT,
  cryptoSmoke,
  defaultThreadCount,
  threadsForCores,
  deriveAccount,
  generateMnemonic,
  initialize,
  parseAddress,
  zip321Uri,
  zip321UriMany,
} from "../src/lab.ts";

const gen = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "generated", "z_wasm_bg.wasm");

test("opt-in binary checkpoints migrate and reopen the same wallet through IndexedDB", async () => {
  const { memoryIndexedDb } = await import("./idb-fixture.ts");
  const { createWasmClient, peekSnapshotBytes } = await import("../src/wasm-client.ts");
  const { readSavedSnapshot } = await import("../src/snapshot-storage.ts");
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const db = memoryIndexedDb();
  const oldDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const oldRange = Object.getOwnPropertyDescriptor(globalThis, "IDBKeyRange");
  Object.defineProperty(globalThis, "indexedDB", { value: db.indexedDB, configurable: true });
  Object.defineProperty(globalThis, "IDBKeyRange", { value: db.IDBKeyRange, configurable: true });
  const newClient = (binarySnapshots: boolean) => createWasmClient({ binarySnapshots, network: "regtest", transport: {
    kind: "fixture", label: "offline", tip: async () => 1, blocks: async () => new Uint8Array(),
  } });
  const unframe = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 8));
  let client = newClient(false);
  try {
    const restored = await client.restore(REGTEST_FAUCET_MNEMONIC, "regtest", 1);
    const legacy = await readSavedSnapshot();
    assert.ok(legacy && unframe(legacy).startsWith("{"));
    await client.dispose();

    client = newClient(true);
    const loaded = await client.loadSavedWallet();
    assert.equal(loaded?.unifiedAddress, restored.unifiedAddress);
    const rotated = await client.nextAddress();
    const saved = await readSavedSnapshot();
    assert.ok(saved);
    assert.equal(unframe(saved), "ZSTKCBR1");
    assert.equal(peekSnapshotBytes(saved)?.unifiedAddress, rotated.unifiedAddress);
    assert.equal(peekSnapshotBytes(saved)?.spendReady, false);
    assert.equal(peekSnapshotBytes(saved.subarray(0, 12)), null);
    await client.dispose();

    client = newClient(false);
    assert.equal((await client.loadSavedWallet())?.unifiedAddress, rotated.unifiedAddress);
    await client.nextAddress();
    const json = await readSavedSnapshot();
    assert.ok(json && unframe(json).startsWith("{"));
  } finally {
    await client.dispose();
    if (oldDb) Object.defineProperty(globalThis, "indexedDB", oldDb);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    if (oldRange) Object.defineProperty(globalThis, "IDBKeyRange", oldRange);
    else Reflect.deleteProperty(globalThis, "IDBKeyRange");
  }
});

test("real engine summaries omit history and keep direct history lookup available", async () => {
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const { createWasmClient } = await import("../src/wasm-client.ts");
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const { WasmWallet } = requireBindings();
  const empty = WasmWallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 1, 0);
  const saved = JSON.parse(new TextDecoder().decode(empty.toSnapshot()));
  empty.free?.();
  const key = `ab${"00".repeat(30)}12`;
  const txid = `12${"00".repeat(30)}ab`;
  saved.txs[key] = {
    minedHeight: 1, receivedZat: 5000, spentZat: 0,
    receivedNotes: 1, spentNotes: 0, hasChange: false, orchardReceived: 5000,
    enhancementComplete: true, memos: ["test history"],
  };
  const bytes = new TextEncoder().encode(JSON.stringify(saved));
  const handle = WasmWallet.fromSnapshot(bytes);
  try {
    const { transactions, ...summary } = JSON.parse(handle.snapshotJson("offline"));
    assert.ok(handle.summaryJson);
    assert.deepEqual(JSON.parse(handle.summaryJson("offline")), summary);
    const found = JSON.parse(handle.historyQuery!(1, "mined", ` ${txid.toUpperCase()} `));
    assert.deepEqual(found, transactions);
    assert.deepEqual(found[0].memos, ["test history"]);
  } finally {
    handle.free?.();
  }
  // Reload through the normal SDK entry point to exercise manifest and summary dispatch.
  const { memoryIndexedDb } = await import("./idb-fixture.ts");
  const { saveWalletSnapshot } = await import("../src/snapshot-storage.ts");
  const db = memoryIndexedDb();
  const oldDb = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const oldRange = Object.getOwnPropertyDescriptor(globalThis, "IDBKeyRange");
  Object.defineProperty(globalThis, "indexedDB", { value: db.indexedDB, configurable: true });
  Object.defineProperty(globalThis, "IDBKeyRange", { value: db.IDBKeyRange, configurable: true });
  const client = createWasmClient({ network: "regtest", transport: {
    kind: "fixture", label: "offline", tip: async () => 1, blocks: async () => new Uint8Array(),
  } });
  try {
    const wallet = WasmWallet.fromSnapshot(bytes);
    try {
      await saveWalletSnapshot(bytes, JSON.parse(wallet.snapshotJson("offline")), () => true);
    } finally {
      wallet.free?.();
    }
    const clonedBefore = db.clonedBytes;
    assert.ok(await client.loadSavedWallet());
    assert.equal(db.clonedBytes - clonedBefore, bytes.byteLength);
    const { transactions, ...summary } = await client.getWallet();
    assert.equal(transactions?.[0]?.txid, txid);
    assert.deepEqual(await client.getWallet({ includeHistory: false }), summary);
  } finally {
    await client.dispose();
    if (oldDb) Object.defineProperty(globalThis, "indexedDB", oldDb);
    else Reflect.deleteProperty(globalThis, "indexedDB");
    if (oldRange) Object.defineProperty(globalThis, "IDBKeyRange", oldRange);
    else Reflect.deleteProperty(globalThis, "IDBKeyRange");
  }
});

test("real Rust branch schedule matches Mainnet NU7 and refuses stale-node spending", async () => {
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const { assertSpendingConsensus } = await import("../src/spend-consensus.ts");
  const branch = requireBindings().consensusBranchId;
  assert.ok(branch, "release engines must expose their transaction consensus schedule");
  assert.equal(branch("mainnet", 3_543_404), "37a5165b");
  assert.equal(branch("mainnet", 3_543_405), "77190ad9");
  assert.equal(branch("mainnet", 3_555_906), "77190ad9");
  assert.equal(branch("testnet", 4_465_025), "37a5165b");
  assert.equal(branch("testnet", 4_465_026), "77190ad9");
  const signal = new AbortController().signal;
  let nodeHeight = 3_555_906, nodeBranch = "77190ad9";
  const transport = { kind: "fixture", label: "local node", tip: async () => nodeHeight,
    blocks: async () => new Uint8Array(), info: async () => ({chain: "main", blockHeight: nodeHeight, consensusBranchId: nodeBranch}) };
  await assertSpendingConsensus(transport, "mainnet", nodeHeight, branch, signal);
  await assert.rejects(assertSpendingConsensus(transport, "mainnet", nodeHeight, () => "37a5165b", signal), /disagree on the active network upgrade/);
  nodeBranch = "37a5165b";
  await assert.rejects(assertSpendingConsensus(transport, "mainnet", nodeHeight, branch, signal), /disagree on the active network upgrade/);
  nodeBranch = "77190ad9";
  await assert.rejects(assertSpendingConsensus(transport, "mainnet", 3_543_403, branch, signal), /network upgrade changed/);
  nodeHeight = 3_543_404; nodeBranch = "37a5165b";
  await assertSpendingConsensus(transport, "mainnet", nodeHeight, branch, signal);
  await assert.rejects(assertSpendingConsensus(transport, "mainnet", nodeHeight, undefined, signal), /cannot verify the node's consensus/);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(assertSpendingConsensus(transport, "mainnet", nodeHeight, branch, cancelled.signal), {name: "AbortError"});
});

test("thread defaults use one worker per physical core, capped", () => {
  assert.equal(MAX_WASM_THREADS, 32);
  assert.equal(DEFAULT_WASM_THREADS, 16);
  const cases: [number, number][] = [[0, 1], [1, 1], [4, 4], [8, 8], [12, 8], [16, 8], [20, 10], [24, 12], [32, 16], [64, 16]];
  for (const [logical, workers] of cases) assert.equal(threadsForCores(logical), workers, `${logical} logical cores`);
  assert.ok(defaultThreadCount() >= 1);
  assert.ok(defaultThreadCount() <= DEFAULT_WASM_THREADS);
});

test("wasm keys: mnemonic, derive, parse, zip321", async (t) => {
  if (!existsSync(gen)) {
    t.skip("run pnpm build:wasm first");
    return;
  }
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  assert.equal(cryptoSmoke(), "zakura-orchard linked");
  const words = generateMnemonic();
  assert.equal(words.split(/\s+/).length, 24);
  const acct = deriveAccount(words, "regtest", 0);
  assert.equal(acct.network, "regtest");
  assert.ok(acct.unifiedAddress.startsWith("uregtest1"));
  assert.equal(parseAddress(acct.unifiedAddress).kind, "unified");
  assert.ok(zip321Uri(acct.unifiedAddress).startsWith("zcash:uregtest1"));

  const faucet = deriveAccount(REGTEST_FAUCET_MNEMONIC, "regtest", 0);
  assert.equal(faucet.transparentAddress, REGTEST_FAUCET_TRANSPARENT);
  // Every address the SDK derives is valid for its own network.
  const { isValidAddress } = await import("../src/runtime.ts");
  for (const net of ["mainnet", "testnet", "regtest"] as const) {
    const a = deriveAccount(words, net, 0);
    assert.ok(isValidAddress(a.unifiedAddress, net), `${net} UA`);
    assert.ok(isValidAddress(a.transparentAddress!, net), `${net} transparent`);
  }
  assert.ok(!isValidAddress(deriveAccount(words, "testnet", 0).unifiedAddress, "regtest"), "testnet UAs are not regtest");
  assert.ok(!isValidAddress(deriveAccount(words, "mainnet", 0).transparentAddress!, "regtest"));
});

test("initialize accepts explicit effective defaults and rejects real configuration changes", async t => {
  if (!existsSync(gen)) { t.skip("run pnpm build:wasm first"); return; }
  const options = { wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false };
  await assert.rejects(initialize({ ...options, regtestNu63Height:150, regtestNu7Height:149 }), /after NU6.3/);
  await assert.rejects(initialize({ ...options, regtestNu7Height:NaN }), /Invalid regtestNu7Height/);
  await initialize(options);
  await assert.rejects(initialize({ ...options, regtestNu7Height:1_000_001 }), /different regtestNu7Height/);
  await initialize({ ...options, preferMulticore: true, threads: defaultThreadCount(), regtestNu63Height: 1_000_000 });
  await assert.rejects(initialize({ ...options, preferMulticore: false }), /different preferMulticore/);
  await assert.rejects(initialize({ ...options, threads: defaultThreadCount() + 1 }), /different threads/);
});

test("a genesis rescan refreshes subtree roots even within the same scan session", async t => {
  if (!existsSync(gen)) { t.skip("run pnpm build:wasm first"); return; }
  const { createWallet } = await import("../src/create-wallet.ts");
  const { memoryWalletStorage } = await import("../src/storage.ts");
  let roots = 0;
  const wallet = await createWallet({ network: "regtest", storage: memoryWalletStorage(),
    prewarmProvingKey: false, server: {
      kind: "fixture", label: "offline", tip: async () => 2, blocks: async () => new Uint8Array(),
      subtreeRoots: async () => { roots++; return []; },
    } });
  t.after(() => wallet.close());
  await wallet.restore(REGTEST_FAUCET_MNEMONIC, { birthday: 1 });
  // Empty fixture blocks stop the scan after its real engine's root setup.
  await assert.rejects(wallet.sync());
  assert.equal(roots, 2);
  await assert.rejects(wallet.sync());
  assert.equal(roots, 2, "an unchanged session should reuse the root cache");
  await wallet.rescan({ birthday: 1 });
  await assert.rejects(wallet.sync());
  assert.equal(roots, 4, "a reset must fetch roots again for the new engine state");
});

test("wasm wallet: snapshot, history, orchard prove", async (t) => {
  if (!existsSync(gen)) {
    t.skip("run pnpm build:wasm first");
    return;
  }
  const { createWasmClient, wasmCapabilities } = await import("../src/wasm-client.ts");
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const caps = wasmCapabilities();
  assert.equal(caps.keys, true);
  assert.equal(caps.sync, true);
  assert.equal(caps.history, true);
  assert.equal(caps.prove, true);
  assert.equal(caps.transparentScan, true);
  assert.equal(caps.transparentOutputs, true);
  assert.equal(caps.multicore, false);
  assert.equal(caps.simd, true);
  assert.ok((caps.threads ?? 1) >= 1);

  const client = createWasmClient({ unlockPolicy: "session",
    network: "regtest",
    transport: {
      kind: "mock",
      label: "mock",
      tip: async () => 2,
      blocks: async () => new Uint8Array(),
    },
  });
  const w = await client.restore(REGTEST_FAUCET_MNEMONIC, "regtest", 1);
  assert.ok(w.unifiedAddress.startsWith("uregtest1"));
  assert.equal(w.birthdayHeight, 1);
  assert.equal(w.scannedHeight, 0);
  assert.equal((await client.history(10)).length, 0);
  assert.equal(client.unlockPolicy(), "session");
  assert.equal(client.hasSpendingSeed(), true);
  assert.equal(await client.supportsTransparentSend(), true);
  assert.equal(await client.supportsTexSend(), true);
  // Valid ZIP-320 regtest TEX for the 0x03*20 pubkey hash.
  const texRegtest = "texregtest1qvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrn69j88";
  await assert.rejects(client.estimateTexFee(w.unifiedAddress, "0.1"), /TEX/i);
  await assert.rejects(client.estimateTexFee(texRegtest, "0"), /greater than zero/i);
  await assert.rejects(client.estimateTexFee(texRegtest, "0.1"), /sync required|insufficient/i);
  await assert.rejects(client.sendTex(w.unifiedAddress, "0.1"), /TEX/i);
  await assert.rejects(client.estimateTransparentFee(w.unifiedAddress, "0.1"), /bare transparent|P2PKH|P2SH/i);
  await assert.rejects(client.estimateTransparentFee(REGTEST_FAUCET_TRANSPARENT, "0"), /greater than zero/i);
  await assert.rejects(client.estimateTransparentFee(`zcash:${REGTEST_FAUCET_TRANSPARENT}?amount=0.1`, "0.1"), /transparent|invalid/i);
  await assert.rejects(client.estimateTransparentFee(REGTEST_FAUCET_TRANSPARENT, "0.1"), /sync required|insufficient/i);

  const ufvk = deriveAccount(REGTEST_FAUCET_MNEMONIC, "regtest", 0).ufvk;
  const view = await client.restoreUfvk(ufvk, "regtest", 1);
  assert.equal(view.viewOnly, true);
  assert.equal(client.hasSpendingSeed(), false);
  await client.attachSeed(REGTEST_FAUCET_MNEMONIC);
  assert.equal(client.hasSpendingSeed(), true);
  await assert.rejects(
    () => client.attachSeed("legal winner thank year wave sausage worth useful legal winner thank yellow"),
    /match|viewing key/i,
  );
  await assert.rejects(() => client.sync(), /empty compact-block blob|sync incomplete/i);
  await assert.rejects(() => client.shield(), /transparent scan|GetAddressUtxos|utxo/i);
  await assert.rejects(
    () => client.send("uregtest1abc", "0.0001"),
    /insufficient|sync required|invalid address|broadcast/i,
  );
  await assert.rejects(
    () => client.send(REGTEST_FAUCET_TRANSPARENT, "0.0001"),
    /transparent send is not supported|invalid address/i,
  );
  try {
    const max = await client.maxSend();
    assert.equal(max.maxSendZat, 0);
  } catch (e) {
    assert.match(String(e instanceof Error ? e.message : e), /cannot estimate|sync required|insufficient|no wasm/i);
  }
  const syncs: string[] = [];
  const off = client.on("sync", (e) => syncs.push(e.stage));
  off();
  assert.equal(typeof client.off, "function");
  const multi = zip321UriMany([
    { address: w.unifiedAddress, amountZec: "0.0001" },
    { address: REGTEST_FAUCET_TRANSPARENT, amountZec: "0.0001" },
  ]);
  await assert.rejects(
    () => client.send(multi, ""),
    /transparent send is not supported|invalid address/i,
  );
  const next = await client.nextAddress();
  assert.ok(next.unifiedAddress.startsWith("uregtest1"));
  assert.notEqual(next.unifiedAddress, w.unifiedAddress);

  const cleared = await client.resetScan();
  assert.equal(cleared.unifiedAddress, next.unifiedAddress);
  assert.equal(cleared.birthdayHeight, 1);
  assert.equal(cleared.scannedHeight, 0);
  assert.equal((await client.history(10)).length, 0);
  assert.equal(client.hasSpendingSeed(), true);
});

for (const failure of ["missing", "unavailable", "wrong-height", "wrong-network"] as const) {
  test(`strict custom transport refuses ${failure} birthday frontier before requesting blocks`, async t => {
    assert.ok(existsSync(gen), "build the production WASM engine before this boundary test");
    const { createWallet } = await import("../src/create-wallet.ts");
    const { memoryWalletStorage } = await import("../src/storage.ts");
    const storage = memoryWalletStorage();
    let blocks = 0;
    let frontierSignal: AbortSignal | undefined;
    const treeState = failure === "missing" ? undefined : async (height: number, signal?: AbortSignal) => {
      frontierSignal = signal;
      assert.equal(height, 1);
      if (failure === "unavailable") throw new Error("fixture frontier unavailable");
      return { height: failure === "wrong-height" ? 0 : 1, hash: "01".repeat(32),
        network: failure === "wrong-network" ? "testnet" : "regtest" };
    };
    const wallet = await createWallet({ network: "regtest", storage,
      requireBirthdayTreeState: true, prewarmProvingKey: false, memoFetch: "on-demand", transparentScan: "off",
      server: { kind: "custom-only", label: "custom fixture", tip: async () => 2,
        blocks: async () => { blocks++; throw new Error("unexpected blocks"); }, treeState } });
    t.after(() => wallet.close());
    await wallet.restore(REGTEST_FAUCET_MNEMONIC, { birthday: 2 });
    const before = await wallet.getWallet();
    await assert.rejects(wallet.sync(), /requires a birthday tree state|required birthday tree state/);
    assert.equal(blocks, 0);
    if (failure !== "missing") assert.ok(frontierSignal);
    const after = await wallet.getWallet();
    assert.equal(after.scannedHeight, before.scannedHeight);
    assert.equal(after.unifiedAddress, before.unifiedAddress);
    assert.equal(after.treesReady, false);
    await wallet.close();
  });
}

test("strict custom transport cold restore and incremental sync use only supplied capabilities", async t => {
  assert.ok(existsSync(gen), "build the production WASM engine before this boundary test");
  const { createWallet } = await import("../src/create-wallet.ts");
  const { memoryWalletStorage } = await import("../src/storage.ts");
  const calls: string[] = [];
  let tip = 2;
  const block = (height: number) => {
    const protobuf = Uint8Array.from([16, height, 26, 32, ...Array(32).fill(height),
      34, 32, ...Array(32).fill(height - 1), 40, 1]);
    const frame = new Uint8Array(protobuf.length + 4);
    new DataView(frame.buffer).setUint32(0, protobuf.length, false);
    frame.set(protobuf, 4);
    return frame;
  };
  const wallet = await createWallet({ network: "regtest", storage: memoryWalletStorage(),
    requireBirthdayTreeState: true, verifyChainTip: true, prewarmProvingKey: false,
    memoFetch: "on-demand", transparentScan: "off", server: {
      kind: "custom-only", label: "custom fixture",
      tip: async signal => { assert.ok(signal); calls.push("tip"); return tip; },
      treeState: async (height, signal) => {
        assert.ok(signal); calls.push(`tree:${height}`);
        return { height, hash: "01".repeat(32), network: "regtest" };
      },
      blocks: async (start, end, signal) => {
        assert.ok(signal); calls.push(`blocks:${start}-${end}`);
        assert.equal(start, end);
        return block(start);
      },
    } });
  t.after(() => wallet.close());
  await wallet.restore(REGTEST_FAUCET_MNEMONIC, { birthday: 2 });
  const cold = await wallet.sync();
  assert.equal(cold.scannedHeight, 2);
  assert.equal(cold.treesReady, true);
  assert.deepEqual(calls, ["tip", "tip", "tree:1", "blocks:2-2"]);
  calls.length = 0;
  tip = 3;
  const incremental = await wallet.sync();
  assert.equal(incremental.scannedHeight, 3);
  assert.deepEqual(calls, ["tip", "blocks:3-3"]);
  // Same-tip verifyChainTip still fetches the overlap block to detect equal-height reorgs.
  calls.length = 0;
  await wallet.sync();
  assert.deepEqual(calls, ["tip", "blocks:3-3"]);
  await wallet.close();
});

test("real WASM upgrades a legacy cold snapshot and refuses an unrelated first block", async () => {
  assert.ok(existsSync(gen), "build the production WASM engine before this upgrade test");
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const Wallet = requireBindings().WasmWallet;
  const initial = Wallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 12, 0);
  let bytes: Uint8Array;
  try {
    assert.equal(typeof initial.applyTreeState, "function");
    initial.applyTreeState?.(JSON.stringify({ height: 11, hash: `01${"00".repeat(31)}`, network: "regtest" }));
    bytes = initial.toSnapshot();
  } finally { initial.free?.(); }
  const legacy = JSON.parse(new TextDecoder().decode(bytes));
  legacy.blockHashes = {};
  const restored = Wallet.fromSnapshot(new TextEncoder().encode(JSON.stringify(legacy)));
  try {
    const snapshot = JSON.parse(new TextDecoder().decode(restored.toSnapshot()));
    assert.equal(snapshot.blockHashes["11"], `${"00".repeat(31)}01`);
    assert.equal(snapshot.unifiedAddress, legacy.unifiedAddress);
    assert.equal(snapshot.scannedHeight, 11);
    const protobuf = Uint8Array.from([16, 12, 26, 32, ...Array(32).fill(12),
      34, 32, ...Array(32).fill(3), 40, 1]);
    const frame = new Uint8Array(protobuf.length + 4);
    new DataView(frame.buffer).setUint32(0, protobuf.length, false);
    frame.set(protobuf, 4);
    assert.throws(() => restored.applyCompactBlocks(frame));
    assert.equal(restored.scannedHeight(), 11);
  } finally { restored.free?.(); }
});

test("real WASM refuses omitted and short compact hashes before snapshot mutation", async () => {
  assert.ok(existsSync(gen), "build the production WASM engine before this boundary test");
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const Wallet = requireBindings().WasmWallet;
  const initial = Wallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 12, 0);
  let seeded: Uint8Array;
  try {
    initial.applyTreeState?.(JSON.stringify({ height: 11, hash: "01".repeat(32), network: "regtest" }));
    seeded = initial.toSnapshot();
  } finally { initial.free?.(); }
  for (const length of [0, 1, 31, 33]) {
    for (const parent of [false, true]) {
      const hash = Array(parent ? 32 : length).fill(12);
      const previous = Array(parent ? length : 32).fill(1);
      const protobuf = Uint8Array.from([16, 12, 26, hash.length, ...hash,
        34, previous.length, ...previous, 40, 1]);
      const frame = new Uint8Array(protobuf.length + 4);
      new DataView(frame.buffer).setUint32(0, protobuf.length, false);
      frame.set(protobuf, 4);
      const wallet = Wallet.fromSnapshot(seeded);
      try {
        assert.throws(() => wallet.applyCompactBlocks(frame), /hash and prev_hash must be 32 bytes/);
        assert.deepEqual(wallet.toSnapshot(), seeded);
      } finally { wallet.free?.(); }
    }
  }
});

for (const failure of ["frontier", "subtree-root"] as const) {
  test(`strict ${failure} decode failure preserves saved wallet and a corrected ordinary retry succeeds`, async t => {
  assert.ok(existsSync(gen), "build the production WASM engine before this recovery test");
  const { createWallet } = await import("../src/create-wallet.ts");
  const { memoryWalletStorage } = await import("../src/storage.ts");
  const { readSavedSnapshot } = await import("../src/snapshot-storage.ts");
  let malformed = true;
  let blocks = 0;
  const wallet = await createWallet({ network: "regtest", storage: memoryWalletStorage(),
    requireBirthdayTreeState: true, memoFetch: "on-demand", transparentScan: "off", prewarmProvingKey: false,
    server: { kind: "custom-only", label: "retry fixture", tip: async () => 2,
      treeState: async height => ({ height, network: "regtest", hash: "01".repeat(32), saplingTree: malformed && failure === "frontier" ? "zz" : "" }),
      subtreeRoots: async protocol => malformed && failure === "subtree-root" && protocol === "sapling" ? [{ completingHeight: 1, rootHash: "ff".repeat(32) }] : [],
      blocks: async () => {
        blocks++;
        const bytes = Uint8Array.from([16, 2, 26, 32, ...Array(32).fill(2), 34, 32, ...Array(32).fill(1), 40, 1]);
        const frame = new Uint8Array(bytes.length + 4);
        new DataView(frame.buffer).setUint32(0, bytes.length, false);
        frame.set(bytes, 4);
        return frame;
      },
    } });
  t.after(() => wallet.close());
  const initial = await wallet.restore(REGTEST_FAUCET_MNEMONIC, { birthday: 2 });
  const saved = await readSavedSnapshot();
  assert.ok(saved);
  await assert.rejects(wallet.sync(), failure === "frontier" ? /required birthday tree state/ : /root|invalid|decode/i);
  assert.equal(blocks, failure === "frontier" ? 0 : 1);
  const afterFailure = await readSavedSnapshot();
  assert.ok(afterFailure && saved.every((byte, index) => afterFailure[index] === byte) && afterFailure.length === saved.length, "failed frontier changed saved wallet bytes");
  malformed = false;
  const restored = await wallet.sync();
  assert.equal(restored.scannedHeight, 2);
  assert.equal(restored.unifiedAddress, initial.unifiedAddress);
  assert.equal(restored.birthdayHeight, 2);
  assert.equal(blocks, failure === "frontier" ? 1 : 2);
});
}

test("scanned legacy reorg restores its birthday anchor before accepting any replacement block", async () => {
  assert.ok(existsSync(gen), "build the production WASM engine before this reorg test");
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const Wallet = requireBindings().WasmWallet;
  const frame = (height: number, hash: number, previous: number) => {
    const bytes = Uint8Array.from([16, height, 26, 32, ...Array(32).fill(hash), 34, 32, ...Array(32).fill(previous), 40, 1]);
    const framed = new Uint8Array(bytes.length + 4);
    new DataView(framed.buffer).setUint32(0, bytes.length, false);
    framed.set(bytes, 4);
    return framed;
  };
  const initial = Wallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 12, 0);
  let legacy: { blockHashes: Record<string, string>; unifiedAddress: string; nextDiversifier: unknown };
  try {
    initial.applyTreeState?.(JSON.stringify({ height: 11, hash: "01".repeat(32), network: "regtest" }));
    initial.applyCompactBlocks(frame(12, 12, 1));
    initial.applyCompactBlocks(frame(13, 13, 12));
    initial.applyCompactBlocks(frame(14, 14, 13));
    legacy = JSON.parse(new TextDecoder().decode(initial.toSnapshot()));
    delete legacy.blockHashes["11"];
  } finally { initial.free?.(); }
  const restored = Wallet.fromSnapshot(new TextEncoder().encode(JSON.stringify(legacy)));
  try {
    assert.equal(restored.scannedHeight(), 14);
    const before = JSON.parse(new TextDecoder().decode(restored.toSnapshot()));
    assert.equal(before.blockHashes["11"], undefined, "warm restore must not widen retained history");
    assert.throws(() => restored.applyCompactBlocks(frame(14, 90, 3)), /reorg/);
    assert.equal(restored.scannedHeight(), 11);
    const rewound = JSON.parse(new TextDecoder().decode(restored.toSnapshot()));
    assert.equal(rewound.blockHashes["11"], "01".repeat(32));
    assert.throws(() => restored.applyCompactBlocks(frame(12, 91, 3)), /reorg/);
    assert.equal(restored.scannedHeight(), 11);
    restored.applyCompactBlocks(frame(12, 12, 1));
    assert.equal(restored.scannedHeight(), 12);
    const corrected = JSON.parse(new TextDecoder().decode(restored.toSnapshot()));
    assert.equal(corrected.unifiedAddress, legacy.unifiedAddress);
    assert.equal(corrected.nextDiversifier, legacy.nextDiversifier);
  } finally { restored.free?.(); }
});

test("strict cold scan downloads blocks while optional subtree roots are still pending", async t => {
  assert.ok(existsSync(gen), "build the production WASM engine before this overlap test");
  const { createWallet } = await import("../src/create-wallet.ts");
  const { memoryWalletStorage } = await import("../src/storage.ts");
  let releaseRoots!: () => void;
  const rootsAnswer = new Promise<void>(resolve => { releaseRoots = resolve; });
  let rootsStarted!: () => void;
  const rootsReady = new Promise<void>(resolve => { rootsStarted = resolve; });
  let blockStarted!: () => void;
  const blockReady = new Promise<void>(resolve => { blockStarted = resolve; });
  let frontierVerified = false;
  const wallet = await createWallet({ network: "regtest", storage: memoryWalletStorage(),
    requireBirthdayTreeState: true, memoFetch: "on-demand", transparentScan: "off", prewarmProvingKey: false,
    server: { kind: "custom-only", label: "overlapped roots fixture", tip: async () => 2,
      treeState: async height => { frontierVerified = true; return { height, hash: "01".repeat(32), network: "regtest" }; },
      subtreeRoots: async () => { rootsStarted(); await rootsAnswer; return []; },
      blocks: async () => {
        assert.equal(frontierVerified, true);
        blockStarted();
        const bytes = Uint8Array.from([16, 2, 26, 32, ...Array(32).fill(2), 34, 32, ...Array(32).fill(1), 40, 1]);
        const frame = new Uint8Array(bytes.length + 4);
        new DataView(frame.buffer).setUint32(0, bytes.length, false);
        frame.set(bytes, 4); return frame;
      },
    } });
  t.after(() => wallet.close());
  await wallet.restore(REGTEST_FAUCET_MNEMONIC, { birthday: 2 });
  const syncing = wallet.sync();
  await rootsReady;
  try {
    await Promise.race([blockReady, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("optional roots delayed first block request")), 500))]);
  } finally { releaseRoots(); await syncing; }
});

test("real WASM knows what a payment spends, shortens its life, and tells unknown from unspent", async () => {
  assert.ok(existsSync(gen), "build the production WASM engine before this test");
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const Wallet = requireBindings().WasmWallet;
  const w = Wallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 1, 0);
  try {
    const unknown = [`orchard:${"ab".repeat(32)}`, `transparent:${"ab".repeat(32)}:0`];
    assert.deepEqual(JSON.parse(w.inputsSpent!(JSON.stringify(unknown))).spent, [null, null]);
    for (const bad of ["[]", "{", JSON.stringify(["orchard:abab"])])
      assert.throws(() => w.inputsSpent!(bad), (error) => /invalid payment input/.test(String(error)) && !String(error).includes("abab"));
    assert.throws(() => w.paymentInputs!("ab".repeat(32)), /unknown_payment/);
    // Before scanning any block, receivedAt returns null for our own address and rejects invalid/0.
    const snap = JSON.parse(w.snapshotJson("")) as { unifiedAddress: string };
    assert.equal(JSON.parse(w.receivedAt!(snap.unifiedAddress, 1_000)), null);
    assert.throws(() => w.receivedAt!(snap.unifiedAddress, 0), /positive integer/);
    assert.throws(() => w.receivedAt!("not-an-address", 1), /invalid wallet address/);
  } finally { w.free?.(); }
});
