import assert from "node:assert/strict";
import { test } from "node:test";
import { createSyncController } from "../src/wasm-client-sync.ts";
import { interruptWasmSync } from "../src/wasm-client-runtime.ts";

// Cancellation bumps the process-wide sync epoch. Keep this file's syncs in
// order so one test cannot abort another.
let queuedTests = Promise.resolve();
function serial(name: string, body: () => Promise<void>): void {
  const previous = queuedTests;
  let release: () => void = () => {};
  queuedTests = new Promise<void>((resolve) => { release = resolve; });
  test(name, async () => {
    await previous;
    try {
      await body();
    } finally {
      release();
    }
  });
}

function compactBlock(height: number): Uint8Array {
  const body = new Uint8Array(2 + 2 + 32);
  body[0] = 0x10;
  body[1] = height;
  body[2] = 0x1a;
  body[3] = 32;
  const out = new Uint8Array(4 + body.length);
  new DataView(out.buffer).setUint32(0, body.length);
  out.set(body, 4);
  return out;
}

const balance = {
  totalAvailable: 0,
  totalPending: 0,
  totalZec: "0",
  pendingZec: "0",
  orchardAvailable: 0,
  transparentAvailable: 0,
};

function harness(opts: {
  tip: number;
  nextHeight: number;
  sinsemillaLive?: boolean;
  adoptOnRefresh?: number;
  adoptOnMemo?: number;
  initialQueue?: number;
  blocks?: boolean;
  applyNotes?: number;
  applySpends?: number;
  memoFetch?: "off" | "auto" | "shared" | "pir-only";
  /** First-sync birthday. Mainnet rounds an unaligned height down. */
  birthday?: number;
  network?: "regtest" | "mainnet" | "testnet";
  /** `rescanFrom` replaces the wallet and clears the deferral flag. */
  rescanClearsDefer?: boolean;
  cancelAfterNote?: boolean;
  cancelAfterReturn?: boolean;
  misses?: boolean;
  startStale?: boolean;
  verifyChainTip?: boolean;
  /** Adopt this many outputs on the Nth clear that sees an empty queue. */
  adoptOnEmptyClear?: number;
  adoptOnNthEmptyClear?: number;
  /** Put this many outputs back on every clear. Verification then cannot finish. */
  requeueOnClear?: number;
  cancelOnClear?: boolean;
  /**
   * On this zero-queue count, adopt `adoptAfterZeroQueue` outputs before the
   * count is returned. Used when the drain's own read must see a queue that
   * the caller's earlier read missed.
   */
  adoptAfterZeroReads?: number;
  adoptAfterZeroQueue?: number;
  /** On the final empty-queue save, adopt this many outputs once. */
  adoptOnPersist?: number;
  /** Keep outputs adopted by that save queued so verification cannot finish. */
  holdAdoptedQueue?: boolean;
  /**
   * On this memo-lookup call, adopt `adoptOnNthMemoQueue` outputs and change
   * the session epoch so that lookup returns before reading them.
   */
  adoptOnNthMemo?: number;
  adoptOnNthMemoQueue?: number;
  /** Bump the session epoch when `adoptAfterZeroReads` adopts a queue. */
  bumpEpochOnAdopt?: boolean;
  /** Provide Enhance and count each shared near-tip bucket read. */
  enhance?: boolean;
  /** Adopt this many times from an empty memo lookup, then stop. */
  memoAdopts?: number;
  memoAdoptQueue?: number;
  /** Run automatic shielding and adopt this many outputs from that call. */
  autoShield?: boolean;
  shieldAdopts?: number;
  /** After the first decrypted chunk, replace the queue and bump the state epoch. */
  adoptDuringChunk?: number;
  /** After every decrypted chunk, replace the queue and bump the state epoch. */
  adoptDuringEveryChunk?: number;
  /**
   * On the drain's periodic save, while outputs are still queued, replace the
   * queue once and bump the state epoch.
   */
  adoptDuringDrainPersist?: number;
  /** On every such save, replace the queue and bump the state epoch. */
  adoptDuringEveryDrainPersist?: number;
}) {
  const ops: string[] = [];
  let queued = opts.initialQueue ?? 0;
  let historyStale = opts.startStale === true;
  let memoScan = opts.tip;
  let cancelArmed = opts.cancelAfterNote === true;
  let emptyClears = 0;
  let zeroReads = 0;
  let armedAdopt = opts.adoptOnEmptyClear ?? 0;
  let persistAdopt = opts.adoptOnPersist ?? 0;
  let holdAdopted = false;
  let memoCalls = 0;
  let memoAdoptsLeft = opts.memoAdopts ?? 0;
  let adoptedDuringChunk = false;
  let adoptedDuringDrainPersist = false;
  let selectiveMemoStatus = "scanning";
  // A saved checkpoint is adopted once, when this tab first notices it.
  // Later refreshes see the same revision and must not queue it again.
  let adoptRefreshesLeft = opts.adoptOnRefresh ? 1 : 0;
  const epoch = { value: 0 };
  const session = {
    kind: "local" as const,
    scannedHeight: async () => opts.nextHeight - 1,
    birthday: async () => opts.birthday ?? 1,
    nextHeight: async () => opts.nextHeight,
    treesReady: async () => true,
    sinsemillaLive: async () => opts.sinsemillaLive ?? false,
    setDeferLargeOutputs: async (enabled: boolean) => {
      if (enabled) {
        ops.push("defer-on");
        return;
      }
      ops.push("clear-defer");
      if (opts.cancelOnClear) interruptWasmSync();
      if (opts.requeueOnClear) {
        queued = opts.requeueOnClear;
        return;
      }
      if (queued === 0) {
        emptyClears += 1;
        if (armedAdopt > 0 && emptyClears === opts.adoptOnNthEmptyClear) {
          queued = armedAdopt;
          armedAdopt = 0;
        }
      }
    },
    deferredOutputCount: async () => {
      if (queued === 0 && opts.adoptAfterZeroReads) {
        zeroReads += 1;
        if (zeroReads === opts.adoptAfterZeroReads) {
          queued = opts.adoptAfterZeroQueue ?? 0;
          if (opts.bumpEpochOnAdopt) epoch.value += 1;
        }
      }
      return queued;
    },
    decryptDeferred: async (count: number) => {
      ops.push("decrypt");
      if (holdAdopted) return 0;
      const take = Math.min(count, queued);
      queued = queued - take;
      if (opts.adoptDuringChunk && !adoptedDuringChunk) {
        adoptedDuringChunk = true;
        queued = opts.adoptDuringChunk;
        epoch.value += 1;
      } else if (opts.adoptDuringEveryChunk) {
        queued = opts.adoptDuringEveryChunk;
        epoch.value += 1;
      }
      if (opts.cancelAfterReturn && take > 0) interruptWasmSync();
      if (cancelArmed && take > 0) {
        cancelArmed = false;
        historyStale = true;
        throw new Error("sync cancelled");
      }
      if (opts.memoFetch === "shared") memoScan = 0;
      if (opts.misses) return 0;
      return take > 0 ? 1 : 0;
    },
    recomputePools: async () => {
      ops.push("recompute");
    },
    refreshHistory: async () => {
      ops.push("history");
      historyStale = false;
    },
    historyTotalsStale: async () => historyStale,
    snapshotJson: async () => JSON.stringify({
      scannedHeight: opts.tip,
      birthdayHeight: 1,
      memoScanHeight: memoScan,
    }),
    applySharedMemos: async (json: string) => {
      ops.push("shared");
      memoScan = JSON.parse(json).end;
      return 1;
    },
    applyBlob: async (_blob?: Uint8Array, _transparent?: boolean, scanContinues?: boolean) => {
      ops.push(scanContinues ? "apply-open" : "apply");
      return { notesFound: opts.applyNotes ?? 0, spendsFound: opts.applySpends ?? 0, scanned: opts.tip };
    },
    memoEnhancementTxids: async () => {
      ops.push("memo");
      memoCalls += 1;
      if (opts.adoptOnMemo && queued === 0 && !ops.includes("decrypt")) queued = opts.adoptOnMemo;
      if (opts.adoptOnNthMemo === memoCalls && queued === 0) {
        queued = opts.adoptOnNthMemoQueue ?? 0;
        epoch.value += 1;
      }
      if (memoAdoptsLeft > 0 && queued === 0) {
        queued = opts.memoAdoptQueue ?? 0;
        memoAdoptsLeft -= 1;
        epoch.value += 1;
      }
      return [];
    },
    privateEnhance: async () => new Uint8Array([0]),
    applyPrivateTxBucket: async () => {},
    pendingSubmissions: async () => [],
    subtreeRootsStart: async () => ({ sapling: 0, orchard: 0, ironwood: 0 }),
    ...(opts.rescanClearsDefer ? { rescanFrom: async () => { ops.push("rescan"); } } : {}),
  };
  const ctx = {
    session,
    currentSession: () => session,
    seedHome: "caller" as const,
    hasSeed(this: { spendingSeed?: string }) { return !!this.spendingSeed; },
    rootsChecked: { source: session, at: Date.now() },
    network: opts.network ?? "regtest" as const,
    opts: { requireBirthdayTreeState: false, verifyChainTip: opts.verifyChainTip === true, autoShield: opts.autoShield === true },
    ...(opts.autoShield ? {
      spendingSeed: "fixture",
      client: {
        shield: async () => {
          ops.push("shield");
          if (opts.shieldAdopts) queued = opts.shieldAdopts;
          return {
            viewOnly: true,
            scannedHeight: opts.tip,
            balance: {
              ...balance,
              transparentAvailable: 100_000,
              ...(queued > 0 ? { verificationPending: true } : {}),
            },
          };
        },
      },
    } : {}),
    memoFetch: opts.memoFetch ?? "off",
    get selectiveMemoStatus() { return selectiveMemoStatus; },
    set selectiveMemoStatus(value: string) { selectiveMemoStatus = value; },
    transparentScan: "off",
    submissionPolicy: opts.adoptOnRefresh ? "saved-bytes-auto" : "explicit",
    prewarmProvingKey: false,
    rescanning: false,
    syncLock: null,
    memoLock: null,
    get stateEpoch() { return epoch.value; },
    set stateEpoch(value: number) { epoch.value = value; },
    maxBlocksPerRequest: 100,
    maxSharedMemoBlocksPerRequest: 10,
    onProgress: (update?: { stage?: string }) => {
      if (update?.stage) ops.push(`stage:${update.stage}`);
      if (update?.stage === "synced" && queued > 0) ops.push("synced-queued");
    },
    bus: { emit: () => {} },
    preferWorker: async () => {},
    persist: async () => {
      ops.push("persist");
      if (opts.adoptDuringEveryDrainPersist && queued > 0) {
        queued = opts.adoptDuringEveryDrainPersist;
        epoch.value += 1;
      } else if (opts.adoptDuringDrainPersist && queued > 0 && !adoptedDuringDrainPersist) {
        adoptedDuringDrainPersist = true;
        queued = opts.adoptDuringDrainPersist;
        epoch.value += 1;
      }
      if (persistAdopt > 0 && queued === 0) {
        queued = persistAdopt;
        persistAdopt = 0;
        holdAdopted = opts.holdAdoptedQueue === true;
      }
      if (queued > 0) ops.push("persist-queued");
    },
    assertSource: () => {},
    retireFailedSession: () => {},
    setDropTransparentPirCompletion: () => {},
    dropTransparentPirCompletion: () => {},
    refreshIfStale: async () => {
      if (adoptRefreshesLeft <= 0) return;
      ops.push("adopt");
      queued = opts.adoptOnRefresh ?? 0;
      adoptRefreshesLeft -= 1;
    },
    snap: async () => ({
      viewOnly: true,
      scannedHeight: opts.tip,
      balance: {
        ...balance,
        ...(opts.autoShield ? { transparentAvailable: 100_000 } : {}),
        ...(queued > 0 ? { verificationPending: true } : {}),
      },
    }),
    transport: {
      tip: async () => opts.tip,
      blocks: async () => opts.verifyChainTip ? compactBlock(opts.tip) : new Uint8Array([1]),
      submit: async () => "0x",
      tx: async () => {
        ops.push("txid");
        return "00";
      },
      ...(opts.enhance ? { enhance: { exchange: async () => ({ status: 200 as const, body: new Uint8Array() }) } } : {}),
      sharedMemos: async (start: number, end: number) => {
        if (opts.enhance) ops.push("bucket");
        return JSON.stringify({ start, end });
      },
    },
  };
  return {
    ops,
    session,
    controller: createSyncController(ctx as never),
    queued: () => queued,
    memoStatus: () => selectiveMemoStatus,
  };
}

