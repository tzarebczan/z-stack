import {
  classifyWalletError,
  isWalletError,
  WalletError
} from "@z-stack/core";
import type { FeeEstimate, MaxSend } from "./engine";
import { balanceEvent } from "./events";
import {
  hardwareHex,
  type HardwareSendOptions,
  type HardwareSignStage,
  type LedgerSigningPlan,
  type PaymentInputs
} from "./hardware";
import { expiryArgument, parsePaymentInputs } from "./payment-inputs";
import {
  interruptScanWorkerSession,
  treeConflictUserMessage,
  type ScanSession
} from "./scan-host";
import {
  readSavedSnapshotRecord
} from "./snapshot-storage";
import { captureWalletOperation, type WalletOperation } from "./wallet-lifecycle";
import { abortable, walletStorageAvailable } from "./wallet-storage";
import type { WasmClientContext } from './wasm-client-context';
import * as runtime from './wasm-client-runtime';
import { assertSpendingConsensus } from './spend-consensus';

/**
 * The phrase a software spend proves with: a caller-held phrase, or (seedHome
 * "session") a marker meaning "the scan worker proves with the phrase it holds".
 */
export const WORKER_HELD_SEED: unique symbol = Symbol("worker-held seed");
export type SpendSeed = string | typeof WORKER_HELD_SEED;

