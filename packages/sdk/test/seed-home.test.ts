import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, before, type TestContext } from "node:test";
import { WalletError } from "@z-stack/core";
import { createWallet, type Wallet, type WalletOptions } from "../src/create-wallet.ts";
import { memoryWalletStorage } from "../src/storage.ts";
import { attachWasmBindings, callerSeedProbe } from "../src/wasm-client.ts";
import { initialize, deriveAccount } from "../src/runtime.ts";
import { attachScanWorker, forgetScanWorkerWallet, restartScanWorker, workerScanSession } from "../src/scan-host.ts";
import { advanceWalletGeneration, readSavedSnapshotRecord, saveWalletSnapshot } from "../src/snapshot-storage.ts";
import { runtimeState } from "../src/wasm-client-coordination.ts";
import { createWorkerSeed, NO_HELD_SEED, proveOnWallet } from "../src/worker-seed.ts";

// Public BIP-39 fixtures; no network, real money, environment or private secrets.
const words = [...Array(23).fill("abandon"), "art"].join(" ");
const otherWords = [...Array(11).fill("legal"), "winner"].join(" ");
const txid = "ab".repeat(32);
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));
const code = (expected: string) => (error: unknown) => error instanceof WalletError && error.code === expected;
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

before(async () => initialize({ wasmModule: readFileSync(new URL("../src/generated/z_wasm_bg.wasm", import.meta.url)),
  prewarmProveWorker: false, prewarmProvingKey: false }));

/** `owner` is the phrase whose viewing key this wallet has (default `words`). */
type State = { address: string; pending: boolean; viewOnly: boolean; owner?: string };
type Handle = ReturnType<typeof makeHandle>;

/** Engine-shaped wallet whose viewing key matches its `owner` phrase only. */
function makeHandle(initial: State, ufvk: string, failProof: { next: boolean }) {
  const state = { ...initial };
  const owner = () => state.owner ?? words;
  const prove = (secret: string) => {
    if (secret !== owner()) throw new Error("seed does not match this wallet");
    if (failProof.next) { failProof.next = false; throw new Error("insufficient funds for this fixture"); }
    state.pending = true;
    return JSON.stringify({ hex: "synthetic-transaction", txid });
  };
  return {
    state,
    free() {},
    toSnapshot: () => encode(state),
    snapshotJson: () => JSON.stringify({ network: "regtest", unifiedAddress: state.address, ufvk, viewOnly: state.viewOnly,
      birthdayHeight: 1, scannedHeight: 10, balance: { totalAvailable: state.pending ? 0 : 10, orchardAvailable: state.pending ? 0 : 10, transparentAvailable: 0 } }),
    scannedHeight: () => 10,
    birthday: () => 1,
    nextHeight: () => 11,
    rescanFrom() {},
    history: () => JSON.stringify(state.pending ? [{ txid, status: "pending" }] : []),
    historyQuery: () => JSON.stringify(state.pending ? [{ txid, status: "pending" }] : []),
    pendingRawTxs: () => JSON.stringify(state.pending ? ["synthetic-transaction"] : []),
    pendingSubmissions: () => JSON.stringify(state.pending ? [{ txid, hex: "synthetic-transaction" }] : []),
    memoEnhancementTxids: () => "[]",
    attachSeed(secret: string) {
      if (secret !== owner()) throw new Error("those words do not match this wallet's viewing key");
      state.viewOnly = false;
    },
    proveSend: (secret: string) => prove(secret),
    proveTexSend: (secret: string) => { const hex = JSON.parse(prove(secret)).hex; return JSON.stringify([{ txid, hex }]); },
    proveTransparentSend: (secret: string) => prove(secret),
    proveShield: (secret: string) => prove(secret),
    estimateTransparentFee: () => JSON.stringify({ feeZat: 10_000 }),
    abandonExpired() { state.pending = false; return true; },
  };
}

type Posted = Record<string, unknown> & { id: number; op: string };

/**
 * A scan worker on the real protocol. Its seed handling and proof dispatch are
 * the modules scan.worker.ts uses; only message routing is reproduced here.
 */