serial("a cold near-tip drain refreshes history totals without hashing trees", async () => {
  const { ops, controller, queued } = harness({
    tip: 10,
    nextHeight: 10,
    sinsemillaLive: false,
    initialQueue: 4,
    blocks: true,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.ok(ops.includes("decrypt"));
  assert.equal(ops.filter((op) => op === "history").length, 1);
  assert.equal(ops.filter((op) => op === "recompute").length, 0);
});

serial("sync drains a queue adopted from another tab before reporting synced", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnRefresh: 4,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const adopt = ops.indexOf("adopt");
  const decrypt = ops.lastIndexOf("decrypt");
  const history = ops.lastIndexOf("history");
  const syncedPersist = ops.lastIndexOf("persist");
  assert.ok(adopt >= 0 && decrypt > adopt && history > decrypt && syncedPersist > history);
});

serial("memo fetch drains a queue adopted after the first verification", async () => {
  const { ops, controller, queued } = harness({
    tip: 10,
    nextHeight: 10,
    adoptOnMemo: 3,
  });
  await controller.fetchMemos();
  assert.equal(queued(), 0);
  const firstMemo = ops.indexOf("memo");
  const decrypt = ops.indexOf("decrypt");
  const memoAfterDecrypt = ops.indexOf("memo", decrypt + 1);
  assert.ok(firstMemo >= 0 && decrypt > firstMemo && memoAfterDecrypt > decrypt);
  assert.ok(ops.includes("history"));
});

serial("a cold near-tip apply refreshes history when the saved queue is already empty", async () => {
  const { ops, controller } = harness({
    tip: 10,
    nextHeight: 10,
    sinsemillaLive: false,
    applyNotes: 2,
    blocks: true,
  });
  await controller.runSync();
  assert.equal(ops.includes("decrypt"), false);
  assert.equal(ops.filter((op) => op === "history").length, 1);
  assert.equal(ops.filter((op) => op === "recompute").length, 0);
});

serial("resuming a cancelled deferred drain refreshes history after a miss-only pass", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    initialQueue: 40,
    cancelAfterNote: true,
  });
  await assert.rejects(controller.runSync(), /sync cancelled/);
  assert.ok(queued() > 0);
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.ok(ops.includes("history"));
  assert.equal(ops.includes("recompute"), false);
});

