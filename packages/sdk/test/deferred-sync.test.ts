import assert from "node:assert/strict";
import { test } from "node:test";
import { createSyncController } from "../src/wasm-client-sync.ts";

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
  cancelAfterNote?: boolean;
}) {
  const ops: string[] = [];
  let queued = opts.initialQueue ?? 0;
  let historyStale = false;
  let memoScan = opts.tip;
  let cancelArmed = opts.cancelAfterNote === true;
  const session = {
    kind: "local" as const,
    scannedHeight: async () => opts.nextHeight - 1,
    birthday: async () => 1,
    nextHeight: async () => opts.nextHeight,
    treesReady: async () => true,
    sinsemillaLive: async () => opts.sinsemillaLive ?? false,
    setDeferLargeOutputs: async () => {},
    deferredOutputCount: async () => queued,
    decryptDeferred: async (count: number) => {
      ops.push("decrypt");
      const take = Math.min(count, queued);
      queued = queued - take;
      if (cancelArmed && take > 0) {
        cancelArmed = false;
        historyStale = true;
        throw new Error("sync cancelled");
      }
      if (opts.memoFetch === "shared") memoScan = 0;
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
    applyBlob: async () => {
      ops.push("apply");
      return { notesFound: opts.applyNotes ?? 0, spendsFound: opts.applySpends ?? 0, scanned: opts.tip };
    },
    memoEnhancementTxids: async () => {
      ops.push("memo");
      if (opts.adoptOnMemo && queued === 0 && !ops.includes("decrypt")) queued = opts.adoptOnMemo;
      return [];
    },
    pendingSubmissions: async () => [],
  };
  const ctx = {
    session,
    currentSession: () => session,
    rootsChecked: { source: session, at: Date.now() },
    network: "regtest" as const,
    opts: { requireBirthdayTreeState: false, verifyChainTip: false, autoShield: false },
    memoFetch: opts.memoFetch ?? "off",
    transparentScan: "off",
    submissionPolicy: opts.adoptOnRefresh ? "saved-bytes-auto" : "explicit",
    prewarmProvingKey: false,
    rescanning: false,
    syncLock: null,
    memoLock: null,
    stateEpoch: 0,
    maxBlocksPerRequest: 100,
    onProgress: () => {},
    bus: { emit: () => {} },
    preferWorker: async () => {},
    persist: async () => {
      ops.push("persist");
    },
    assertSource: () => {},
    retireFailedSession: () => {},
    setDropTransparentPirCompletion: () => {},
    dropTransparentPirCompletion: () => {},
    refreshIfStale: async () => {
      ops.push("adopt");
      if (opts.adoptOnRefresh) queued = opts.adoptOnRefresh;
    },
    snap: async () => ({ viewOnly: true, scannedHeight: opts.tip, balance }),
    transport: {
      tip: async () => opts.tip,
      blocks: async () => new Uint8Array([1]),
      submit: async () => "0x",
      tx: async () => {
        ops.push("txid");
        return "00";
      },
      sharedMemos: async (start: number, end: number) => JSON.stringify({ start, end }),
    },
  };
  return { ops, session, controller: createSyncController(ctx as never), queued: () => queued };
}

test("a cold near-tip drain refreshes history totals without hashing trees", async () => {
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

test("sync drains a queue adopted from another tab before reporting synced", async () => {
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

test("memo fetch drains a queue adopted after the first verification", async () => {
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

test("a cold near-tip apply refreshes history when the saved queue is already empty", async () => {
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

test("resuming a cancelled deferred drain refreshes history after a miss-only pass", async () => {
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

test("a late adopted checkpoint reruns shared memo discovery", async () => {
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

test("a late adopted checkpoint does not fall back from Enhance PIR to a transaction id", async () => {
  const { ops, controller } = harness({
    tip: 5,
    nextHeight: 100,
    adoptOnRefresh: 4,
    memoFetch: "pir-only",
  });
  await assert.rejects(controller.runSync(), /refusing raw txid fallback/);
  assert.equal(ops.includes("txid"), false);
});

test("a late adopted checkpoint still uses raw transaction lookup in auto mode", async () => {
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
