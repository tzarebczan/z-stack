import { WalletError } from "@z-stack/core";
import { abortable } from "./abort";

export type TransparentScanMode = "off" | "compact" | "pir" | "compact-plus-pir";
export function transparentScanMode(value: unknown): TransparentScanMode {
  if (value === undefined) return "off";
  if (value === "off" || value === "compact" || value === "pir" || value === "compact-plus-pir") return value;
  throw new WalletError("unknown", "transparentScan must be off, compact, pir or compact-plus-pir.");
}

/** Rust-produced public routing selectors and PIR ciphertext. No scripts or wallet identifiers. */
export type PrivateTransparentTransport = {
  readonly sourceId: string;
  exchange: (request: {
    operation: Uint8Array;
    anchor: { height: number; hash: string };
  }, signal: AbortSignal) => Promise<Uint8Array>;
};
export type PrivateTransparentOperation = "begin" | "advance" | "accept" | "chain" | "ack" | "cancel" | "status";
export type PrivateTransparentCandidate = { bytes: Uint8Array; previewJson: string };
export type PrivateTransparentHost = {
  supportsPrivateTransparentCheckpoints?: () => Promise<boolean>;
  privateTransparentSnapshot?: (checkpointId: string, binary?: boolean) => Promise<PrivateTransparentCandidate>;
  commitPrivateTransparentCheckpoint?: (checkpointId: string, commit: (candidate: PrivateTransparentCandidate, acknowledge: () => Promise<void>) => Promise<void>, assertCurrent: () => void, failed: (error: unknown, discard: () => Promise<void>) => Promise<"preserve" | "retire">, binary?: boolean) => Promise<void>;
  privateTransparent?: (operation: PrivateTransparentOperation, bytes: Uint8Array) => Promise<Uint8Array>;
};

const EMPTY = new Uint8Array();
const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();
const encode = (value: unknown) => encoder.encode(JSON.stringify(value));
function point(value: unknown): { height: number; hash: string } {
  if (typeof value !== "object" || value === null || !("height" in value) || !("hash" in value)
    || typeof value.height !== "number" || !Number.isSafeInteger(value.height) || value.height < 0 || value.height > 0xffff_ffff
    || typeof value.hash !== "string" || !/^[0-9a-f]{64}$/.test(value.hash)) throw new Error("transparent_pir_engine_invalid");
  return { height: value.height, hash: value.hash };
}
function json(bytes: Uint8Array, max: number): unknown {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > max) throw new Error("transparent_pir_size_limit");
  return JSON.parse(decoder.decode(bytes));
}

