import { AleoError } from "./errors";
import type { AleoProgramPin } from "./local";
import { ALEO_MAINNET } from "./network";
import type { AleoConfirmedTransaction, AleoRpcClient } from "./rpc";
import {
  parseUsdcxTokenPlaintext,
  usdcxRecordKey,
  type AleoUsdcxTokenRecord,
} from "./scanner";
import type { ProvableSdkModule } from "./sdk";
import { USDCX_PROGRAMS } from "./usdcx-programs";

/** Default cap on records combined in one automatic transfer or consolidation run. */
export const DEFAULT_MAX_JOIN_RECORDS = 16;
const MIN_JOIN_BATCH = 2;
/** Default max records per local join tx: `join` (2) and pinned `aj_usdcx_stablecoin_2_10.aleo/join_3..join_5` (all exp <= 18, < 900 MiB). */
export const LOCAL_MAX_JOIN_BATCH = 5;
/** Provable delegated proving supports `aj_usdcx_stablecoin_2_10.aleo/join_3..join_10`. */
export const DELEGATED_MAX_JOIN_BATCH = 10;

/** Conservative mainnet fee estimates (microcredits) for up-front self-paid ALEO checks. */
export const ESTIMATED_JOIN_FEE_MICROCREDITS = 2_500n;
export const ESTIMATED_PRIVATE_TRANSFER_FEE_MICROCREDITS = 5_000n;
export const ESTIMATED_UNSHIELD_TRANSFER_FEE_MICROCREDITS = 6_000n;

const DEFAULT_CONFIRM_POLL_MS = 2_500;
const DEFAULT_CONFIRM_TIMEOUT_MS = 180_000;
const DEFAULT_STATE_PATH_ATTEMPTS = 6;
const DEFAULT_STATE_PATH_BACKOFF_MS = 1_000;
const MAX_STATE_PATH_BACKOFF_MS = 5_000;

export interface PlanUsdcxTransferOptions {
  /** Local proving defaults to `maxBatchSize = 5` (bare `usdcx_stablecoin.aleo/join` for 2 records,
   * pinned `aj_usdcx_stablecoin_2_10.aleo/join_3..join_5` for 3..5 records — all exp <= 18 and < 900 MiB);
   * Provable delegated proving defaults to `maxBatchSize = 10` (`aj_usdcx_stablecoin_2_10.aleo/join_3..join_10`). */
  readonly local?: boolean;
  /** Optional override for the maximum records combined per join tx (`2`..`10`). Defaults to `5`
   * for local proving (when `aj_usdcx_stablecoin_2_10.aleo` is pinned, falling back to `2` for custom
   * `localPrograms` that omit it) and `10` for delegated proving. Values `> 5` with `local: true`
   * require the corresponding `join_N` functions to be pinned in `localPrograms` (`local.programs`). */
  readonly maxBatchSize?: number;
  /** Pinned local programs (`local.programs`). Defaults to {@link USDCX_PROGRAMS}. */
  readonly localPrograms?: Readonly<Record<string, AleoProgramPin>>;
  /** Maximum records combined in one automatic transfer (default `16`). */
  readonly maxJoinRecords?: number;
  /** Keys (`usdcxRecordKey`) of in-flight records excluded from selection. */
  readonly excludeRecordKeys?: readonly string[];
  /** Override USDCx token program ID (defaults to `ALEO_MAINNET.usdcxProgram`). */
  readonly usdcxProgram?: string;
  /** Override autojoin wrapper program ID (defaults to `ALEO_MAINNET.usdcxAutojoinProgram`). */
  readonly autojoinProgram?: string;
}

export interface UsdcxJoinStepPlan {
  /** 1-based execution index across all join steps in this plan. */
  readonly stepIndex: number;
  /** 1-based reduction round. */
  readonly round: number;
  readonly programName: string;
  readonly functionName: string;
  readonly recordCount: number;
  /** Keys of the records consumed by this step when known up front (round 1). */
  readonly inputRecordKeys?: readonly string[];
}

export interface UsdcxTransferPlan {
  /** Exact subset of unspent records selected for this transfer. */
  readonly records: readonly AleoUsdcxTokenRecord[];
  /** Number of join transactions required before the final transfer (`0` when one record covers `amount`). */
  readonly joinCount: number;
  /** Number of reduction rounds before the final transfer (`0` when `joinCount === 0`). */
  readonly rounds: number;
  /** Maximum records combined per join tx (`2` for local, `10` for Provable delegated). */
  readonly maxBatchSize: number;
  /** Ordered join steps that reduce `records` down to 1 covering record. */
  readonly steps: readonly UsdcxJoinStepPlan[];
}