serial("a late adopted checkpoint reruns shared memo discovery", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnRefresh: 4,
    memoFetch: "shared",
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const decrypt = ops.lastIndexOf("decrypt");
  const shared = ops.indexOf("shared", decrypt + 1);
  assert.ok(decrypt >= 0 && shared > decrypt);
  assert.equal(ops.includes("txid"), false);
});

serial("a missing private memo anchor backs off only automatic retries", async () => {
  const { ops, controller, session, memoStatus } = harness({
    tip: 5, nextHeight: 100, memoFetch: "pir-only", enhance: true,
  });
  let attempts = 0;
  let available = false;
  Object.assign(session, { privateEnhance: async (operation: string) => {
    if (operation === "pending") return Uint8Array.of(available ? 0 : 1);
    if (operation === "begin") {
      attempts++;
      throw new Error("enhance_anchor_unavailable");
    }
    return new Uint8Array();
  } });
  const now = Date.now;
  try {
    const start = now();
    Date.now = () => start;
    await controller.runSync();
    assert.equal(memoStatus(), "unavailable");
    await controller.runSync();
    assert.equal(attempts, 1);
    await assert.rejects(controller.fetchMemos(), /enhance_anchor_unavailable/);
    assert.equal(attempts, 2);
    Date.now = () => start + 60_000;
    await controller.runSync();
    assert.equal(attempts, 3);
    available = true;
    await controller.fetchMemos();
    assert.equal(memoStatus(), "complete");
    assert.equal(ops.includes("txid"), false);
  } finally { Date.now = now; }
});

