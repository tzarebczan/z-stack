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
}) {
  const ops: string[] = [];
  let queued = opts.initialQueue ?? 0;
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
      return take > 0 ? 1 : 0;
    },
    recomputePools: async () => {
      ops.push("recompute");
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
    memoFetch: "off",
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
      tx: async () => "00",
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
  assert.equal(ops.filter((op) => op === "recompute").length, 1);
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
  const recompute = ops.lastIndexOf("recompute");
  const syncedPersist = ops.lastIndexOf("persist");
  assert.ok(adopt >= 0 && decrypt > adopt && recompute > decrypt && syncedPersist > recompute);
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
  assert.ok(ops.includes("recompute"));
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
  assert.equal(ops.filter((op) => op === "recompute").length, 1);
});