class SeedWorker extends EventTarget {
  log: Posted[] = [];
  seed = createWorkerSeed();
  wallet: Handle | null = null;
  terminated = 0;
  /** Ops that fail once, the next time they arrive. */
  failOnce = new Set<string>();
  constructor(readonly fixture: Fixture, readonly mode: "single-thread" | "multi-thread" = "single-thread") { super(); }
  postMessage(message: Posted) {
    this.log.push(message);
    let data: Record<string, unknown>;
    try { data = this.handle(message); }
    catch (error) { data = { error: error instanceof Error ? error.message : String(error) }; }
    queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: { id: message.id, ...data } })));
  }
  replace(next: Handle | null, keep = false) { this.wallet = next; this.seed.replace(next, keep); }
  need(): Handle { if (!this.wallet) throw new Error("no wasm wallet in scan worker"); return this.wallet; }
  handle(m: Posted): Record<string, unknown> {
    if (this.failOnce.delete(m.op)) throw new Error(`fixture: ${m.op} failed`);
    switch (m.op) {
      case "init": return { mode: this.mode, threads: 1 };
      case "create": this.replace(this.fixture.make()); return { ok: true };
      case "fromSnapshot": this.replace(this.fixture.revive(new Uint8Array(m.snapshot as ArrayBuffer)), m.keepSeed === true); return { ok: true, seedHeld: this.seed.held() };
      case "forget": this.replace(null); return { ok: true };
      case "holdSeed": this.seed.hold(this.need(), String(m.mnemonic ?? "")); return { ok: true, seedHeld: true };
      case "dropSeed": this.seed.drop(); return { ok: true, seedHeld: false };
      case "attachSeed": this.need().attachSeed(String(m.mnemonic ?? "")); return { ok: true };
      case "prove": {
        const wallet = this.need();
        return m.heldSeed ? this.seed.spend(phrase => proveOnWallet(wallet, m, phrase), m.dropSeed === true)
          : proveOnWallet(wallet, m, String(m.mnemonic ?? ""));
      }
      case "meta": return { scanned: 10, birthday: 1, nextHeight: 11, transparentAddress: "tmFixture" };
      case "snapshotJson": return { json: this.need().snapshotJson() };
      case "toSnapshot": return { snapshot: this.need().toSnapshot().slice().buffer };
      case "persistenceSnapshot": return { snapshot: this.need().toSnapshot().slice().buffer, json: this.need().snapshotJson() };
      case "history": return { json: this.need().history() };
      case "historyQuery": return { json: this.need().historyQuery() };
      case "pendingRawTxs": return { json: this.need().pendingRawTxs() };
      case "pendingSubmissions": return { json: this.need().pendingSubmissions() };
      case "memoEnhancementTxids": return { json: "[]" };
      case "supportsTransparentSend": return { supported: true };
      case "supportsTexSend": return { supported: true };
      case "estimateTransparentFee": return { json: this.need().estimateTransparentFee() };
      case "applyUtxos": return { n: 0 };
      case "unverifiedTransparentHeights": return { json: "[]" };
      case "rescanFrom": return {};
      case "resetScan": return { ok: true };
      case "privateTransparentSnapshot": return { snapshot: this.need().toSnapshot().slice().buffer, json: this.need().snapshotJson() };
      case "privateTransparent": return { blob: new ArrayBuffer(0) };
      case "hardware":
        if (m.action === "rollback") { this.need().abandonExpired(); return { n: 1 }; }
        throw new Error(`fake scan worker: hardware ${String(m.action)}`);
      default: throw new Error(`fake scan worker: unhandled ${m.op}`);
    }
  }
  terminate() { this.terminated++; }
  /** Every message that carried a phrase-shaped field or the phrase itself. */
  phraseMessages(phrase = words): string[] {
    return this.log.filter(m => "mnemonic" in m || JSON.stringify(m, (_k, v) => v instanceof ArrayBuffer ? undefined : v).includes(phrase)).map(m => m.op);
  }
  ops(): string[] { return this.log.map(m => m.op); }
}

type Fixture = ReturnType<typeof fixture>;