serial("a late adopted checkpoint does not fall back from Enhance PIR to a transaction id", async () => {
  const { ops, controller, queued, memoStatus } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnRefresh: 4,
    memoFetch: "pir-only",
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.ok(ops.includes("decrypt"));
  assert.equal(ops.includes("txid"), false);
  assert.equal(memoStatus(), "unsupported");
});

serial("a late adopted checkpoint still uses raw transaction lookup in auto mode", async () => {
  const { ops, controller } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnRefresh: 4,
    memoFetch: "auto",
  });
  await controller.runSync();
  // The first automatic pass can look up memos before the adopted queue is
  // decrypted. The pass after that decrypt is the one that has the receipts.
  // A later drain can follow that lookup when the lookup itself adopts again.
  const decrypt = ops.indexOf("decrypt");
  const memo = ops.lastIndexOf("memo");
  assert.ok(decrypt >= 0 && memo > decrypt);
});

serial("a miss-only adopted drain still repeats automatic memo lookup", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnRefresh: 4,
    memoFetch: "auto",
    misses: true,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const decrypt = ops.indexOf("decrypt");
  const memo = ops.lastIndexOf("memo");
  assert.ok(decrypt >= 0 && memo > decrypt);
});

serial("a miss-only adopted drain on catch-up still repeats automatic memo lookup", async () => {
  const { ops, controller, queued } = harness({
    tip: 10,
    nextHeight: 10,
    adoptOnRefresh: 4,
    memoFetch: "auto",
    misses: true,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const decrypt = ops.indexOf("decrypt");
  const memo = ops.lastIndexOf("memo");
  assert.ok(decrypt >= 0 && memo > decrypt);
});

serial("a cancelled deferred chunk does not start a snapshot save", async () => {
  const { ops, controller } = harness({
    tip: 5,
    nextHeight: 100,
    initialQueue: 4,
    cancelAfterReturn: true,
  });
  await assert.rejects(controller.runSync(), /sync cancelled/);
  assert.equal(ops.includes("persist"), false);
});

serial("memo fetch refreshes history after a miss-only drain", async () => {
  const { ops, controller, queued } = harness({
    tip: 10,
    nextHeight: 10,
    initialQueue: 4,
    misses: true,
    startStale: true,
  });
  await controller.fetchMemos();
  assert.equal(queued(), 0);
  assert.ok(ops.includes("decrypt"));
  assert.ok(ops.includes("history"));
});

serial("memo fetch refreshes history when the deferred queue is already empty", async () => {
  const { ops, controller } = harness({
    tip: 10,
    nextHeight: 10,
    startStale: true,
  });
  await controller.fetchMemos();
  assert.equal(ops.includes("decrypt"), false);
  assert.ok(ops.includes("history"));
  assert.ok(ops.includes("persist"));
  assert.ok(ops.indexOf("history") < ops.indexOf("persist"));
});

serial("overlap verification drains queued outputs before rebuilding trees", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 6,
    initialQueue: 4,
    verifyChainTip: true,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const decrypt = ops.indexOf("decrypt");
  const recompute = ops.indexOf("recompute");
  assert.ok(decrypt >= 0 && recompute > decrypt);
});

serial("a queue adopted while clearing deferred outputs is verified before synced", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnEmptyClear: 4,
    adoptOnNthEmptyClear: 2,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.equal(ops.includes("persist-queued"), false);
  assert.equal(ops.includes("synced-queued"), false);
  assert.ok(ops.includes("decrypt"));
  assert.ok(ops.lastIndexOf("decrypt") < ops.lastIndexOf("persist"));
});