export interface UsdcxTransferStepProgress {
  readonly kind: "consolidate" | "transfer";
  /** 1-based step index across all joins + transfer (or all joins for manual consolidation). */
  readonly index: number;
  /** Total steps (`joinCount + 1` for transfers with consolidation; `joinCount` for manual consolidation). */
  readonly total: number;
  /** Number of records combined in this consolidation step. */
  readonly recordCount?: number;
}

export interface UsdcxJoinStepHooks {
  /** Runs right before a join transaction is submitted. Throw to abort before broadcast. */
  readonly beforeSubmit?: (info: {
    readonly transactionId?: string;
    readonly signed?: string;
    readonly recordKeys: readonly string[];
    readonly combinedAmount: bigint;
    readonly step: UsdcxTransferStepProgress;
  }) => void | Promise<void>;
  /** Runs immediately after a join transaction is accepted for broadcast. */
  readonly onSubmitted?: (info: {
    readonly transactionId: string;
    readonly signed?: string;
    readonly recordKeys: readonly string[];
    readonly combinedAmount: bigint;
    readonly step: UsdcxTransferStepProgress;
  }) => void | Promise<void>;
  /** Runs after a join transaction confirms on-chain and its output Token record is decrypted and verified. */
  readonly onConfirmed?: (info: {
    readonly transactionId: string;
    readonly record: AleoUsdcxTokenRecord;
    readonly recordKeys: readonly string[];
    readonly combinedAmount: bigint;
    readonly step: UsdcxTransferStepProgress;
  }) => void | Promise<void>;
}

export interface ConsolidateUsdcxResult {
  readonly recordsJoined: number;
  readonly combinedAmount: bigint;
  readonly transactionIds: readonly string[];
  readonly explorerUrls: readonly string[];
  readonly record: AleoUsdcxTokenRecord;
}

/** Deduplicates Token records by `usdcxRecordKey`, preserving first-seen order. */
export function dedupeUsdcxRecords(
  records: readonly AleoUsdcxTokenRecord[],
): readonly AleoUsdcxTokenRecord[] {
  const seen = new Set<string>();
  const unique: AleoUsdcxTokenRecord[] = [];
  for (const rec of records) {
    const key = usdcxRecordKey(rec);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(rec);
  }
  return unique;
}

/** Validates and resolves `maxBatchSize`, verifying required `aj_usdcx_stablecoin_2_10.aleo/join_N` pins for local proving. */
export function resolveJoinMaxBatchSize(options: {
  local?: boolean;
  maxBatchSize?: number;
  autojoinProgram?: string;
  localPrograms?: Readonly<Record<string, AleoProgramPin>>;
}): number {
  const autojoinProgram = options.autojoinProgram ?? ALEO_MAINNET.usdcxAutojoinProgram;
  const pins = options.localPrograms ?? USDCX_PROGRAMS;
  const pinnedAutojoinFns = Object.hasOwn(pins, autojoinProgram) ? pins[autojoinProgram]?.functions : undefined;

  let defaultLocalBatch = MIN_JOIN_BATCH;
  if (pinnedAutojoinFns) {
    for (let n = MIN_JOIN_BATCH + 1; n <= LOCAL_MAX_JOIN_BATCH; n++) {
      if (Object.hasOwn(pinnedAutojoinFns, `join_${n}`)) {
        defaultLocalBatch = n;
      } else {
        break;
      }
    }
  }

  const maxBatchSize =
    options.maxBatchSize ?? (options.local ? defaultLocalBatch : DELEGATED_MAX_JOIN_BATCH);
  if (
    !Number.isInteger(maxBatchSize) ||
    maxBatchSize < MIN_JOIN_BATCH ||
    maxBatchSize > DELEGATED_MAX_JOIN_BATCH
  ) {
    throw new AleoError(
      "invalid_configuration",
      undefined,
      `maxBatchSize must be an integer between ${MIN_JOIN_BATCH} and ${DELEGATED_MAX_JOIN_BATCH}`,
    );
  }
  if (options.local && maxBatchSize > MIN_JOIN_BATCH) {
    if (!pinnedAutojoinFns || !Object.hasOwn(pinnedAutojoinFns, `join_${maxBatchSize}`)) {
      throw new AleoError(
        "invalid_configuration",
        undefined,
        `Local proving with maxBatchSize = ${maxBatchSize} requires ${autojoinProgram}/join_${maxBatchSize} to be pinned in local.programs`,
      );
    }
  }
  return maxBatchSize;
}