/** One bounded Rust-owned recovery pass. A checkpoint is acknowledged only after storage commits. */
async function syncPrivateTransparentPass({ source, transport, signal, assertCurrent, checkpoint, treeState }: {
  source: PrivateTransparentHost;
  transport: PrivateTransparentTransport;
  signal: AbortSignal;
  assertCurrent: () => void;
  checkpoint: (checkpointId?: string) => Promise<void>;
  treeState: ((height: number, signal: AbortSignal) => Promise<{ height: number; hash: string }>) | undefined;
}, budget: { signal: AbortSignal; deadline: AbortSignal; exceeded: Error }): Promise<"complete" | "scanning" | "publication-lag" | "history-metadata-limit" | "scope-growth" | "chain-continuation"> {
  const engine = source.privateTransparent;
  if (!engine) throw new Error("WASM needs a transparent PIR upgrade");
  if (!/^[0-9a-f]{64}$/.test(transport.sourceId)) throw new Error("transparent_pir_source_invalid");
  const current = () => { signal.throwIfAborted(); assertCurrent(); };
  let began = false;
  let advancedWindow = false;
  let committed = false;
  // Overlap public map boundary reads only. An unconsumed reply is never
  // evidence. Rust must ask for each point and gets only the chain's own hash.
  const stopReads = new AbortController();
  const readSignal = AbortSignal.any([signal, stopReads.signal]);
  type ReadResult = { point: ReturnType<typeof point> } | { error: unknown };
  const reads = new Map<number, Promise<ReadResult>>();
  const invoke = async (operation: PrivateTransparentOperation, bytes = EMPTY) => {
    current();
    const result = await engine(operation, bytes);
    current();
    return result;
  };
  try {
    if (!source.privateTransparentSnapshot || !source.commitPrivateTransparentCheckpoint
      || await source.supportsPrivateTransparentCheckpoints?.() !== true)
      throw new Error("WASM needs a transactional transparent PIR upgrade");
    current();
    began = true;
    const anchor = point(json(await invoke("begin", encode({ source_id: transport.sourceId })), 1024));
    await checkpoint();
    current();
    for (let steps = 0; steps < 512; steps++) {
      const step = json(await invoke("advance"), 1024 * 1024);
      if (typeof step !== "object" || step === null || !("kind" in step)) throw new Error("transparent_pir_engine_invalid");
      switch (step.kind) {
        case "exchange": {
          if (!("request_id" in step) || typeof step.request_id !== "number" || !Number.isSafeInteger(step.request_id)
            || step.request_id < 0 || !("operation" in step)) throw new Error("transparent_pir_engine_invalid");
          const result = await abortable(signal, () => transport.exchange({ operation: encode(step.operation), anchor }, signal));
          current();
          const reply = json(result, 24 * 1024 * 1024);
          await invoke("accept", encode({ request_id: step.request_id, reply }));
          break;
        }
        case "need_chain": {
          const required = point(step);
          if (!treeState) throw new Error("transparent_pir_chain_unavailable");
          const following = "following" in step ? step.following : [];
          if (!Array.isArray(following) || following.length > 3 || required.height > anchor.height ||
              following.some(h => !Number.isSafeInteger(h) || h < 0 || h > anchor.height)) {
            throw new Error("transparent_pir_engine_invalid");
          }
          const heights = new Set<number>([required.height, ...following]);
          if (heights.size !== following.length + 1 ||
              [...reads.keys()].some(h => !heights.has(h))) throw new Error("transparent_pir_engine_invalid");
          for (const height of heights) {
            if (reads.has(height)) continue;
            current();
            // Consume rejections immediately even if a later request fails first.
            reads.set(height, abortable(readSignal, () => treeState(height, readSignal))
              .then(value => ({ point: point(value) })).catch(error => ({ error })));
          }
          const response = await reads.get(required.height)!;
          reads.delete(required.height);
          current();
          if ("error" in response) throw response.error;
          const accepted = response.point;
          if (following.length) advancedWindow = true;
          current();
          if (accepted.height !== required.height) throw new Error("transparent_pir_chain_invalid");
          // Rust compares this independently retrieved point with the advertised shard anchor.
          await invoke("chain", encode(accepted));
          break;
        }
        case "checkpoint": {
          if (!("checkpoint_id" in step) || typeof step.checkpoint_id !== "string"
            || !/^[0-9a-f]{64}$/.test(step.checkpoint_id)) throw new Error("transparent_pir_engine_invalid");
          await checkpoint(step.checkpoint_id);
          current();
          committed = true;
          await checkpoint();
          current();
          break;
        }
        case "stopped": {
          if (!("status" in step) || typeof step.status !== "object" || step.status === null || !("kind" in step.status))
            throw new Error("transparent_pir_engine_invalid");
          // Finish the next page of historical boundaries during restore, under
          // the same 64-read and 120s host budgets, after a durable checkpoint.
          if (step.status.kind === "incomplete" && "reason" in step.status &&
              step.status.reason === "chain_budget" && advancedWindow && committed) return "chain-continuation";
          // The publisher has not reached this wallet's block yet.
          if (step.status.kind === "incomplete" && "reason" in step.status &&
              step.status.reason === "publication_lag") return "publication-lag";
          if (step.status.kind !== "complete") return step.status.kind === "incomplete"
            && "reason" in step.status && step.status.reason === "history_metadata_limit" ? "history-metadata-limit" : "scanning";
          const status = json(await invoke("status"), 16 * 1024);
          return typeof status === "object" && status !== null && "completion" in status
            && status.completion === "complete-for-enrolled-scope" ? "complete" : "scope-growth";
        }
        default: throw new Error("transparent_pir_engine_invalid");
      }
    }
    return "scanning";
  } catch (error) {
    if (error !== budget.exceeded && (!budget.deadline.aborted || error !== budget.deadline.reason)) throw error;
    const currentBudget = () => { budget.signal.throwIfAborted(); assertCurrent(); };
    const invokeBudget = async (operation: PrivateTransparentOperation, bytes = EMPTY) => {
      currentBudget();
      const result = await engine(operation, bytes);
      currentBudget();
      return result;
    };
    // Only this task's resource budget may checkpoint validated work after its network signal expires.
    // User cancellation, replacement and storage failures retain their ordinary discard behavior.
    for (let steps = 0; steps < 8; steps++) {
      const step = json(await invokeBudget("advance", steps === 0 ? encode({ budget_yield: true }) : EMPTY), 1024 * 1024);
      if (typeof step !== "object" || step === null || !("kind" in step)) throw new Error("transparent_pir_engine_invalid");
      if (step.kind === "checkpoint") {
        if (!("checkpoint_id" in step) || typeof step.checkpoint_id !== "string"
          || !/^[0-9a-f]{64}$/.test(step.checkpoint_id)) throw new Error("transparent_pir_engine_invalid");
        await checkpoint(step.checkpoint_id);
        currentBudget();
        await checkpoint();
        currentBudget();
      } else if (step.kind === "stopped") {
        if (!("status" in step) || typeof step.status !== "object" || step.status === null || !("kind" in step.status))
          throw new Error("transparent_pir_engine_invalid");
        if (step.status.kind !== "complete") return step.status.kind === "incomplete"
            && "reason" in step.status && step.status.reason === "history_metadata_limit" ? "history-metadata-limit" : "scanning";
        const status = json(await invokeBudget("status"), 16 * 1024);
        return typeof status === "object" && status !== null && "completion" in status
          && status.completion === "complete-for-enrolled-scope" ? "complete" : "scanning";
      } else throw new Error("transparent_pir_budget_yield_invalid");
    }
    throw new Error("transparent_pir_budget_yield_limit");
  } finally {
    stopReads.abort();
    // Cancel only this engine session; obsolete worker RPC guards cannot reach a successor.
    if (began) await engine("cancel", EMPTY).catch(() => {});
  }
}