serial("a queue adopted while clearing deferred outputs on catch-up is verified before synced", async () => {
  const { ops, controller, queued } = harness({
    tip: 10,
    nextHeight: 10,
    blocks: true,
    adoptOnEmptyClear: 4,
    adoptOnNthEmptyClear: 2,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.equal(ops.includes("persist-queued"), false);
  assert.equal(ops.includes("synced-queued"), false);
  const decrypt = ops.lastIndexOf("decrypt");
  const persist = ops.lastIndexOf("persist");
  assert.ok(decrypt >= 0 && persist > decrypt);
});

serial("sync does not report synced when a deferred queue is adopted again after verification", async () => {
  const { ops, controller } = harness({
    tip: 5,
    nextHeight: 100,
    requeueOnClear: 4,
  });
  await assert.rejects(controller.runSync(), /sync cannot finish verifying received notes/);
  assert.equal(ops.includes("persist"), false);
  assert.equal(ops.includes("synced-queued"), false);
});

serial("sync does not report synced when catch-up verification keeps finding a deferred queue", async () => {
  const { ops, controller } = harness({
    tip: 10,
    nextHeight: 10,
    blocks: true,
    requeueOnClear: 4,
  });
  await assert.rejects(controller.runSync(), /sync cannot finish verifying received notes/);
  assert.equal(ops.includes("synced-queued"), false);
  assert.equal(ops.filter((op) => op === "persist").length, 1);
  assert.ok(ops.includes("persist-queued"));
});

serial("cancelling while deferred verification is cleared does not save the catch-up snapshot", async () => {
  const { ops, controller } = harness({
    tip: 10,
    nextHeight: 10,
    blocks: true,
    cancelOnClear: true,
  });
  await assert.rejects(controller.runSync(), /sync cancelled/);
  assert.equal(ops.includes("persist"), false);
});

serial("cancelling while an already-caught-up sync clears deferred verification does not save", async () => {
  const { ops, controller } = harness({
    tip: 5,
    nextHeight: 100,
    cancelOnClear: true,
  });
  await assert.rejects(controller.runSync(), /sync cancelled/);
  assert.equal(ops.includes("persist"), false);
});

serial("a drain that consumes a queue adopted after the outer count still looks up memos", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    memoFetch: "auto",
    adoptAfterZeroReads: 5,
    adoptAfterZeroQueue: 4,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const decrypt = ops.indexOf("decrypt");
  const memo = ops.lastIndexOf("memo");
  assert.ok(decrypt >= 0 && memo > decrypt);
});

serial("a memo lookup that adopts a queue looks up memos again after the drain", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    memoFetch: "auto",
    adoptAfterZeroReads: 5,
    adoptAfterZeroQueue: 4,
    adoptOnNthMemo: 2,
    adoptOnNthMemoQueue: 4,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const decrypt = ops.lastIndexOf("decrypt");
  const memo = ops.lastIndexOf("memo");
  assert.ok(decrypt >= 0 && memo > decrypt);
});