function fixture(t: TestContext) {
  const storage = memoryWalletStorage();
  const ufvk = deriveAccount(words, "regtest").ufvk;
  const failProof = { next: false };
  let serial = 0;
  const handles: Handle[] = [];
  const make = () => { const h = makeHandle({ address: `fixture-${++serial}`, pending: false, viewOnly: false }, ufvk, failProof); handles.push(h); return h; };
  const revive = (bytes: Uint8Array) => { const h = makeHandle(decode(bytes) as State, ufvk, failProof); handles.push(h); return h; };
  attachWasmBindings({ generateMnemonic: () => words, WasmWallet: { create: make, fromSnapshot: revive } } as never);
  let wallet: Wallet | undefined;
  const self = {
    storage, make, revive, failProof, ufvk,
    async worker(mode: "single-thread" | "multi-thread" = "single-thread") {
      const worker = new SeedWorker(self, mode);
      await attachScanWorker(worker as unknown as Worker, { threads: 1, preferMulticore: mode === "multi-thread" });
      return worker;
    },
    async open(extra: Partial<WalletOptions> = {}) {
      wallet = await createWallet({ network: "regtest", storage, prewarmProvingKey: false,
        server: { kind: "fixture", label: "offline", tip: async () => 10, blocks: async () => new Uint8Array(),
          submit: async () => txid, utxos: async () => [] }, ...extra });
      return wallet;
    },
  };
  t.after(async () => { await wallet?.close().catch(() => {}); await forgetScanWorkerWallet(); });
  return self;
}

const holdsCallerSeed = (wallet: Wallet) => {
  const probe = callerSeedProbe.get(wallet);
  assert.ok(probe, "test seam is registered");
  return probe() || runtimeState.moduleSpendingSeed !== null;
};

test("worker seed holder verifies, spends, drops and re-verifies on restore", () => {
  const seed = createWorkerSeed();
  const ufvkWallet = { attachSeed(secret: string) { if (secret !== words) throw new Error("those words do not match this wallet's viewing key"); } };
  assert.throws(() => seed.hold(ufvkWallet, otherWords), /do not match/);
  assert.equal(seed.held(), false, "a rejected phrase is not kept");
  seed.hold(ufvkWallet, ` ${words} `);
  assert.equal(seed.held(), true);
  assert.equal(seed.spend(phrase => phrase), words, "the held phrase is trimmed and used");
  assert.equal(seed.held(), true);
  assert.throws(() => seed.spend(() => { throw new Error("prove failed"); }, true), /prove failed/);
  assert.equal(seed.held(), false, "each-spend drops even when the proof fails");
  assert.throws(() => seed.spend(phrase => phrase), new RegExp(NO_HELD_SEED.slice(0, 24)));
  seed.hold(ufvkWallet, words);
  seed.replace(ufvkWallet, true);
  assert.equal(seed.held(), true, "restoring the same wallet keeps a re-verified phrase");
  seed.replace({ attachSeed() { throw new Error("those words do not match this wallet's viewing key"); } }, true);
  assert.equal(seed.held(), false, "a different wallet drops it");
  seed.hold(ufvkWallet, words);
  seed.replace(ufvkWallet);
  assert.equal(seed.held(), false, "a plain replacement drops it");
  seed.hold(ufvkWallet, words);
  seed.replace(null, true);
  assert.equal(seed.held(), false, "forget drops it");
});

test("seedHome session refuses an environment without a scan worker", async t => {
  const f = fixture(t);
  await assert.rejects(f.open({ seedHome: "session" }), (error: unknown) =>
    error instanceof WalletError && /scan worker/.test(error.message) && /seedHome "caller"/.test(error.message));
  await assert.rejects(f.open({ seedHome: "elsewhere" as never }), /seedHome must be/);
  // Default and explicit caller homes need no worker.
  const wallet = await f.open({ seedHome: "caller" });
  await wallet.create({ birthday: 1 });
  await wallet.close();
});