/** Pure helper building the ordered join schedule reducing `records` down to 1 record. */
export function buildJoinSchedule(
  records: readonly AleoUsdcxTokenRecord[],
  options: {
    local?: boolean;
    maxBatchSize?: number;
    usdcxProgram?: string;
    autojoinProgram?: string;
    localPrograms?: Readonly<Record<string, AleoProgramPin>>;
  } = {},
): {
  readonly joinCount: number;
  readonly rounds: number;
  readonly maxBatchSize: number;
  readonly steps: readonly UsdcxJoinStepPlan[];
} {
  const usdcxProgram = options.usdcxProgram ?? ALEO_MAINNET.usdcxProgram;
  const autojoinProgram = options.autojoinProgram ?? ALEO_MAINNET.usdcxAutojoinProgram;
  const maxBatchSize = resolveJoinMaxBatchSize({
    local: options.local,
    maxBatchSize: options.maxBatchSize,
    autojoinProgram,
    localPrograms: options.localPrograms,
  });

  if (records.length <= 1) {
    return { joinCount: 0, rounds: 0, maxBatchSize, steps: [] };
  }

  const steps: UsdcxJoinStepPlan[] = [];
  let pool: Array<string | null> = records.map((r) => usdcxRecordKey(r));
  let round = 0;
  let stepIndex = 0;

  while (pool.length > 1) {
    round += 1;
    const nextPool: Array<string | null> = [];
    let cursor = 0;
    while (cursor < pool.length) {
      const remaining = pool.length - cursor;
      if (remaining === 1) {
        // Carry one straggler directly to the next round without an unnecessary tx.
        nextPool.push(pool[cursor]!);
        cursor += 1;
        continue;
      }
      const batchSize = Math.min(maxBatchSize, remaining);
      const batchKeys = pool.slice(cursor, cursor + batchSize);
      cursor += batchSize;
      stepIndex += 1;
      const useBareJoin = batchSize === 2;
      const programName = useBareJoin ? usdcxProgram : autojoinProgram;
      const functionName = useBareJoin ? "join" : `join_${batchSize}`;
      if (options.local && !useBareJoin) {
        const pins = options.localPrograms ?? USDCX_PROGRAMS;
        const pinnedFns = Object.hasOwn(pins, autojoinProgram) ? pins[autojoinProgram]?.functions : undefined;
        if (!pinnedFns || !Object.hasOwn(pinnedFns, functionName)) {
          throw new AleoError(
            "invalid_configuration",
            undefined,
            `Local proving requires ${autojoinProgram}/${functionName} to be pinned in local.programs`,
          );
        }
      }
      steps.push({
        stepIndex,
        round,
        programName,
        functionName,
        recordCount: batchSize,
        ...(batchKeys.every((k): k is string => k !== null) ? { inputRecordKeys: batchKeys } : {}),
      });
      nextPool.push(null);
    }
    pool = nextPool;
  }

  return { joinCount: steps.length, rounds: round, maxBatchSize, steps };
}

type SubsetOutcome =
  | { readonly ok: true; readonly records: readonly AleoUsdcxTokenRecord[] }
  | { readonly ok: false; readonly reason: "insufficient" | "too_fragmented" };

function selectMinimalSubset(
  pool: readonly AleoUsdcxTokenRecord[],
  amount: bigint,
  maxJoinRecords: number,
): SubsetOutcome {
  // 1. Single record covers amount: pick the smallest covering record (exact match with selectUsdcxRecord).
  let bestSingle: AleoUsdcxTokenRecord | null = null;
  let total = 0n;
  for (const rec of pool) {
    if (rec.amount <= 0n) continue;
    total += rec.amount;
    if (rec.amount >= amount && (!bestSingle || rec.amount < bestSingle.amount)) {
      bestSingle = rec;
    }
  }
  if (bestSingle) return { ok: true, records: [bestSingle] };
  if (total < amount) return { ok: false, reason: "insufficient" };

  // 2. Multi-record: sort descending and take minimal prefix k whose sum >= amount.
  const sorted = pool
    .filter((r) => r.amount > 0n)
    .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));

  let sum = 0n;
  let k = 0;
  while (k < sorted.length && sum < amount) {
    sum += sorted[k]!.amount;
    k += 1;
  }
  if (sum < amount) return { ok: false, reason: "insufficient" };
  if (k > maxJoinRecords) return { ok: false, reason: "too_fragmented" };

  // 3. Tail tightening: replace sorted[k - 1] with the smallest remaining record that still keeps sum >= amount.
  const prefix = sorted.slice(0, k - 1);
  const prefixSum = prefix.reduce((acc, r) => acc + r.amount, 0n);
  const needed = amount - prefixSum;
  let tail = sorted[k - 1]!;
  for (let i = k; i < sorted.length; i++) {
    const candidate = sorted[i]!;
    if (candidate.amount >= needed && candidate.amount < tail.amount) {
      tail = candidate;
    }
  }
  return { ok: true, records: [...prefix, tail] };
}