/** Software and hardware spend reservations, proving and broadcast. */
export function createSpendingController(ctx: Pick<WasmClientContext, "network" | "sessionOperation" | "currentSession" | "loadIfNeeded" | "session" | "snap" | "assertSource" | "disposing" | "refreshIfStale" | "transport" | "stateEpoch" | "savedKeySeen" | "persist" | "beginReservationDrain" | "adoptSaved" | "bus" | "unlockPolicy" | "spendingSeed" | "hasSeed" | "seedHome" | "dropWorkerSeed" | "disposeWaits" | "storageGeneration" | "bindLocal" | "applyLoaded" | "copyLegacy" | "refreshMempool">) {

  async function transparentSendSource(): Promise<{ source: ScanSession; operation: WalletOperation; supported: boolean; texSupported: boolean } | null> {
    const operation = ctx.sessionOperation ?? captureWalletOperation();
    if (!ctx.currentSession() && !(await ctx.loadIfNeeded())) return null;
    operation.assertCurrent();
    const source = ctx.session!;
    const wallet = await ctx.snap();
    ctx.assertSource(operation, source);
    if (wallet.hardware) return { source, operation, supported: false, texSupported: false };
    const supported = await source.supportsTransparentSend?.() ?? false;
    const texSupported = await source.supportsTexSend?.() ?? false;
    ctx.assertSource(operation, source);
    return { source, operation, supported, texSupported };
  }

  /** What a signed payment spends. Undefined if this build cannot tell: a send does not depend on it. */
  async function paymentInputs(source: ScanSession, txid: string): Promise<PaymentInputs | undefined> {
    try {
      const json = await source.paymentInputs?.(txid);
      return json === undefined ? undefined : parsePaymentInputs(json);
    } catch {
      return undefined;
    }
  }

  const noPayment = () =>
    new WalletError("unknown", "The wallet cannot tell what this payment spends; nothing was broadcast.");

  function proveAndSubmit(
    kind: "send" | "sendTransparent" | "sendTransparentFunded" | "sendTex" | "sendPqShielded" | "sendPqTransparentFunded" | "shield",
    seed: SpendSeed,
    args: { to?: string; amountZec?: string; memo?: string; maxFeeZat?: string; minConfirmations?: number; expiryBlocks?: number; thresholdZat?: number; amountZat?: string; targetHeight?: number },
    beforeBroadcast?: () => boolean,
    beforeSubmit?: HardwareSendOptions["beforeSubmit"],
    requirePayment = false,
  ): Promise<string | undefined> {
    return runtime.withOriginSpendLock(() => proveAndSubmitHere(kind, seed, args, beforeBroadcast, beforeSubmit, requirePayment));
  }

  async function proveAndSubmitHere(
    kind: "send" | "sendTransparent" | "sendTransparentFunded" | "sendTex" | "sendPqShielded" | "sendPqTransparentFunded" | "shield",
    seed: SpendSeed,
    args: { to?: string; amountZec?: string; memo?: string; maxFeeZat?: string; minConfirmations?: number; expiryBlocks?: number; thresholdZat?: number; amountZat?: string; targetHeight?: number },
    beforeBroadcast?: () => boolean,
    beforeSubmit?: HardwareSendOptions["beforeSubmit"],
    requirePayment = false,
  ): Promise<string | undefined> {
    if (!ctx.session) throw new Error("no wasm wallet");
    const source = ctx.session;
    const operation = ctx.sessionOperation ?? captureWalletOperation();
    ctx.assertSource(operation, source);
    const assertBroadcastAllowed = () => {
      if (ctx.disposing) throw new DOMException("wallet closing before broadcast", "AbortError");
      if (beforeBroadcast && beforeBroadcast() !== true) {
        throw new DOMException("swap deposit expired or was cancelled before broadcast", "AbortError");
      }
    };
    assertBroadcastAllowed();
    // Any in-flight spend blocks this one. Comparing to this call's signal
    // missed a second send that captured its own operation.
    if (runtime.runtimeState.spendingOperation) throw new WalletError("busy", "a wallet spend is already in progress");
    runtime.runtimeState.spendingOperation = operation.signal;
    // Each-spend consumes the unlock this spend used, not one that starts
    // while it runs.
    const spentHold = seed === WORKER_HELD_SEED ? source.seedEpoch?.().hold : undefined;
    let scanned = 0;
    try {
      await ctx.refreshIfStale(source, operation);
      // Adopting another tab's save re-verifies a session-home phrase against
      // the reloaded wallet; a failed check locks. Stop here rather than prove.
      if (seed === WORKER_HELD_SEED && !ctx.hasSeed()) throw new Error(lockedMessage(kind));
      // The transaction expires 40 blocks past the scanned height. Far behind the
      // tip, the node would reject it as expired while its inputs stay reserved.
      const [scannedHeight, tip] = await Promise.all([source.scannedHeight(), abortable(operation.signal, () => ctx.transport.tip(operation.signal))]);
      scanned = scannedHeight;
      ctx.assertSource(operation, source);
      await assertSpendingConsensus(ctx.transport, ctx.network, scanned, runtime.requireBindings().consensusBranchId, operation.signal);
      ctx.assertSource(operation, source);
      if (tip - scanned > runtime.SPEND_MAX_LAG_BLOCKS) {
        throw new WalletError(
          "sync_required",
          `wallet is ${tip - scanned} blocks behind the chain tip; sync before sending`,
        );
      }
      // Verify any pre-birthday Transparent PIR UTXOs via aligned 500-block
      // publisher-authenticated all-pool compact buckets before proving a shielding transaction.
      if (kind === "shield" && source.unverifiedTransparentHeights && source.verifyTransparentCompactBucket) {
        const unverified = await source.unverifiedTransparentHeights();
        ctx.assertSource(operation, source);
        const fetchAnchored = ctx.transport.transparentBlocksAnchored;
        if (unverified.length > 0) {
          if (!fetchAnchored) {
            throw new WalletError(
              "unknown",
              "transparent_pir_verification_unauthenticated: Pre-birthday transparent outputs require an authenticated compact block source before shielding.",
            );
          }
          const buckets = new Map<string, [number, number]>();
          for (const h of unverified) {
            // Strict 500-block alignment matching Rust's verify_transparent_compact_bucket.
            const start = Math.floor((h - 1) / 500) * 500 + 1;
            const end = Math.min(scanned, start + 499);
            buckets.set(`${start}:${end}`, [start, end]);
          }
          for (const [start, end] of buckets.values()) {
            const { blob, endHashHex } = await abortable(operation.signal, () => fetchAnchored(start, end, operation.signal));
            ctx.assertSource(operation, source);
            await source.verifyTransparentCompactBucket(blob, endHashHex);
            ctx.assertSource(operation, source);
          }
          await ctx.persist();
          ctx.assertSource(operation, source);
        }
      }
    } catch (e) {
      if (runtime.runtimeState.spendingOperation === operation.signal) runtime.runtimeState.spendingOperation = null;
      throw e;
    }
    let backup: Uint8Array | undefined;
    let published = false;
    let proofInterrupted = false;
    let broadcastStarted = false;
    let receiptCommitted = false;
    let sentTxid: string | undefined;
    let allTxids: string[] = [];
    let acceptedSteps = 0;
    let multiStepPartial = false;
    let finishDrain: ((error?: unknown) => void) | undefined;
    let rollbackFailure: unknown;
    const stateAtSend = ctx.stateEpoch;
    const baseAtSend = ctx.savedKeySeen;
    const sameLineage = () => ctx.stateEpoch === stateAtSend;
    /** Undo only this send, so a sync or new address that landed meanwhile survives. */
    const undoSend = async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        // A wallet_changed reload already holds the other tab's snapshot.
        // Restoring this tab's pre-send backup on top of it would erase their save.
        const adopted = ctx.stateEpoch !== stateAtSend;
        if (allTxids.length > 0) {
          for (const id of [...allTxids].reverse()) {
            await source.hardware("rollback", { txid: id });
          }
        } else if (sentTxid) {
          await source.hardware("rollback", { txid: sentTxid });
        } else if (backup && !adopted) {
          // Restoring this spend's own backup: a session-home worker
          // re-verifies its phrase against it instead of locking.
          await source.fromSnapshot(backup, { keepSeed: true });
        } else {
          return;
        }
        ctx.assertSource(operation, source);
        const epoch = ctx.stateEpoch;
        const base = ctx.savedKeySeen;
        try {
          await ctx.persist({ epoch, baseKey: base });
        } catch (error) {
          // Another tab saved over the rollback. The reload kept their copy
          // of this transaction; abandon it again on that copy.
          if (!isWalletError(error) || error.code !== "wallet_changed" || attempt === 3) throw error;
          continue;
        }
        // A queued save can commit the snapshot adopted from the other tab,
        // which still contains this transaction. That persist resolves, so
        // success is not enough: the epoch must be the one we rolled back.
        if (ctx.stateEpoch === epoch) return;
      }
      throw new WalletError("wallet_changed", "the wallet was saved by another tab");
    };
    const noSubmit = "this block transport cannot broadcast (use the loopback /lwd proxy)";
    try {
      backup = await source.toSnapshot();
      ctx.assertSource(operation, source);
      assertBroadcastAllowed();
      let hex: string;
      let txid: string | undefined;
      let steps: Array<{ txid: string; hex: string }> | undefined;
      // Session home proves on the scan worker with the phrase it holds, on
      // either thread mode; the request carries no phrase.
      // Like the scan-worker proof, signing here records the payment in this session.
      const scanProof = kind === "sendPqShielded" || kind === "sendPqTransparentFunded"
        ? async () => {
          const sign = kind === "sendPqShielded" ? source.pqShieldedSign! : source.pqTransparentFundedSign!;
          const signed = JSON.parse(await sign(seed as string, args.to ?? "", args.amountZat ?? "", args.targetHeight ?? 0)) as { txHex: string; txid: string };
          return { hex: signed.txHex, txid: signed.txid, steps: undefined };
        }
        : seed === WORKER_HELD_SEED
        ? source.proveWithHeldSeed && (() => source.proveWithHeldSeed!(kind, args, { dropAfter: ctx.unlockPolicy === "each-spend" }))
        : source.prove && (() => source.prove!(kind, seed, args));
      if (seed === WORKER_HELD_SEED && (!scanProof || source.kind !== "worker")) throw new Error(lockedMessage(kind));
      if (scanProof) {
        // The multicore scan worker proves on its own wallet, whose trees are
        // built, with all of its threads. The wallet records the pending
        // transaction itself, so any failure before broadcast restores `backup`.
        if (!ctx.transport.submit) throw new Error(noSubmit);
        if (!sameLineage()) throw new WalletError("wallet_changed", "the wallet was saved by another tab");
        finishDrain = ctx.beginReservationDrain();
        published = true;
        ({ hex, txid, steps } = await interruptibleProof(source, operation, scanProof, () => {
          proofInterrupted = true;
          // RPCs behind an unfinished proof cannot serialize its reservation.
          // Retirement discards it; the durable wallet remains unchanged.
          published = false;
        }, undefined, true));
        sentTxid = txid;
        ctx.assertSource(operation, source);
        if (!hex) throw new Error("prove returned no transaction");
        if (!sameLineage()) {
          await ctx.adoptSaved(source, operation);
          throw new WalletError("wallet_changed", "the wallet was saved by another tab");
        }
      } else {
        if (seed === WORKER_HELD_SEED || kind === "sendPqShielded" || kind === "sendPqTransparentFunded") throw new Error(lockedMessage(kind));
        let proved: runtime.ProveResult;
        const worker = runtime.getProveWorker();
        if (worker) {
          proved = await interruptibleProof(source, operation, () => runtime.proveInWorker({ snapshot: backup!, kind, mnemonic: seed, ...args }));
        } else {
          const handle = runtime.requireBindings().WasmWallet.fromSnapshot(backup);
          try {
            if (kind === "sendTex") {
              const rawSteps = handle.proveTexSend?.(seed, args.to ?? "", args.amountZec ?? "0", args.maxFeeZat)
                ?? (() => { throw new Error("this wasm build cannot prove ZIP-320 TEX sends"); })();
              const parsedSteps = JSON.parse(rawSteps) as Array<{ txid: string; hex: string }>;
              if (!Array.isArray(parsedSteps) || parsedSteps.length === 0 || !parsedSteps[0]?.hex) {
                throw new Error("proveTexSend returned no transactions");
              }
              const last = parsedSteps[parsedSteps.length - 1]!;
              proved = { hex: last.hex, txid: last.txid, steps: parsedSteps, snapshot: handle.toSnapshot() };
            } else {
              const result = kind === "send"
                ? handle.proveSend(seed, args.to ?? "", args.amountZec ?? "0", args.memo, args.maxFeeZat, args.minConfirmations, ...expiryArgument(args.expiryBlocks))
                : kind === "sendTransparent"
                  ? handle.proveTransparentSend?.(seed, args.to ?? "", args.amountZec ?? "0", args.maxFeeZat, ...expiryArgument(args.expiryBlocks)) ?? (() => { throw new Error("this wasm build cannot prove transparent swap outputs"); })()
                : kind === "sendTransparentFunded"
                  ? handle.proveSendTransparentFunded?.(seed, args.to ?? "", args.amountZec ?? "0", args.memo) ?? (() => { throw new Error("this wasm build cannot prove transparent-funded sends"); })()
                  : handle.proveShield(seed, args.thresholdZat ?? 100_000);
              const parsed = JSON.parse(result) as { hex: string; txid?: string };
              proved = { hex: parsed.hex, ...(parsed.txid ? { txid: parsed.txid } : {}), snapshot: handle.toSnapshot() };
            }
          } finally { handle.free?.(); }
        }
        ctx.assertSource(operation, source);
        if (!proved.hex || !proved.snapshot) throw new Error("prove returned no transaction or wallet snapshot");
        if (!ctx.transport.submit) throw new Error(noSubmit);
        if (!sameLineage()) throw new WalletError("wallet_changed", "the wallet was saved by another tab");
        // Reserve inputs durably before broadcast. Once the request is sent a lost
        // response cannot establish rejection, so its pending transaction survives.
        finishDrain = ctx.beginReservationDrain();
        await source.fromSnapshot(proved.snapshot);
        ctx.assertSource(operation, source);
        published = true;
        hex = proved.hex;
        txid = proved.txid;
        steps = proved.steps;
        sentTxid = txid;
      }
      allTxids = steps && steps.length > 0 ? steps.map((s) => s.txid) : (sentTxid ? [sentTxid] : []);
      assertBroadcastAllowed();
      if (!sentTxid) throw new WalletError("unknown", "The engine did not return a transaction ID; nothing was broadcast.");
      ctx.assertSource(operation, source);
      const payment = (beforeSubmit || requirePayment || args.expiryBlocks !== undefined) && allTxids.length === 1
        ? await paymentInputs(source, sentTxid)
        : undefined;
      ctx.assertSource(operation, source);
      if (requirePayment && !payment) throw noPayment();
      // An older engine ignores the limit. Never send what lives longer than the caller said.
      if (args.expiryBlocks !== undefined &&
          !(payment && payment.expiryHeight > 0 && payment.expiryHeight <= await source.scannedHeight() + args.expiryBlocks)) {
        throw new WalletError("unknown", "This wallet engine did not apply the payment's expiry; nothing was broadcast.");
      }
      ctx.assertSource(operation, source);
      // Re-verify spending consensus branch immediately before persisting and dispatching
      // so a long software proof crossing a network upgrade never broadcasts stale-branch bytes.
      await assertSpendingConsensus(ctx.transport, ctx.network, scanned, runtime.requireBindings().consensusBranchId, operation.signal);
      ctx.assertSource(operation, source);
      const submissionContext = { txid: sentTxid };
      const reservationGeneration = runtime.runtimeState.persistGen;
      if (!sameLineage()) throw new WalletError("wallet_changed", "the wallet was saved by another tab");
      await ctx.persist({ epoch: stateAtSend, baseKey: baseAtSend });
      ctx.assertSource(operation, source);
      if (reservationGeneration !== runtime.runtimeState.persistGen) throw new Error("saving the pending transaction was cancelled; transaction was not broadcast");
      // A conflicting save reloaded this tab. The proved bytes belong to the
      // wallet that was replaced, so they must not be broadcast.
      if (!sameLineage()) throw new WalletError("wallet_changed", "the wallet was saved by another tab");
      assertBroadcastAllowed();
      if (beforeSubmit) {
        const reservedTxid = sentTxid;
        // Await the commit itself: aborting this wait can race a successful write.
        // The hook must reject before committing or resolve after committing.
        await beforeSubmit(
          { txid: reservedTxid, ...(allTxids.length > 1 ? { txids: allTxids } : {}), ...(payment ? { payment } : {}) },
          operation.signal,
        );
        receiptCommitted = true;
      }
      ctx.assertSource(operation, source);
      assertBroadcastAllowed();
      ctx.bus.emit("broadcast", { kind: (kind === "sendTransparent" || kind === "sendTransparentFunded" || kind === "sendTex" || kind === "sendPqShielded" || kind === "sendPqTransparentFunded") ? "send" : kind, ...(sentTxid ? { txid: sentTxid } : {}) });
      ctx.assertSource(operation, source);
      assertBroadcastAllowed();
      broadcastStarted = true;
      finishDrain?.();
      // Stop waiting on close/replacement without claiming the already-started
      // request was cancelled. The pending transaction and known ID survive.
      if (steps && steps.length > 1) {
        let lastSubmitted = "";
        for (let idx = 0; idx < steps.length; idx++) {
          const step = steps[idx]!;
          try {
            lastSubmitted = await abortable(operation.signal, () => ctx.transport.submit!(step.hex, operation.signal, { txid: step.txid }));
            ctx.assertSource(operation, source);
            acceptedSteps = idx + 1;
          } catch (stepErr) {
            if (operation.signal.aborted || source !== ctx.session) throw stepErr;
            const stepVerdict = runtime.submitVerdict(stepErr);
            if (stepVerdict === "accepted") {
              acceptedSteps = idx + 1;
              lastSubmitted = step.txid;
              continue;
            }
            if (idx === 0 && stepVerdict === "rejected") {
              // Step 1 itself was definitively rejected before entering the mempool;
              // safe to roll back both saved steps.
              throw stepErr;
            }
            // Step 1 already succeeded (or its outcome is unknown): funds may already
            // sit at the ephemeral transparent address. Keep the saved bundle durable
            // and never roll back or claim notes are free again.
            multiStepPartial = true;
            throw stepErr;
          }
        }
        return txid ?? (/^[0-9a-f]{64}$/i.test(lastSubmitted) ? lastSubmitted.toLowerCase() : undefined);
      }
      const submitted = await abortable(operation.signal, () => ctx.transport.submit!(hex, operation.signal, submissionContext));
      ctx.assertSource(operation, source);
      return txid ?? (/^[0-9a-f]{64}$/i.test(submitted) ? submitted.toLowerCase() : undefined);
    } catch (e) {
      if (proofInterrupted) throw new DOMException("wallet proof cancelled before broadcast", "AbortError");
      if (operation.signal.aborted || source !== ctx.session) {
        if (broadcastStarted || receiptCommitted) throw new WalletError("broadcast_failed",
          "Wallet changed after its payment receipt was committed. Check this transaction before sending another payment.", e, { txid: sentTxid });
        throw e;
      }
      // After wallet_changed this tab already holds the saved state, which
      // never had this send.
      const reloaded = isWalletError(e) && e.code === "wallet_changed";
      if (!broadcastStarted && !receiptCommitted && published) {
        try {
          await undoSend();
        } catch (undoError) {
          if (!reloaded) { rollbackFailure = undoError; throw undoError; }
        }
      }
      const message = e instanceof Error ? e.message : String(e);
      if (multiStepPartial || acceptedSteps > 0) {
        const detail =
          acceptedSteps > 0
            ? `after step ${acceptedSteps} was accepted; do not send again—resubmit pending step 2 or shield expired ephemeral funds`
            : "during step 1 submission; check transaction status before sending again";
        throw new WalletError(
          "broadcast_failed",
          `multi-step TEX payment did not finish ${detail}: ${message}`,
          e,
          { txid: sentTxid },
        );
      }
      const verdict = broadcastStarted ? runtime.submitVerdict(e) : null;
      if (verdict === "accepted") return sentTxid;
      if (verdict === "rejected") {
        // The node refused this transaction: undo it now (its notes are free
        // again) rather than keep resending it until it expires.
        await undoSend();
        throw new WalletError("broadcast_rejected", `broadcast rejected: ${message}`, e, { txid: sentTxid });
      }
      if (broadcastStarted || receiptCommitted) {
        // The txid lets the app show this send as pending (it is saved and
        // resent) instead of offering a retry that could pay twice.
        throw new WalletError(
          "broadcast_failed",
          `broadcast outcome unknown; check the transaction before sending another payment: ${message}`,
          e,
          { txid: sentTxid },
        );
      }
      if (isWalletError(e)) throw e;
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      if (classifyWalletError(message) === "expiry_conflict") throw new WalletError("expiry_conflict", message, e);
      throw new Error(treeConflictUserMessage(message));
    } finally {
      finishDrain?.(rollbackFailure);
      if (runtime.runtimeState.spendingOperation === operation.signal) runtime.runtimeState.spendingOperation = null;
      if (!operation.signal.aborted && ctx.unlockPolicy === "each-spend") {
        ctx.spendingSeed = null;
        runtime.runtimeState.moduleSpendingSeed = null;
        runtime.saveSessionSeed(null);
        // A spend that failed before proving left the worker's phrase in place.
        ctx.dropWorkerSeed(source, spentHold);
      }
    }
  }

  /**
   * Interrupt the exact actor on close/replacement, without touching a successor.
   * `onScanWorker` says the proof runs on the scan worker (a multicore worker
   * always; any worker with a session-home phrase), not the prove worker.
   */
  async function interruptibleProof<T>(source: ScanSession, operation: WalletOperation,
    start: () => Promise<T>, onScanInterrupted?: () => void, signal?: AbortSignal, onScanWorker = !!source.prove): Promise<T> {
    const signals = [ctx.disposeWaits.signal, operation.signal, ...(signal ? [signal] : [])];
    signals.forEach(value => value.throwIfAborted());
    const statelessWorker = onScanWorker ? null : runtime.getProveWorker();
    const interrupt = () => {
      if (onScanWorker) {
        if (!interruptScanWorkerSession(source)) return;
        if (runtime.runtimeState.liveWorkerWallet?.session === source) runtime.runtimeState.liveWorkerWallet = null;
        onScanInterrupted?.();
      } else if (statelessWorker && runtime.runtimeState.proveWorker === statelessWorker) {
        runtime.proveWorkerSessions.get(statelessWorker)?.fail(new DOMException("wallet proof cancelled before broadcast", "AbortError"));
      }
    };
    signals.forEach(value => value.addEventListener("abort", interrupt, { once: true }));
    try { return await start(); }
    finally { signals.forEach(value => value.removeEventListener("abort", interrupt)); }
  }

  /** The killed worker cannot answer rollback RPCs. Recover its latest durable state locally. */
  async function recoverInterruptedSession(source: ScanSession, operation: WalletOperation): Promise<ScanSession> {
    operation.assertCurrent();
    if (source !== ctx.session) throw new DOMException("wallet changed during proof cancellation", "AbortError");
    if (!walletStorageAvailable()) throw new WalletError("wallet_db", "Local wallet storage is unavailable during proof cancellation.");
    const record = await readSavedSnapshotRecord(operation.signal);
    operation.assertCurrent();
    if (!record || record.generation !== ctx.storageGeneration) {
      throw new WalletError("wallet_changed", "The saved wallet changed during proof cancellation; reopen it.");
    }
    const next = ctx.bindLocal(runtime.requireBindings().WasmWallet.fromSnapshot(record.bytes), operation, record.generation);
    ctx.applyLoaded(record, ctx.copyLegacy(record));
    ctx.stateEpoch += 1;
    return next;
  }

  /** Stateless PCZT proving where it is fastest: the multicore scan worker, the prove worker, or here. */
  async function proveHardwarePczt(source: ScanSession, pczt: Uint8Array): Promise<Uint8Array> {
    if (!source.prove && runtime.getProveWorker()) {
      const copy = pczt.slice();
      const data = await runtime.workerCall({ kind: "hardwareProve", pczt: copy.buffer }, [copy.buffer]);
      const out = data.pczt as ArrayBuffer | Uint8Array;
      return out instanceof Uint8Array ? out : new Uint8Array(out);
    }
    const { bytes } = await source.hardware("prove", { pczt });
    if (!bytes) throw new Error("hardware prove returned no PCZT");
    return bytes;
  }

  /**
   * Hardware send: PCZT → (prove ∥ device review) → apply signatures →
   * finalize → persist the pending transaction → broadcast. Notes are
   * reserved in memory while the device signs. Any failure before broadcast
   * undoes only this send (its reservations and, once finalized, its pending
   * transaction) and saves that, so sync and address changes made while the
   * device was busy are kept.
   */
  function hardwareSubmit(
    args: { to: string; amountZec: string; memo?: string },
    opts: HardwareSendOptions,
  ): Promise<string | undefined> {
    return runtime.withOriginSpendLock(() => hardwareSubmitHere(args, opts));
  }

  async function hardwareSubmitHere(
    args: { to: string; amountZec: string; memo?: string },
    { signer, onStage: userOnStage, signal, beforeBroadcast, beforeSubmit, requirePayment }: HardwareSendOptions,
  ): Promise<string | undefined> {
    if (!ctx.session) throw new Error("no wasm wallet");
    let source = ctx.session;
    const operation = ctx.sessionOperation ?? captureWalletOperation();
    ctx.assertSource(operation, source);
    const waitForDevice = async <T>(start: () => Promise<T>): Promise<T> => {
      const waiting = new AbortController();
      const signals = [ctx.disposeWaits.signal, operation.signal, ...(signal ? [signal] : [])];
      const listeners = signals.map(source => {
        const forward = () => waiting.abort(source.reason);
        source.addEventListener("abort", forward, { once: true });
        if (source.aborted) forward();
        return () => source.removeEventListener("abort", forward);
      });
      try { return await abortable(waiting.signal, start); }
      finally { listeners.forEach(remove => remove()); }
    };
    const assertReviewCurrent = () => {
      if (ctx.disposing) throw new DOMException("wallet closing before broadcast", "AbortError");
      signal?.throwIfAborted();
      if (beforeBroadcast && beforeBroadcast() !== true) throw new DOMException("Send review expired or was cancelled before broadcast", "AbortError");
    };
    assertReviewCurrent();
    if (runtime.runtimeState.spendingOperation) throw new WalletError("busy", "a wallet spend is already in progress");
    runtime.runtimeState.spendingOperation = operation.signal;
    // A progress callback must not be able to fail (or half-finish) a send.
    const onStage = (stage: HardwareSignStage) => {
      if (ctx.disposing || signal?.aborted || operation.signal.aborted || source !== ctx.session) return;
      try {
        userOnStage?.(stage);
      } catch {
        console.warn("hardware onStage callback threw");
      }
    };
    let proofInterrupted = false;
    let removeReservationInterrupt: (() => void) | undefined;
    let reserved = false;
    let finalizedTxid: string | undefined;
    let broadcastStarted = false;
    let receiptCommitted = false;
    let stateAtHardware = 0;
    let finishDrain: ((error?: unknown) => void) | undefined;
    let rollbackFailure: unknown;
    try {
      await ctx.refreshIfStale(source, operation);
      stateAtHardware = ctx.stateEpoch;
      const baseAtHardware = ctx.savedKeySeen;
      if (!ctx.transport.submit) throw new Error("this block transport cannot broadcast (use the loopback /lwd proxy)");
      const [scanned, tip] = await Promise.all([source.scannedHeight(), abortable(operation.signal, () => ctx.transport.tip(operation.signal))]);
      ctx.assertSource(operation, source);
      await assertSpendingConsensus(ctx.transport, ctx.network, scanned, runtime.requireBindings().consensusBranchId, operation.signal);
      ctx.assertSource(operation, source);
      if (tip - scanned > runtime.SPEND_MAX_LAG_BLOCKS) {
        throw new WalletError("sync_required", `wallet is ${tip - scanned} blocks behind the chain tip; sync before sending`);
      }
      onStage("connecting");
      // Check the device before reserving anything.
      const appVersion = signer.device === "ledger" ? await waitForDevice(() => signer.appVersion()) : undefined;
      ctx.assertSource(operation, source);
      assertReviewCurrent();
      finishDrain = ctx.beginReservationDrain();
      const reservationSource = source;
      const reservationSignals = [ctx.disposeWaits.signal, operation.signal, ...(signal ? [signal] : [])];
      const interruptReservation = () => {
        if (broadcastStarted || reservationSource.kind !== "worker" || !interruptScanWorkerSession(reservationSource)) return;
        proofInterrupted = true;
        if (runtime.runtimeState.liveWorkerWallet?.session === reservationSource) runtime.runtimeState.liveWorkerWallet = null;
      };
      reservationSignals.forEach(value => value.addEventListener("abort", interruptReservation, { once: true }));
      removeReservationInterrupt = () => reservationSignals.forEach(value => value.removeEventListener("abort", interruptReservation));
      const created = await source.hardware("createSend", args);
      reserved = true;
      ctx.assertSource(operation, source);
      const pczt = created.bytes;
      if (!pczt) throw new Error("hardware send returned no PCZT");
      // The device only ever sees what it needs: a Ledger gets APDUs built from
      // the PCZT, a Keystone a redacted copy.
      const request = signer.device === "ledger"
        ? await source.hardware("ledgerPlan", { pczt, appVersion: appVersion ?? "" })
        : await source.hardware("signerCopy", { pczt, copy: "full" });
      ctx.assertSource(operation, source);
      // Prove while the user reviews on the device.
      const proving = interruptibleProof(source, operation, () => proveHardwarePczt(source, pczt),
        () => { proofInterrupted = true; }, signal);
      proving.catch(() => undefined);
      let signed: Uint8Array | undefined;
      if (signer.device === "ledger") {
        const plan = JSON.parse(request.json ?? "{}") as LedgerSigningPlan;
        const responses = await waitForDevice(() => signer.exchange(plan, onStage));
        ctx.assertSource(operation, source);
        onStage("proving");
        const proved = await proving;
        ctx.assertSource(operation, source);
        signed = (await source.hardware("ledgerApply", {
          pczt: proved,
          json: JSON.stringify(responses.map((r) => hardwareHex.hex(r))),
        })).bytes;
      } else {
        if (!request.bytes) throw new Error("hardware signer copy is missing");
        onStage("reviewing");
        const deviceSigned = await waitForDevice(() => signer.sign(request.bytes!));
        ctx.assertSource(operation, source);
        onStage("proving");
        const proved = await proving;
        ctx.assertSource(operation, source);
        signed = (await source.hardware("combine", { pczt: proved, signed: deviceSigned })).bytes;
      }
      ctx.assertSource(operation, source);
      if (!signed) throw new Error("applying the device signatures returned no PCZT");
      if (ctx.stateEpoch !== stateAtHardware) {
        throw new WalletError("wallet_changed", "the wallet was saved by another tab");
      }
      const done = JSON.parse((await source.hardware("finalize", { pczt: signed })).json ?? "{}") as {
        txid?: string;
        hex?: string;
      };
      finalizedTxid = done.txid;
      ctx.assertSource(operation, source);
      if (!done.hex) throw new Error("finalize returned no transaction");
      if (!finalizedTxid) throw new WalletError("unknown", "The engine did not return a transaction ID; nothing was broadcast.");
      await assertSpendingConsensus(ctx.transport, ctx.network, await source.scannedHeight(), runtime.requireBindings().consensusBranchId, operation.signal);
      ctx.assertSource(operation, source);
      const submissionContext = { txid: finalizedTxid };
      if (ctx.stateEpoch !== stateAtHardware) {
        throw new WalletError("wallet_changed", "the wallet was saved by another tab");
      }
      // Reserve inputs durably before broadcast (see proveAndSubmit).
      const reservationGeneration = runtime.runtimeState.persistGen;
      await ctx.persist({ epoch: stateAtHardware, baseKey: baseAtHardware });
      ctx.assertSource(operation, source);
      if (reservationGeneration !== runtime.runtimeState.persistGen) throw new Error("saving the pending transaction was cancelled; transaction was not broadcast");
      if (ctx.stateEpoch !== stateAtHardware) {
        throw new WalletError("wallet_changed", "the wallet was saved by another tab");
      }
      onStage("broadcasting");
      ctx.assertSource(operation, source);
      assertReviewCurrent();
      const payment = beforeSubmit || requirePayment ? await paymentInputs(source, finalizedTxid) : undefined;
      ctx.assertSource(operation, source);
      if (requirePayment && !payment) throw noPayment();
      assertReviewCurrent();
      if (beforeSubmit) {
        const reservedTxid = finalizedTxid;
        // Signing is finished. Cancellation must not kill this actor while the
        // application is committing the already-signed receipt.
        removeReservationInterrupt?.();
        removeReservationInterrupt = undefined;
        await beforeSubmit({ txid: reservedTxid, ...(payment ? { payment } : {}) }, operation.signal);
        receiptCommitted = true;
      }
      ctx.assertSource(operation, source);
      assertReviewCurrent();
      ctx.bus.emit("broadcast", { kind: "send", txid: finalizedTxid });
      ctx.assertSource(operation, source);
      assertReviewCurrent();
      broadcastStarted = true;
      finishDrain?.();
      const submitted = await abortable(operation.signal, () => ctx.transport.submit!(done.hex!, operation.signal, submissionContext));
      ctx.assertSource(operation, source);
      return done.txid ?? (/^[0-9a-f]{64}$/i.test(submitted) ? submitted.toLowerCase() : undefined);
    } catch (e) {
      if (operation.signal.aborted || source !== ctx.session) {
        if (broadcastStarted || receiptCommitted) throw new WalletError("broadcast_failed",
          "Wallet changed after its payment receipt was committed. Check this transaction before sending another payment.", e, { txid: finalizedTxid });
        throw e;
      }
      if (proofInterrupted && reserved && !broadcastStarted) {
        try { source = await recoverInterruptedSession(source, operation); }
        catch (error) { rollbackFailure = error; throw error; }
      }
      const reloaded = isWalletError(e) && e.code === "wallet_changed";
      if (!broadcastStarted && !receiptCommitted && reserved && !reloaded) {
        // Durable too: a background save may already hold the reservation
        // or the finalized transaction.
        try {
          for (let attempt = 0; attempt < 4; attempt++) {
            await source.hardware("rollback", finalizedTxid ? { txid: finalizedTxid } : {});
            ctx.assertSource(operation, source);
            const epoch = ctx.stateEpoch;
            try {
              await ctx.persist({ epoch, baseKey: ctx.savedKeySeen });
            } catch (error) {
              if (!isWalletError(error) || error.code !== "wallet_changed" || attempt === 3) throw error;
              continue;
            }
            if (ctx.stateEpoch === epoch) break;
          }
        } catch (error) { rollbackFailure = error; throw error; }
      }
      if (proofInterrupted && !broadcastStarted) throw new DOMException("wallet proof cancelled before broadcast", "AbortError");
      const message = e instanceof Error ? e.message : String(e);
      const verdict = broadcastStarted ? runtime.submitVerdict(e) : null;
      if (verdict === "accepted") return finalizedTxid;
      if (verdict === "rejected" && finalizedTxid) {
        for (let attempt = 0; attempt < 4; attempt++) {
          await source.hardware("rollback", { txid: finalizedTxid });
          ctx.assertSource(operation, source);
          const epoch = ctx.stateEpoch;
          const base = ctx.savedKeySeen;
          try {
            await ctx.persist({ epoch, baseKey: base });
          } catch (error) {
            if (!isWalletError(error) || error.code !== "wallet_changed" || attempt === 3) throw error;
            continue;
          }
          if (ctx.stateEpoch === epoch) break;
        }
        throw new WalletError("broadcast_rejected", `broadcast rejected: ${message}`, e, { txid: finalizedTxid });
      }
      if (broadcastStarted || receiptCommitted) {
        throw new WalletError(
          "broadcast_failed",
          `broadcast outcome unknown; transaction remains pending. Sync before retrying: ${message}`,
          e,
          { txid: finalizedTxid },
        );
      }
      throw WalletError.fromUnknown(e);
    } finally {
      removeReservationInterrupt?.();
      finishDrain?.(rollbackFailure);
      if (runtime.runtimeState.spendingOperation === operation.signal) runtime.runtimeState.spendingOperation = null;
    }
  }

  /** Resend one already-signed Rust-owned payment without creating or signing another. */
  async function retryPendingSubmission(txid: string, options: { signal?: AbortSignal } = {}): Promise<{ txid: string }> {
    if (typeof txid !== "string" || !/^[0-9a-f]{64}$/.test(txid)) {
      return Promise.reject(new WalletError("unknown", "Choose an exact saved transaction ID."));
    }
    const called = ctx.sessionOperation ?? captureWalletOperation();
    const wait = AbortSignal.any([called.signal, ctx.disposeWaits.signal, ...(options.signal ? [options.signal] : [])]);
    wait.throwIfAborted();
    return runtime.withOriginSpendLock(async () => {
      wait.throwIfAborted();
      await abortable(wait, () => called.ready());
      called.assertCurrent();
      if (ctx.disposing) throw new DOMException("wallet closing before retry", "AbortError");
      if (!walletStorageAvailable()) throw new WalletError("wallet_db", "Saved payment storage is unavailable. Nothing was submitted.");
      if (!ctx.transport.submit) throw new WalletError("transport", "This connection cannot submit a saved payment.");
      if (runtime.runtimeState.spendingOperation) throw new WalletError("busy", "a wallet spend is already in progress");
      runtime.runtimeState.spendingOperation = wait;
      let started = false;
      try {
        if (!ctx.currentSession() && !(await abortable(wait, () => ctx.loadIfNeeded()))) {
          throw new WalletError("not_found", "No saved wallet is available.");
        }
        called.assertCurrent();
        const source = ctx.session;
        if (!source) throw new WalletError("not_found", "No saved wallet is available.");
        const current = () => {
          wait.throwIfAborted();
          ctx.assertSource(called, source);
          if (ctx.disposing) throw new DOMException("wallet closing before retry", "AbortError");
        };
        current();
        await abortable(wait, () => ctx.refreshIfStale(source, called));
        current();
        const epoch = ctx.stateEpoch;
        const baseKey = ctx.savedKeySeen;
        const submissions = await abortable(wait, () => source.pendingSubmissions());
        current();
        const pending = submissions.filter(value => value.txid === txid);
        if (pending.length !== 1 || !pending[0].hex) {
          throw new WalletError("not_found", "This transaction is not eligible for a saved-byte retry.");
        }
        const hex = pending[0].hex;
        const generation = runtime.runtimeState.persistGen;
        // Await the commit itself. Cancellation may race a successful commit,
        // but no network request begins until durability and ownership agree.
        await ctx.persist({ epoch, baseKey });
        current();
        if (ctx.stateEpoch !== epoch || runtime.runtimeState.persistGen !== generation) {
          throw new WalletError("wallet_changed", "The saved wallet changed. Nothing was resubmitted.");
        }
        const eligible = await abortable(wait, () => source.pendingSubmissions());
        current();
        if (ctx.stateEpoch !== epoch || runtime.runtimeState.persistGen !== generation || eligible.filter(value => value.txid === txid && value.hex === hex).length !== 1) {
          throw new WalletError("wallet_changed", "The saved payment changed. Nothing was resubmitted.");
        }
        started = true;
        const acknowledged = await abortable(wait, () => ctx.transport.submit!(hex, wait, { txid }));
        current();
        if (acknowledged !== txid) {
          throw new WalletError("broadcast_failed", "The provider did not acknowledge this exact saved transaction.", undefined, { txid });
        }
        if (ctx.stateEpoch !== epoch || runtime.runtimeState.persistGen !== generation) {
          throw new WalletError("wallet_changed", "The wallet changed after the retry started.");
        }
        return { txid };
      } catch (error) {
        // This payment predates the retry. A refused or unacknowledged retry
        // never releases its inputs or deletes the original durable receipt.
        if (!started) throw error;
        if (!wait.aborted && runtime.submitVerdict(error) === "rejected") {
          throw new WalletError("broadcast_rejected", "The retry was refused. The saved transaction remains pending; check its history before another payment.", error, { txid });
        }
        throw new WalletError("broadcast_failed", "The retry outcome is unknown. The signed transaction remains saved; check its history before another payment.", error, { txid });
      } finally {
        if (runtime.runtimeState.spendingOperation === wait) runtime.runtimeState.spendingOperation = null;
      }
    });
  }

  function lockedMessage(action: string): string {
    return `re-enter spending seed to ${action} (mnemonic is not stored in the snapshot)`;
  }

  function requireSeed(action: string): SpendSeed {
    // Session home never reads a phrase from this thread, even one set
    // through the lab's setWasmSpendingSeed.
    if (ctx.seedHome === "session") {
      if (!ctx.hasSeed()) throw new Error(lockedMessage(action));
      return WORKER_HELD_SEED;
    }
    const seed = ctx.spendingSeed || runtime.runtimeState.moduleSpendingSeed;
    if (!seed) throw new Error(lockedMessage(action));
    return seed;
  }

  /** Once submitted, even a failed UI refresh must retain the receipt.
   *  Do not fire a synchronous mempool() probe right after submit() — that
   *  correlates broadcast timing with wallet polling on the wire. */
  async function finishSpend(txid: string | undefined, operation: WalletOperation, source: ScanSession, publicationSignal?: AbortSignal) {
    try {
      ctx.assertSource(operation, source);
      const wallet = await ctx.snap();
      ctx.assertSource(operation, source);
      const balance = balanceEvent(wallet);
      if (balance && !publicationSignal?.aborted) ctx.bus.emit("balance", balance);
      return txid ? { ...wallet, txid } : wallet;
    } catch (error) {
      throw new WalletError("broadcast_failed", "Submission finished but the wallet could not refresh. Check this transaction before sending another payment.", error, { txid });
    }
  }

  async function parseFeeJson(raw: string): Promise<FeeEstimate> {
    const v = JSON.parse(raw) as FeeEstimate;
    if (typeof v.feeZat !== "number") throw new Error("invalid fee estimate");
    return v;
  }

  async function parseMaxJson(raw: string): Promise<MaxSend> {
    const v = JSON.parse(raw) as MaxSend;
    if (typeof v.maxSendZat !== "number") throw new Error("invalid max send");
    return v;
  }
  return { retryPendingSubmission, transparentSendSource, proveAndSubmit, proveAndSubmitHere, hardwareSubmit, requireSeed, finishSpend, parseFeeJson, parseMaxJson };
}