for (const mode of ["single-thread", "multi-thread"] as const) {
  test(`seedHome session: create, spend and lock keep no phrase on the calling thread (${mode})`, async t => {
    const f = fixture(t);
    const worker = await f.worker(mode);
    const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
    const created = await wallet.create({ birthday: 1 });
    assert.equal(created.recoveryPhrase, words, "create returns the new phrase once");
    assert.equal(holdsCallerSeed(wallet), false, "client keeps no phrase after create");
    assert.equal(worker.seed.held(), true, "the worker holds the verified phrase");
    assert.equal(wallet.hasSpendingSeed(), true);
    assert.equal((await wallet.getWallet()).viewOnly, false);
    assert.deepEqual(worker.phraseMessages(), ["create", "holdSeed"], "only wallet creation and the hand-off carry the phrase");

    const sent = await wallet.send("fixture", "0.00005");
    assert.equal(sent.txid, txid);
    const proofs = worker.log.filter(m => m.op === "prove");
    assert.equal(proofs.length, 1, "the scan worker proves, on either thread mode");
    assert.equal(proofs[0]!.heldSeed, true);
    assert.equal("mnemonic" in proofs[0]!, false, "a spend posts no phrase");
    assert.equal(runtimeState.proveWorkerStarted, false, "the stateless prove worker is never used");
    assert.deepEqual(worker.phraseMessages(), ["create", "holdSeed"]);
    assert.equal(wallet.hasSpendingSeed(), true, "session policy keeps the worker's phrase");

    wallet.lock();
    assert.equal(wallet.hasSpendingSeed(), false, "lock reports locked at once");
    await settle();
    assert.equal(worker.ops().at(-1), "dropSeed");
    assert.equal(worker.seed.held(), false, "lock clears the worker's phrase");
    await assert.rejects(wallet.send("fixture", "0.00005"), code("seed_locked"));
    assert.equal(worker.log.filter(m => m.op === "prove").length, 1, "a locked spend never reaches the worker");
    assert.equal(holdsCallerSeed(wallet), false);
  });
}

test("seedHome session: restore, attachSeed and unlocker hand the phrase to the worker only", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  let unlocks = 0;
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session", unlocker: {
    async unlock({ ufvk }) { unlocks++; assert.equal(ufvk, f.ufvk); return words; },
  } });
  await wallet.restore(words, { birthday: 1 });
  assert.equal(holdsCallerSeed(wallet), false, "restore keeps no phrase on the client");
  assert.equal(worker.seed.held(), true);
  assert.equal(wallet.hasSpendingSeed(), true);
  wallet.lock();
  await settle();
  assert.equal(worker.seed.held(), false);

  await assert.rejects(wallet.unlock(otherWords), /do not match|invalid/);
  assert.equal(wallet.hasSpendingSeed(), false, "a wrong phrase is not kept anywhere");
  assert.equal(worker.seed.held(), false);

  // Vault and passkey unlockers yield the phrase on this thread; it is forwarded and dropped.
  await wallet.unlock();
  assert.equal(unlocks, 1);
  assert.equal(worker.seed.held(), true);
  assert.equal(holdsCallerSeed(wallet), false, "unlock keeps no phrase on the client");
  wallet.lock();
  await wallet.unlock(Promise.resolve(words));
  assert.equal(worker.seed.held(), true);
  assert.equal(holdsCallerSeed(wallet), false);
  assert.ok(worker.log.filter(m => m.op === "holdSeed").length >= 3);
  assert.equal(worker.log.some(m => m.op === "attachSeed"), false, "session home verifies through holdSeed");
});

test("seedHome session: each-spend drops the worker's phrase after every spend", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session" });
  await wallet.create({ birthday: 1 });
  assert.equal(worker.seed.held(), false, "each-spend creation leaves the worker locked");
  assert.equal(wallet.hasSpendingSeed(), false);
  await wallet.unlock(words);
  assert.equal(worker.seed.held(), true);
  await wallet.send("fixture", "0.00005");
  const proof = worker.log.find(m => m.op === "prove")!;
  assert.equal(proof.dropSeed, true, "the proof request asks the worker to drop its phrase");
  await settle();
  assert.equal(worker.seed.held(), false);
  assert.equal(wallet.hasSpendingSeed(), false);
  await assert.rejects(wallet.send("fixture", "0.00005"), code("seed_locked"));
});