/**
 * Pure, synchronous planner (zero network or WASM) that selects the minimal subset of unspent
 * private `Token` records covering `amount` and builds the exact consolidation schedule.
 *
 * - When a single record covers `amount`, picks the smallest covering record (`joinCount: 0`).
 * - Otherwise picks the minimal-count subset (tightening the final record to minimize excess),
 *   capped at `maxJoinRecords` (default `16`).
 * - Local proving always schedules bare `usdcx_stablecoin.aleo/join` (2 records/tx); Provable
 *   delegated proving schedules `aj_usdcx_stablecoin_2_10.aleo/join_3..join_10` (and bare `join`
 *   for 2 records).
 */
export function planUsdcxTransfer(
  records: readonly AleoUsdcxTokenRecord[],
  amount: bigint,
  options: PlanUsdcxTransferOptions = {},
): UsdcxTransferPlan {
  if (amount <= 0n) {
    throw new AleoError("invalid_amount");
  }
  const maxJoinRecords = options.maxJoinRecords ?? DEFAULT_MAX_JOIN_RECORDS;
  if (!Number.isInteger(maxJoinRecords) || maxJoinRecords < 2) {
    throw new AleoError("invalid_configuration", undefined, "maxJoinRecords must be an integer >= 2");
  }
  // Validate batch config up front even if a single record covers amount.
  resolveJoinMaxBatchSize({
    local: options.local,
    maxBatchSize: options.maxBatchSize,
    autojoinProgram: options.autojoinProgram,
    localPrograms: options.localPrograms,
  });

  const uniqueRecords = dedupeUsdcxRecords(records);
  const excluded = new Set(options.excludeRecordKeys ?? []);
  const usable = excluded.size
    ? uniqueRecords.filter((rec) => !excluded.has(usdcxRecordKey(rec)))
    : uniqueRecords;

  const picked = selectMinimalSubset(usable, amount, maxJoinRecords);
  if (!picked.ok) {
    // Distinguish "in-flight record(s) would cover this" from true insufficiency or fragmentation.
    if (usable.length !== uniqueRecords.length) {
      const withExcluded = selectMinimalSubset(uniqueRecords, amount, maxJoinRecords);
      if (withExcluded.ok) {
        throw new AleoError("record_pending");
      }
    }
    if (picked.reason === "too_fragmented") {
      throw new AleoError("record_fragmented", undefined, "too_many_records");
    }
    throw new AleoError("insufficient_funds");
  }

  const schedule = buildJoinSchedule(picked.records, options);
  return {
    records: picked.records,
    ...schedule,
  };
}

/** Conservative mainnet base fee estimate (microcredits) for a single join of `recordCount` (2..10) records. */
export function estimatedJoinStepFee(recordCount: number): bigint {
  switch (recordCount) {
    case 2:
      return ESTIMATED_JOIN_FEE_MICROCREDITS;
    case 3:
      return 4_500n;
    case 4:
      return 6_000n;
    case 5:
      return 8_000n;
    case 6:
      return 10_500n;
    case 7:
      return 13_500n;
    case 8:
      return 16_500n;
    case 9:
      return 20_000n;
    case 10:
      return 25_000n;
    default:
      return BigInt(Math.max(1, recordCount - 1)) * ESTIMATED_JOIN_FEE_MICROCREDITS;
  }
}

/**
 * Conservative total microcredits estimate for self-paid proving (all planned join steps + optional final transfer).
 * Accepts either the planned `steps` array (accounts for `join_2..join_10` fee differences) or a bare 2-record `joinCount`.
 */
