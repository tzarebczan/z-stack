import type { ScanSession } from "./scan-host";

// New operations are conservatively treated as mutations. These reads must
// remain side-effect free with respect to the persisted Rust wallet state.
const READS = new Set<keyof ScanSession>([
  "snapshotJson", "toSnapshot", "persistenceSnapshot", "history", "historyQuery", "paymentInputs", "inputsSpent", "receivedAt", "balanceWithConfirmations", "pendingRawTxs", "pendingSubmissions",
  "scannedHeight", "birthday", "nextHeight", "treesReady", "sinsemillaLive",
  "pqCoins", "subtreeRootCounts", "subtreeRootsStart", "transparentAddress",
  "supportsPrivateTransparentCheckpoints", "privateTransparentSnapshot", "supportsTransparentBlocks", "supportsTransparentSend", "supportsTexSend", "memoEnhancementTxids", "warmProvingKey",
  // The defer flag and the stale-history bit are process memory. The count
  // and the stale check only read them. Trial decryption and the history
  // refresh stay mutations.
  "setDeferLargeOutputs", "deferredOutputCount", "historyTotalsStale",
  // Session-home phrase state is worker memory, never saved. `seedHeld` is a
  // synchronous mirror and must stay synchronous. Holding a phrase verifies it
  // and can clear view-only, so it stays a mutation.
  // `dropSeed` must not wait behind a checkpoint gate: a lock takes effect at
  // once, and holds queued behind the gate check the lock epoch it bumped.
  "seedHeld", "seedEpoch", "dropSeed", "warmHeldSeedProvingKey",
]);

// Enhance stages its query context outside the saved wallet. Only "finish"
// imports a record. Keep failed imports and unknown new operations dirty.
const ENHANCE_TRANSIENT = new Set<unknown>(["pending", "begin", "material", "prepare", "anchor", "cancel"]);

/** A revision is usable only when every possible mutation has settled. */
export function trackScanRevision(session: ScanSession): ScanSession {
  let revision = 0;
  let pending = 0;
  const idle = new Set<() => void>();
  let phaseGate: { promise: Promise<void>; release: () => void; reject: (error: unknown) => void } | null = null;
  let phaseTail = Promise.resolve();
  let phases = 0;
  const settled = () => { if (!pending) { for (const resolve of idle) resolve(); idle.clear(); } };
  const engine = session.privateTransparent;
  const candidateSnapshot = session.privateTransparentSnapshot;

  for (const name of Object.keys(session) as Array<keyof ScanSession>) {
    const operation = session[name];
    if (typeof operation !== "function" || READS.has(name)) continue;
    Object.defineProperty(session, name, { value: async (...args: unknown[]) => {
      if (name !== "forget") while (phaseGate) await phaseGate.promise;
      if (name === "privateEnhance" && ENHANCE_TRANSIENT.has(args[0])) {
        return Reflect.apply(operation, session, args);
      }
      revision++;
      pending++;
      try {
        return await Reflect.apply(operation, session, args);
      } finally {
        // A failed call may have partially mutated state. Never mark it clean.
        revision++;
        pending--;
        settled();
      }
    } });
  }
  if (engine && candidateSnapshot) {
    session.commitPrivateTransparentCheckpoint = async (id, commit, assertCurrent, failed, binary) => {
      assertCurrent();
      phases++;
      if (!phaseGate) {
        let release!: () => void, reject!: (error: unknown) => void;
        const promise = new Promise<void>((resolve, fail) => { release = resolve; reject = fail; });
        void promise.catch(() => {});
        phaseGate = { promise, release, reject };
      }
      const preceding = phaseTail;
      let releasePhase!: () => void;
      phaseTail = new Promise<void>(resolve => { releasePhase = resolve; });
      await preceding;
      try {
        if (pending) await new Promise<void>(resolve => { idle.add(resolve); });
        assertCurrent();
        revision++; pending++;
        try {
          const candidate = await candidateSnapshot.call(session, id, binary);
          assertCurrent();
          let acknowledged = false;
          await commit(candidate, async () => {
            if (acknowledged) throw new Error("transparent_pir_checkpoint_already_acknowledged");
            await engine.call(session, "ack", new TextEncoder().encode(id));
            acknowledged = true;
          });
          if (!acknowledged) throw new Error("transparent_pir_checkpoint_not_acknowledged");
        } finally {
          revision++; pending--; settled();
        }
      } catch (error) {
        let disposition: "preserve" | "retire" = "retire";
        try { disposition = await failed(error, async () => { await engine.call(session, "cancel", new Uint8Array()); }); }
        catch { /* Keep the original failure if owner cleanup also fails. */ }
        if (disposition === "retire") phaseGate?.reject(error);
        throw error;
      } finally {
        phases--;
        if (!phases) { const gate = phaseGate; phaseGate = null; gate?.release(); }
        releasePhase();
      }
    };
  }
  session.persistenceRevision = () => pending || phases ? undefined : revision;
  return session;
}