test("seedHome session: sendTex, sendTransparent and shield prove with the worker's phrase", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session", transparentScan: "off" });
  await wallet.create({ birthday: 1 });
  const pending = async () => {
    // Free the fixture's notes between payments.
    worker.wallet!.state.pending = false;
  };
  await wallet.sendTex("texregtest1fixture", "0.00005");
  await pending();
  await wallet.sendTransparent("tmFixtureDestination", "0.00005");
  await pending();
  await wallet.shield(1);
  const proofs = worker.log.filter(m => m.op === "prove");
  assert.deepEqual(proofs.map(m => m.kind), ["sendTex", "sendTransparent", "shield"]);
  for (const proof of proofs) {
    assert.equal(proof.heldSeed, true);
    assert.equal("mnemonic" in proof, false);
  }
  assert.deepEqual(worker.phraseMessages(), ["create", "holdSeed"]);
  assert.equal(holdsCallerSeed(wallet), false);
});

test("seedHome session: a failed proof rolls back without losing the verified phrase", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  f.failProof.next = true;
  await assert.rejects(wallet.send("fixture", "0.00005"), code("insufficient_funds"));
  const restore = worker.log.filter(m => m.op === "fromSnapshot").at(-1);
  assert.equal(restore?.keepSeed, true, "rollback restores the spend's own backup");
  assert.equal(worker.seed.held(), true, "the worker re-verified its phrase against the backup");
  assert.equal(wallet.hasSpendingSeed(), true);
  await wallet.send("fixture", "0.00005");
});

test("seedHome session: a replaced scan worker reports locked and never receives the phrase", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  assert.equal(wallet.hasSpendingSeed(), true);
  const next = new SeedWorker(f);
  await restartScanWorker(() => next as unknown as Worker);
  assert.equal(worker.terminated, 1);
  assert.equal(wallet.hasSpendingSeed(), false, "the old worker's phrase died with it");
  await assert.rejects(wallet.send("fixture", "0.00005"), code("seed_locked"));
  assert.equal(next.log.some(m => m.op === "prove"), false);
  assert.deepEqual(next.phraseMessages(), [], "the successor was never handed the phrase");
  assert.equal(holdsCallerSeed(wallet), false, "and the client never fell back to keeping it");
  await wallet.unlock(words);
  assert.equal(next.seed.held(), true, "unlocking again hands it to the new worker");
  assert.equal(wallet.hasSpendingSeed(), true);
});

/** Another tab saves the same wallet generation with `state`. */
async function otherTabSaves(f: Fixture, state: State) {
  const record = await readSavedSnapshotRecord();
  assert.ok(record);
  await saveWalletSnapshot(encode(state), { network: "regtest", unifiedAddress: state.address,
    ufvk: f.ufvk, birthdayHeight: 1, scannedHeight: 10, balance: { totalAvailable: 10, orchardAvailable: 10 } }, () => true, record.generation, record.key);
}

test("seedHome session: another tab's save, rescan and reset scan keep the phrase after re-checking it", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  assert.equal(wallet.hasSpendingSeed(), true);

  await otherTabSaves(f, { address: "other-tab", pending: false, viewOnly: false });
  const sent = await wallet.send("fixture", "0.00005");
  assert.equal(sent.txid, txid, "a spend after another tab's save still proves");
  const adopted = worker.log.filter(m => m.op === "fromSnapshot");
  assert.equal(adopted.at(-1)?.keepSeed, true, "adopting the save asks the worker to re-check its phrase");
  assert.equal(worker.wallet!.state.address, "other-tab", "the proof ran on the adopted wallet");
  assert.equal(worker.seed.held(), true);
  assert.equal(wallet.hasSpendingSeed(), true);
  assert.deepEqual(worker.phraseMessages(), ["create", "holdSeed"], "keeping it needed no new hand-off");

  worker.wallet!.state.pending = false; // the fixture payment confirmed
  await wallet.rescan({ birthday: 1 });
  await settle();
  assert.equal(worker.seed.held(), true, "rescan keeps the phrase");
  assert.equal(wallet.hasSpendingSeed(), true);

  await wallet.resetScan();
  await settle();
  assert.equal(worker.seed.held(), true, "reset scan in place keeps the phrase");
  assert.equal(wallet.hasSpendingSeed(), true);
  assert.equal(holdsCallerSeed(wallet), false);
});