export function estimatedSelfConsolidationFee(
  stepsOrJoinCount: readonly Pick<UsdcxJoinStepPlan, "recordCount">[] | number,
  finalMode?: "private" | "unshield",
): bigint {
  const joinsFee =
    typeof stepsOrJoinCount === "number"
      ? BigInt(Math.max(0, stepsOrJoinCount)) * ESTIMATED_JOIN_FEE_MICROCREDITS
      : stepsOrJoinCount.reduce((sum, step) => sum + estimatedJoinStepFee(step.recordCount), 0n);
  if (!finalMode) return joinsFee;
  const transferFee =
    finalMode === "unshield"
      ? ESTIMATED_UNSHIELD_TRANSFER_FEE_MICROCREDITS
      : ESTIMATED_PRIVATE_TRANSFER_FEE_MICROCREDITS;
  return joinsFee + transferFee;
}

/**
 * Extracts and decrypts the combined `Token` record produced by a confirmed join transaction
 * (`usdcx_stablecoin.aleo/join` or `aj_usdcx_stablecoin_2_10.aleo/join_N`), verifying ownership
 * and optional expected owner and amount. Zero Record Scanner lag.
 */
export function decryptJoinedUsdcxRecord(
  sdk: ProvableSdkModule,
  tx: AleoConfirmedTransaction,
  viewKey: string,
  expected?: {
    readonly owner?: string;
    readonly amount?: bigint;
    readonly usdcxProgram?: string;
  },
): AleoUsdcxTokenRecord {
  if (tx.status !== "confirmed") {
    throw new AleoError("invalid_response", undefined, "Join transaction is not confirmed", tx.transactionId);
  }
  if (!sdk.RecordCiphertext || !sdk.ViewKey) {
    throw new AleoError("sdk_unavailable", undefined, "RecordCiphertext/ViewKey export missing");
  }
  const usdcxProgram = expected?.usdcxProgram ?? ALEO_MAINNET.usdcxProgram;

  // For both bare `usdcx_stablecoin.aleo/join` (1 transition) and `aj_usdcx_stablecoin_2_10.aleo/join_N`
  // (N-1 inner `join` transitions + 1 outer transition), the combined output record is the record output
  // of the LAST `usdcx_stablecoin.aleo/join` transition.
  let lastJoinOutput: { readonly id?: string; readonly value: string } | null = null;
  for (let i = tx.transitions.length - 1; i >= 0; i--) {
    const transition = tx.transitions[i]!;
    if (transition.program !== usdcxProgram || transition.function !== "join") continue;
    const recOut = transition.outputs?.find(
      (out) => out.type === "record" && typeof out.value === "string" && out.value.length > 0,
    );
    if (recOut?.value) {
      lastJoinOutput = { id: recOut.id, value: recOut.value };
      break;
    }
  }

  if (!lastJoinOutput) {
    throw new AleoError(
      "invalid_response",
      undefined,
      "Confirmed join transaction did not contain a Token record output",
      tx.transactionId,
    );
  }

  let parsedViewKey: { free?(): void } | undefined;
  let ciphertext: (ReturnType<NonNullable<ProvableSdkModule["RecordCiphertext"]>["fromString"]> & {
    free?(): void;
  }) | undefined;
  let plaintext: string;
  try {
    parsedViewKey = sdk.ViewKey.from_string(viewKey) as { free?(): void };
    ciphertext = sdk.RecordCiphertext.fromString(lastJoinOutput.value);
    if (!ciphertext.isOwner(parsedViewKey)) {
      throw new AleoError(
        "invalid_response",
        undefined,
        "Joined output record is not owned by this view key",
        tx.transactionId,
      );
    }
    const decrypted = ciphertext.decrypt(parsedViewKey) as { toString(): string; free?(): void };
    try {
      plaintext = decrypted.toString();
    } finally {
      decrypted.free?.();
    }
  } catch (error) {
    if (error instanceof AleoError) throw error;
    // Never forward raw SDK error or cause: ViewKey.from_string/decrypt errors may quote the secret view key.
    throw new AleoError(
      "invalid_response",
      undefined,
      "Could not decrypt joined Token record",
      tx.transactionId,
    );
  } finally {
    ciphertext?.free?.();
    parsedViewKey?.free?.();
  }

  const parsed = parseUsdcxTokenPlaintext(plaintext);
  if (!parsed) {
    throw new AleoError(
      "invalid_response",
      undefined,
      "Decrypted join output is not a valid USDCx Token record",
      tx.transactionId,
    );
  }
  if (expected?.owner !== undefined && parsed.owner !== expected.owner) {
    throw new AleoError(
      "invalid_response",
      undefined,
      "Joined Token record owner did not match account",
      tx.transactionId,
    );
  }
  if (expected?.amount !== undefined && parsed.amount !== expected.amount) {
    throw new AleoError(
      "invalid_response",
      undefined,
      "Joined Token record amount did not match sum of inputs",
      tx.transactionId,
    );
  }

  return {
    programName: usdcxProgram,
    recordName: "Token",
    recordPlaintext: plaintext,
    recordCiphertext: lastJoinOutput.value,
    ...(lastJoinOutput.id ? { commitment: lastJoinOutput.id } : {}),
    spent: false,
    ...(tx.blockHeight !== undefined ? { blockHeight: tx.blockHeight } : {}),
    transactionId: tx.transactionId,
    amount: parsed.amount,
    owner: parsed.owner,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AleoError("cancelled"));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AleoError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Waits for a submitted join transaction to confirm on-chain, decrypts its combined `Token`
 * output directly (verifying owner and combined amount), and — when `requireStatePath` is true —
 * waits with bounded backoff until the RPC indexes the new record's state path for local proving.
 */
export async function waitForUsdcxJoinOutput(options: {
  readonly sdk: ProvableSdkModule;
  readonly rpc: AleoRpcClient;
  readonly transactionId: string;
  readonly viewKey: string;
  readonly expectedOwner: string;
  readonly expectedAmount: bigint;
  /** True for local proving so the next proof's `getStatePaths` call does not race RPC indexing. */
  readonly requireStatePath?: boolean;
  readonly signal?: AbortSignal;
  readonly maySubmit?: () => boolean;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly statePathAttempts?: number;
  readonly statePathBackoffMs?: number;
}): Promise<AleoUsdcxTokenRecord> {
  const {
    sdk,
    rpc,
    transactionId,
    viewKey,
    expectedOwner,
    expectedAmount,
    requireStatePath = false,
    signal,
    maySubmit,
  } = options;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_CONFIRM_POLL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS;
  const statePathAttempts = options.statePathAttempts ?? DEFAULT_STATE_PATH_ATTEMPTS;
  const statePathBackoffMs = options.statePathBackoffMs ?? DEFAULT_STATE_PATH_BACKOFF_MS;

  const checkCancelled = () => {
    if (signal?.aborted || maySubmit?.() === false) throw new AleoError("cancelled");
  };

  const deadline = Date.now() + timeoutMs;
  let confirmed: AleoConfirmedTransaction | null = null;
  while (true) {
    checkCancelled();
    try {
      confirmed = await rpc.getConfirmedTransaction(transactionId, signal);
    } catch (error) {
      checkCancelled();
      if (Date.now() >= deadline) {
        throw new AleoError("submission_unknown", error, "join_confirmation_timeout", transactionId);
      }
      await sleep(pollIntervalMs, signal);
      continue;
    }
    checkCancelled();
    if (confirmed) break;
    if (Date.now() >= deadline) {
      throw new AleoError("submission_unknown", undefined, "join_confirmation_timeout", transactionId);
    }
    await sleep(pollIntervalMs, signal);
  }

  if (confirmed.status === "rejected") {
    throw new AleoError("broadcast_failed", undefined, "join_rejected", transactionId);
  }

  const record = decryptJoinedUsdcxRecord(sdk, confirmed, viewKey, {
    owner: expectedOwner,
    amount: expectedAmount,
    usdcxProgram: rpc.network.usdcxProgram,
  });

  if (requireStatePath) {
    if (!record.commitment) {
      throw new AleoError(
        "invalid_response",
        undefined,
        "Confirmed join output is missing record commitment",
        transactionId,
      );
    }
    let lastError: unknown;
    let indexed = false;
    for (let attempt = 0; attempt < statePathAttempts; attempt++) {
      checkCancelled();
      if (attempt > 0) {
        const delay = Math.min(statePathBackoffMs * 2 ** (attempt - 1), MAX_STATE_PATH_BACKOFF_MS);
        await sleep(delay, signal);
        checkCancelled();
      }
      try {
        const paths = await rpc.getStatePaths([record.commitment], signal);
        if (paths.length === 1 && paths[0]) {
          indexed = true;
          break;
        }
        lastError = new Error("Empty state path response");
      } catch (error) {
        checkCancelled();
        lastError = error;
      }
    }
    if (!indexed) {
      throw new AleoError("rpc_unavailable", lastError, "state_path_unavailable", transactionId);
    }
  }

  return record;
}