serial("sync drains a queue adopted by the final save before reporting synced", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnPersist: 4,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.equal(ops.includes("synced-queued"), false);
  const savedPending = ops.indexOf("persist-queued");
  const decrypt = ops.lastIndexOf("decrypt");
  const persist = ops.lastIndexOf("persist");
  assert.ok(savedPending >= 0 && decrypt > savedPending && persist > decrypt);
  assert.ok(ops.lastIndexOf("persist-queued") < persist);
});

serial("sync does not report synced when the final save stays unverified", async () => {
  const { ops, controller } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnPersist: 4,
    holdAdoptedQueue: true,
  });
  await assert.rejects(controller.runSync(), /sync cannot finish verifying received notes/);
  assert.equal(ops.includes("synced-queued"), false);
});

serial("birthday alignment enables deferred scanning on the replacement wallet", async () => {
  const { ops, controller } = harness({
    tip: 20,
    nextHeight: 10_001,
    birthday: 10_001,
    network: "mainnet",
    rescanClearsDefer: true,
  });
  await controller.runSync();
  const rescanAt = ops.indexOf("rescan");
  const enabledAt = ops.lastIndexOf("defer-on");
  assert.ok(rescanAt >= 0);
  assert.ok(enabledAt > rescanAt);
});

serial("a shared tip bucket applied before queued receipts are verified is read again", async () => {
  const { ops, controller, queued } = harness({
    tip: 20,
    nextHeight: 100,
    memoFetch: "pir-plus-shared-tip",
    enhance: true,
    adoptOnPersist: 4,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.equal(ops.filter((op) => op === "bucket").length, 2);
});

serial("an adopted checkpoint rereads the shared near-tip memo bucket", async () => {
  const { ops, controller, queued } = harness({
    tip: 20,
    nextHeight: 100,
    memoFetch: "pir-plus-shared-tip",
    enhance: true,
    adoptAfterZeroReads: 5,
    adoptAfterZeroQueue: 4,
    bumpEpochOnAdopt: true,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.equal(ops.filter((op) => op === "bucket").length, 2);
});

serial("automatic shielding rechecks a checkpoint adopted during the shield", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    autoShield: true,
    shieldAdopts: 4,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  const shield = ops.indexOf("shield");
  const decrypt = ops.lastIndexOf("decrypt");
  assert.ok(shield >= 0 && decrypt > shield);
  assert.ok(ops.lastIndexOf("stage:synced") > decrypt);
  assert.equal(ops.includes("synced-queued"), false);
});

serial("a catch-up page below the tip marks the batch as open", async () => {
  const { ops, controller } = harness({
    tip: 250,
    nextHeight: 1,
    blocks: true,
  });
  await controller.runSync();
  assert.ok(ops.includes("apply-open"));
  assert.ok(ops.lastIndexOf("apply") > ops.lastIndexOf("apply-open"));
});

serial("a checkpoint adopted during a deferred chunk is drained", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    initialQueue: 4,
    adoptDuringChunk: 8,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.ok(ops.filter((op) => op === "decrypt").length >= 2);
});

serial("a checkpoint adopted during a deferred save is drained", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    initialQueue: 260,
    adoptDuringDrainPersist: 64,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.ok(ops.filter((op) => op === "decrypt").length > 8);
});

serial("a checkpoint replaced on every deferred save does not drain forever", async () => {
  const { controller } = harness({
    tip: 5,
    nextHeight: 100,
    initialQueue: 288,
    adoptDuringEveryDrainPersist: 288,
  });
  await assert.rejects(controller.runSync(), /sync cannot finish verifying received notes/);
});

serial("a checkpoint replaced on every deferred chunk does not drain forever", async () => {
  const { controller } = harness({
    tip: 5,
    nextHeight: 100,
    initialQueue: 4,
    adoptDuringEveryChunk: 8,
  });
  await assert.rejects(controller.runSync(), /sync cannot finish verifying received notes/);
});

serial("the last drain of a bounded memo retry still looks up memos", async () => {
  const { ops, controller, queued } = harness({
    tip: 5,
    nextHeight: 100,
    memoFetch: "auto",
    memoAdopts: 4,
    memoAdoptQueue: 4,
  });
  await controller.runSync();
  assert.equal(queued(), 0);
  assert.equal(ops.filter((op) => op === "decrypt").length, 4);
  assert.ok(ops.lastIndexOf("memo") > ops.lastIndexOf("decrypt"));
});

serial("sync does not report synced when a bounded memo retry keeps adopting", async () => {
  const { ops, controller } = harness({
    tip: 5,
    nextHeight: 100,
    memoFetch: "auto",
    memoAdopts: 5,
    memoAdoptQueue: 4,
  });
  await assert.rejects(controller.runSync(), /sync cannot finish verifying received notes/);
  assert.equal(ops.includes("synced-queued"), false);
});

serial("memo fetch looks up memos after the last drain of an adopted queue", async () => {
  const { ops, controller, queued } = harness({
    tip: 10,
    nextHeight: 10,
    initialQueue: 4,
    memoFetch: "auto",
    memoAdopts: 2,
    memoAdoptQueue: 4,
  });
  await controller.fetchMemos();
  assert.equal(queued(), 0);
  const decrypt = ops.lastIndexOf("decrypt");
  const memo = ops.lastIndexOf("memo");
  assert.ok(decrypt >= 0 && memo > decrypt);
});

serial("memo fetch retries lookup after a miss-only drain of an adopted checkpoint", async () => {
  const { ops, controller, queued } = harness({
    tip: 10,
    nextHeight: 10,
    adoptOnMemo: 4,
    misses: true,
    memoFetch: "auto",
  });
  await controller.fetchMemos();
  assert.equal(queued(), 0);
  const decrypt = ops.indexOf("decrypt");
  const memoAfter = ops.indexOf("memo", decrypt + 1);
  assert.ok(decrypt >= 0 && memoAfter > decrypt);
});

serial("cancelling while a memo fetch clears deferred verification does not save", async () => {
  const { ops, controller } = harness({
    tip: 10,
    nextHeight: 10,
    initialQueue: 4,
    cancelOnClear: true,
  });
  await assert.rejects(controller.fetchMemos(), /memo fetch cancelled/);
  assert.equal(ops.includes("persist"), false);
});