test("seedHome session: another tab's save with a different viewing key locks", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  assert.equal(wallet.hasSpendingSeed(), true);

  await otherTabSaves(f, { address: "other-key", pending: false, viewOnly: false, owner: otherWords });
  await assert.rejects(wallet.send("fixture", "0.00005"), code("seed_locked"));
  assert.equal(worker.log.filter(m => m.op === "fromSnapshot").at(-1)?.keepSeed, true);
  assert.equal(worker.log.some(m => m.op === "prove"), false, "the spend stops before proving");
  assert.equal(worker.seed.held(), false, "the phrase failed the re-check and was dropped");
  assert.equal(wallet.hasSpendingSeed(), false);
  assert.equal((await wallet.getWallet()).unifiedAddress, "other-key");
  await assert.rejects(wallet.unlock(words), /do not match/);
  assert.equal(wallet.hasSpendingSeed(), false);
  assert.equal(holdsCallerSeed(wallet), false);
});

/** Hold the real revision tracker's checkpoint gate until `release()`. */
function holdCheckpointGate() {
  const source = workerScanSession();
  assert.ok(source?.commitPrivateTransparentCheckpoint, "the worker session is wrapped by trackScanRevision");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const done = source.commitPrivateTransparentCheckpoint("fixture-checkpoint", async (_candidate, acknowledge) => {
    await gate;
    await acknowledge();
  }, () => {}, async () => "preserve");
  return { release, done };
}
const holdsSince = (worker: SeedWorker, mark: number) => worker.log.slice(mark).filter(m => m.op === "holdSeed").length;

test("scan host refuses a hold queued behind a checkpoint when a lock lands first", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  wallet.lock();
  await settle();
  const source = workerScanSession()!;
  const checkpoint = holdCheckpointGate();
  await settle();
  const mark = worker.log.length;
  // Captured before the wait, as the client does.
  const holding = source.holdSeed!(words, { lockEpoch: source.seedEpoch!().lockEpoch });
  await settle();
  assert.equal(holdsSince(worker, mark), 0, "the hold waits behind the checkpoint gate");
  await source.dropSeed!();
  checkpoint.release();
  await checkpoint.done;
  assert.equal(await holding, null, "the stale hold is refused");
  await settle();
  assert.equal(holdsSince(worker, mark), 0, "the worker never received the phrase");
  assert.equal(worker.seed.held(), false);
  assert.equal(source.seedHeld!(), false);

  // A hold issued after the lock goes through.
  assert.equal(typeof await source.holdSeed!(words, { lockEpoch: source.seedEpoch!().lockEpoch }), "number");
  assert.equal(worker.seed.held(), true);
  assert.equal(source.seedHeld!(), true);
});

test("seedHome session: lock() while an unlock waits behind a transparent checkpoint stays locked", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  wallet.lock();
  await settle();
  assert.equal(worker.seed.held(), false);

  const checkpoint = holdCheckpointGate();
  await settle();
  const mark = worker.log.length;
  const unlocking = wallet.unlock(words);
  void unlocking.catch(() => {});
  await settle();
  assert.equal(holdsSince(worker, mark), 0, "the hold is queued behind the checkpoint");
  wallet.lock();
  checkpoint.release();
  await checkpoint.done;
  await assert.rejects(unlocking);
  await settle();
  assert.equal(worker.seed.held(), false, "the queued hold did not install the phrase after the lock");
  assert.equal(wallet.hasSpendingSeed(), false);
  await assert.rejects(wallet.send("fixture", "0.00005"), code("seed_locked"));
  assert.equal(worker.log.some(m => m.op === "prove"), false);

  // The lock refused only holds issued before it.
  await wallet.unlock(words);
  assert.equal(worker.seed.held(), true);
  assert.equal(wallet.hasSpendingSeed(), true);
});

test("seedHome session: close() while an unlock waits behind a transparent checkpoint stays locked", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  wallet.lock();
  await settle();
  const checkpoint = holdCheckpointGate();
  await settle();
  const unlocking = wallet.unlock(words);
  void unlocking.catch(() => {});
  await settle();
  const closing = wallet.close();
  checkpoint.release();
  await checkpoint.done.catch(() => {});
  await closing;
  await assert.rejects(unlocking);
  await settle();
  assert.equal(worker.seed.held(), false);
});