/** Repeat activity-driven gap expansion within one bounded, cancellable sync task. */
export async function syncPrivateTransparent(input: Parameters<typeof syncPrivateTransparentPass>[0]): Promise<"complete" | "scanning" | "publication-lag" | "history-metadata-limit"> {
  const deadline = AbortSignal.timeout(120_000);
  const signal = AbortSignal.any([input.signal, deadline]);
  let exchanges = 0, chainReads = 0, downloaded = 0, uploaded = 0;
  const budgetExceeded = new Error("transparent_pir_pass_budget");
  const transport: PrivateTransparentTransport = { sourceId: input.transport.sourceId, exchange: async (request, wait) => {
    if (++exchanges > 64 || uploaded + request.operation.length > 32 * 1024 * 1024) throw budgetExceeded;
    uploaded += request.operation.length;
    const reply = await input.transport.exchange(request, wait);
    downloaded += reply.length;
    if (downloaded > 256 * 1024 * 1024) throw budgetExceeded;
    return reply;
  } };
  const readChain = input.treeState;
  const treeState = readChain ? async (height: number, wait: AbortSignal) => {
    if (++chainReads > 64) throw budgetExceeded;
    return readChain(height, wait);
  } : undefined;
  try {
    for (let pass = 0; pass < 4; pass++) {
      const result = await syncPrivateTransparentPass({ ...input, transport, signal, treeState }, { signal: input.signal, deadline, exceeded: budgetExceeded });
      if (result === "chain-continuation") {
        if (chainReads >= 64) return "scanning";
        continue;
      }
      if (result !== "scope-growth") return result;
    }
    return "scanning";
  } catch (error) {
    if (error === budgetExceeded) return "scanning";
    throw error;
  }
}