test("seedHome session: an unlock that rejects after the worker took its phrase clears it", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  wallet.lock();
  await settle();
  worker.failOnce.add("persistenceSnapshot");
  await assert.rejects(wallet.unlock(words));
  await settle();
  assert.ok(worker.ops().includes("holdSeed"), "the worker verified and took the phrase first");
  assert.equal(worker.seed.held(), false, "the rejected unlock dropped it again");
  assert.equal(wallet.hasSpendingSeed(), false);
});

test("seedHome session: each-spend keeps an unlock that started while the spend ran", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  let submitted!: () => void;
  const submitGate = new Promise<void>(resolve => { submitted = resolve; });
  let submitting!: () => void;
  const atSubmit = new Promise<void>(resolve => { submitting = resolve; });
  const wallet = await f.open({ seedHome: "session",
    server: { kind: "fixture", label: "offline", tip: async () => 10, blocks: async () => new Uint8Array(),
      submit: async () => { submitting(); await submitGate; return txid; }, utxos: async () => [] } });
  await wallet.create({ birthday: 1 });
  await wallet.unlock(words);
  const sending = wallet.send("fixture", "0.00005");
  await atSubmit;
  assert.equal(worker.seed.held(), false, "the proof consumed the first unlock");
  await wallet.unlock(words);
  assert.equal(worker.seed.held(), true);
  submitted();
  await sending;
  await settle();
  assert.equal(worker.seed.held(), true, "the spend's cleanup left the newer unlock alone");
  assert.equal(wallet.hasSpendingSeed(), true);
});

test("seedHome session: loading a replaced wallet generation and close both clear the phrase", async t => {
  const f = fixture(t);
  const worker = await f.worker();
  const wallet = await f.open({ seedHome: "session", unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  const before = await readSavedSnapshotRecord();
  assert.ok(before);
  const generation = await advanceWalletGeneration(undefined, before.generation, true);
  await saveWalletSnapshot(encode({ address: "replacement", pending: false, viewOnly: false }), { network: "regtest", unifiedAddress: "replacement",
    ufvk: f.ufvk, birthdayHeight: 1, scannedHeight: 10, balance: { totalAvailable: 10, orchardAvailable: 10 } }, () => true, generation, null);
  assert.equal((await wallet.load())?.unifiedAddress, "replacement");
  await settle();
  assert.equal(worker.seed.held(), false);
  assert.equal(wallet.hasSpendingSeed(), false);

  await wallet.unlock(words);
  assert.equal(worker.seed.held(), true);
  await wallet.close();
  assert.ok(worker.ops().includes("dropSeed"), "close asks the worker to drop its phrase before retiring it");
  assert.equal(worker.terminated, 1);
  assert.equal(worker.seed.held(), false);
});

test("default seedHome keeps the caller-held phrase and the existing worker protocol", async t => {
  const f = fixture(t);
  const worker = await f.worker("multi-thread");
  const wallet = await f.open({ unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  assert.equal(wallet.hasSpendingSeed(), true);
  assert.equal(runtimeState.moduleSpendingSeed, words, "caller home keeps the phrase on this thread, as before");
  assert.equal(callerSeedProbe.get(wallet)?.(), true);
  await wallet.send("fixture", "0.00005");
  const proof = worker.log.find(m => m.op === "prove")!;
  assert.equal(proof.mnemonic, words, "the multicore worker still receives the phrase with each proof");
  assert.equal(proof.heldSeed, undefined);
  assert.equal(worker.seed.held(), false);
  for (const op of ["holdSeed", "dropSeed"]) assert.equal(worker.ops().includes(op), false, `${op} is session-home only`);
  wallet.lock();
  await settle();
  assert.equal(worker.ops().includes("dropSeed"), false);
  assert.equal(runtimeState.moduleSpendingSeed, null);
  assert.equal(callerSeedProbe.get(wallet)?.(), false);
});

test("default seedHome on a single-threaded scan worker does not prove there", async t => {
  const f = fixture(t);
  const worker = await f.worker("single-thread");
  const wallet = await f.open({ unlockPolicy: "session" });
  await wallet.create({ birthday: 1 });
  await wallet.send("fixture", "0.00005");
  assert.equal(worker.log.some(m => m.op === "prove"), false, "caller home proves outside a single-threaded scan worker");
  assert.equal(runtimeState.moduleSpendingSeed, words);
});
