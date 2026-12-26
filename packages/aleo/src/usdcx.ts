import { assertValidAleoAddress, type AleoDerivedAccount } from "./account";
import {
  buildJoinSchedule,
  dedupeUsdcxRecords,
  DEFAULT_MAX_JOIN_RECORDS,
  estimatedSelfConsolidationFee,
  planUsdcxTransfer,
  resolveJoinMaxBatchSize,
  waitForUsdcxJoinOutput,
  type ConsolidateUsdcxResult,
  type UsdcxJoinStepHooks,
  type UsdcxJoinStepPlan,
  type UsdcxJoinStrategy,
  type UsdcxTransferStepProgress,
} from "./consolidate";
import {
  assertWithdrawalBurn,
  BRIDGE,
  encodeUsdcxWithdrawalRecipient,
  getUsdcxWithdrawalLimits,
  SHIELDED_USDCX_PROGRAM,
  withdrawalDomain,
  type UsdcxWithdrawalDestination,
} from "./bridge";
import { USDCX_PROGRAMS } from "./usdcx-programs";
import { AleoError } from "./errors";
import { assertLocalNetwork, executeLocalProgram, pinnedPrograms, prepareLocalProgram, type AleoLocalProving } from "./local";
import type { AleoProverProgress } from "./prover-protocol";
import { aleoExplorerTxUrl, networkEndpoint } from "./network";
import type { AleoRpcClient } from "./rpc";
import {
  AleoRecordScanner,
  selectUsdcxRecord,
  parseUsdcxTokenPlaintext,
  usdcxRecordKey,
  type AleoUsdcxTokenRecord,
} from "./scanner";
import type { ProvableSdkModule } from "./sdk";

export type UsdcxTransferMode =
  | "private"
  | "public"
  | "shield"
  | "unshield";

export interface UsdcxTransferProgress {
  readonly stage:
    | "scanning"
    | "building_proof"
    /** Fetching proving keys, before the first proof on this device. */
    | "downloading"
    | "proving"
    | "broadcasting"
    | "submitted"
    /** Waiting for an intermediate consolidation transaction to confirm on-chain. */
    | "confirming";
  readonly transactionId?: string;
  /** While downloading. */
  readonly loadedBytes?: number;
  readonly totalBytes?: number;
  /** Present during multi-step consolidation or transfers that run automatic consolidation. */
  readonly step?: UsdcxTransferStepProgress;
}

export interface UsdcxTransferResult {
  readonly transactionId: string;
  readonly mode: UsdcxTransferMode;
  readonly recipient: string;
  readonly amount: bigint;
  readonly explorerUrl: string;
  /** Transaction IDs of automatic consolidation joins executed before this transfer (omitted when 0 joins ran). */
  readonly joinTransactionIds?: readonly string[];
}

export interface UsdcxBalance {
  /** Public balance in `usdcx_stablecoin.aleo/balances` (micro-USDCx). */
  readonly publicUsdcx: bigint;
  /** Sum of unspent private `Token` records (micro-USDCx). */
  readonly privateUsdcx: bigint;
  /** Combined public + private USDCx (micro-USDCx). */
  readonly totalUsdcx: bigint;
  /** Individual unspent private `Token` records (largest first). */
  readonly records: readonly AleoUsdcxTokenRecord[];
  /** Whether private records could be scanned (false if scanner was skipped or unavailable). */
  readonly privateScanned: boolean;
  /** Registered scanner UUID when private scanning ran (for revocation on disable/logout). */
  readonly scannerUuid?: string | null;
}

/**
 * Generates an ARC-22 Sealance freeze-list non-inclusion witness `[MerkleProof; 2]`
 * and verifies that both sibling paths reconstruct the authoritative on-chain root.
 */
export function generateFreezelistProof(
  sdk: ProvableSdkModule,
  params: {
    address: string;
    tree: readonly string[];
    root: string;
  },
): string {
  if (!sdk.SealanceMerkleTree) {
    throw new AleoError("sdk_unavailable", undefined, "SealanceMerkleTree export missing");
  }
  const merkle = new sdk.SealanceMerkleTree();
  if (!/^\d+field$/.test(params.root) || !params.tree.every((n) => /^\d+$/.test(n))) {
    throw new AleoError("invalid_response", undefined, "Invalid freezelist root or tree");
  }
  const nodes = params.tree.length
    ? params.tree.map(BigInt)
    : merkle.buildTree(merkle.generateLeaves([], 16));
  const leaves = (nodes.length + 1) / 2;
  if (!Number.isInteger(leaves) || leaves < 2 || leaves > 32768 || (leaves & (leaves - 1)) !== 0) {
    throw new AleoError("invalid_response", undefined, "Malformed freezelist binary tree");
  }
  const root = BigInt(params.root.slice(0, -5));
  if (nodes.at(-1) !== root) {
    throw new AleoError(
      "invalid_response",
      undefined,
      "Published freezelist tree does not match on-chain root",
    );
  }

  const subject = merkle.convertAddressToField(params.address);
  for (let i = 0; i < leaves; i++) {
    if (nodes[i] === subject) {
      throw new AleoError("frozen_address");
    }
    if (i > 0 && nodes[i]! < nodes[i - 1]!) {
      throw new AleoError("invalid_response", undefined, "Freezelist leaves must be sorted");
    }
  }

  const proofs = merkle
    .getLeafIndices(nodes, params.address)
    .map((index) => merkle.getSiblingPath(nodes, index, 16));

  for (const proof of proofs) {
    let value = proof.siblings[0]!;
    for (let level = 1; level < 16; level++) {
      const sibling = proof.siblings[level]!;
      if (level > 1 && sibling === 0n) break;
      const right = (proof.leaf_index >> (level - 1)) & 1;
      const hash = merkle.hashTwoElements(
        level === 1 ? "1field" : "0field",
        `${right ? sibling : value}field`,
        `${right ? value : sibling}field`,
      );
      try {
        value = BigInt(hash.toString().slice(0, -5));
      } finally {
        hash.free();
      }
    }
    if (value !== root) {
      throw new AleoError(
        "invalid_response",
        undefined,
        "Freezelist witness failed root verification",
      );
    }
  }

  return merkle.formatMerkleProof(proofs);
}

async function resolveFreezelistProof(
  sdk: ProvableSdkModule,
  rpc: AleoRpcClient,
  senderAddress: string,
  signal?: AbortSignal,
): Promise<string> {
  const [root, tree] = await Promise.all([
    rpc.getFreezelistRoot(signal),
    rpc.getComplianceFreezeListTree(signal),
  ]);
  return generateFreezelistProof(sdk, {
    address: senderAddress,
    tree,
    root,
  });
}

const DEFINITE_PROVER_REJECTION_STATUSES = new Set([400, 401, 403, 404, 422]);

/** What is known about a transaction before it is submitted. */
export interface UsdcxSubmission {
  /** Known only for transactions proven on this device. */
  readonly transactionId?: string;
}

/** Runs right before a transaction is submitted. Throw to stop it. */
export type UsdcxBeforeSubmit = (submission: UsdcxSubmission) => void | Promise<void>;

/**
 * Response header a proxy in front of the delegated prover sets when it answered a
 * request itself (rate limit, size limit, disallowed path) without forwarding it.
 * Only such a response proves that a prove request never reached the prover.
 */
export const ALEO_PROXY_NOT_FORWARDED_HEADER = "x-aleo-proxy-not-forwarded";

type ProverTransport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/**
 * Wraps `fetch` to record what actually happened to each prove POST.
 *
 * `submitProvingRequestSafe` retries 500/503 internally and reports only the last
 * attempt, so its result alone cannot tell "the prover rejected this" from "an earlier
 * attempt was broadcast and a retry was then rejected as a duplicate". Counting the
 * POSTs that could have reached the prover removes that ambiguity.
 *
 * It also fetches a key before each POST, so `stopped` is asked before every request: whoever
 * may no longer submit, for example after a lock, starts no further one.
 */
function createProverLedger(
  fetchFn: ProverTransport,
  sdkHeaders: Record<string, string>,
  stopped: () => boolean,
) {
  /** One entry per prove POST: a status, null (sent, no response seen) or -1 (not forwarded). */
  const posts: Array<number | null> = [];
  let used = false;
  const transport: ProverTransport = async (input, rawInit) => {
    used = true;
    if (stopped()) throw new AleoError("cancelled");
    // The SDK stops sending its own identification headers once a transport is supplied.
    // Put them back so the request is the one the SDK sends by default.
    const headers = new Headers(rawInit?.headers);
    for (const [name, value] of Object.entries(sdkHeaders)) {
      if (!headers.has(name)) headers.set(name, value);
    }
    const init = { ...rawInit, headers };
    if ((init.method ?? "GET").toUpperCase() !== "POST") return fetchFn(input, init);
    const index = posts.push(null) - 1;
    const response = await fetchFn(input, init);
    posts[index] = response.headers.get(ALEO_PROXY_NOT_FORWARDED_HEADER) ? -1 : response.status;
    return response;
  };
  return {
    transport,
    /** False when the SDK never called the transport, so nothing here can be trusted. */
    used: () => used,
    /** Statuses of POSTs that may have reached the prover (null = sent, no response). */
    reached: () => posts.filter((status) => status !== -1),
  };
}

function sdkDefaultHeaders(client: unknown): Record<string, string> {
  const headers = (client as { headers?: unknown } | null)?.headers;
  const out: Record<string, string> = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

interface ProgramCall {
  sdk: ProvableSdkModule;
  rpc: AleoRpcClient;
  account: AleoDerivedAccount;
  programName: string;
  functionName: string;
  inputs: string[];
  spendsRecords: boolean;
  useFeeMaster?: boolean;
  /** Proves on this device instead of with Provable. */
  local?: AleoLocalProving;
  signal?: AbortSignal;
  onProved?: (transaction: string) => void;
  beforeSubmit?: UsdcxBeforeSubmit;
  maySubmit?: () => boolean;
  /** Transport for delegated-prover requests (defaults to the global `fetch`). */
  fetch?: ProverTransport;
  onProgress?: (progress: UsdcxTransferProgress) => void;
}

function executeProgram(options: ProgramCall): Promise<string> {
  return options.local
    ? executeLocalProgram({ ...options, local: options.local })
    : executeDelegatedProgram(options);
}

async function executeDelegatedProgram(options: ProgramCall): Promise<string> {
  const { sdk, account, programName, functionName, inputs, signal, beforeSubmit, onProgress } = options;
  const network = options.rpc.network;
  const useFeeMaster = options.useFeeMaster ?? true;
  // ProgramManager appends `/{network}` to its host URL itself — pass bare rpcUrl.
  // AleoNetworkClient.submitProvingRequestSafe posts directly to `proverUrl`, which
  // requires the `/{network}` segment.
  const bareRpcUrl = network.rpcUrl.replace(/\/+$/, "").replace(/\/(mainnet|testnet)$/, "");
  const proverUrl = networkEndpoint(network.proverUrl, network.name);

  const checkCancelled = () => {
    if (signal?.aborted || options.maySubmit?.() === false) {
      throw new AleoError("cancelled");
    }
  };
  checkCancelled();

  const keyProvider = sdk.AleoKeyProvider ? new sdk.AleoKeyProvider() : undefined;
  keyProvider?.useCache(true);

  const programManager = new sdk.ProgramManager(bareRpcUrl, keyProvider, undefined);
  const sdkAccount = new sdk.Account({ privateKey: account.privateKey });

  let provingRequest: unknown;
  try {
    programManager.setAccount(sdkAccount);

    onProgress?.({ stage: "proving" });
    try {
      provingRequest = await programManager.provingRequest({
        programName,
        functionName,
        priorityFee: 0,
        privateFee: false,
        inputs,
        useFeeMaster,
        broadcast: true,
      });
    } catch (error) {
      throw new AleoError(
        "proving_failed",
        error,
        error instanceof Error ? error.message : undefined,
      );
    }
  } finally {
    sdkAccount.free?.();
  }

  checkCancelled();
  await beforeSubmit?.({});
  checkCancelled();

  onProgress?.({ stage: "broadcasting" });
  const fetchFn: ProverTransport =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let halted = false;
  /** Once stopped, it stays stopped. `maySubmit` is asked first, since it may abort `signal`. */
  const stopped = () => (halted ||= options.maySubmit?.() === false || signal?.aborted === true);
  const ledger = createProverLedger(
    fetchFn,
    {
      ...sdkDefaultHeaders(new sdk.AleoNetworkClient(proverUrl)),
      "X-ALEO-METHOD": "submitProvingRequest",
    },
    stopped,
  );
  const dpsClient = new sdk.AleoNetworkClient(proverUrl, { transport: ledger.transport });
  /**
   * Classifies a failed submission from what was actually sent:
   * - no prove POST could have reached the prover -> `cancelled` if it was stopped, or else
   *   `not_submitted` (safe to retry);
   * - exactly one did and the prover answered it with a definite rejection -> `proving_failed`;
   * - anything else -> `submission_unknown`, because a transaction may be on its way.
   */
  const failure = (legacyStatus: number | undefined, cause: unknown, detail?: string) => {
    if (!ledger.used()) {
      // The SDK ignored the transport, so fall back to its reported status alone.
      const definite =
        typeof legacyStatus === "number" && DEFINITE_PROVER_REJECTION_STATUSES.has(legacyStatus);
      return new AleoError(definite ? "proving_failed" : "submission_unknown", cause, detail);
    }
    const reached = ledger.reached();
    if (reached.length === 0) {
      return stopped()
        ? new AleoError("cancelled")
        : new AleoError("not_submitted", cause, detail);
    }
    const only = reached.length === 1 ? reached[0] : null;
    if (typeof only === "number" && DEFINITE_PROVER_REJECTION_STATUSES.has(only)) {
      return new AleoError("proving_failed", cause, detail);
    }
    return new AleoError("submission_unknown", cause, detail);
  };

  let result: Awaited<ReturnType<typeof dpsClient.submitProvingRequestSafe>>;
  try {
    result = await dpsClient.submitProvingRequestSafe({
      provingRequest,
      url: proverUrl,
      broadcast: true,
    });
  } catch (error) {
    // A network drop after a POST may still have broadcast the proved transaction.
    throw failure(undefined, error, error instanceof Error ? error.message : undefined);
  }

  if (!result.ok) {
    const status =
      result.status ??
      (typeof result.error === "object" && result.error !== null && "status" in result.error
        ? result.error.status
        : undefined);
    const errMsg =
      typeof result.error === "string"
        ? result.error
        : result.error?.message ?? "delegated prover rejected request";
    throw failure(typeof status === "number" ? status : undefined, result.error, errMsg);
  }

  const txObj = result.data.transaction;
  const txId =
    result.data.transaction_id ??
    (typeof txObj === "object" && txObj !== null && "id" in txObj && typeof txObj.id === "string"
      ? txObj.id
      : undefined);

  if (!txId) {
    throw new AleoError(
      "submission_unknown",
      undefined,
      "Delegated prover returned no transaction ID",
    );
  }

  const broadcastStatus = result.data.broadcast_result?.status;
  if (broadcastStatus && broadcastStatus !== "Accepted") {
    // Preserve txId so callers never lose track of a proved transaction; treat any
    // non-Accepted broadcast result as `submission_unknown` unless explicitly proven otherwise.
    throw new AleoError(
      "submission_unknown",
      result.data.broadcast_result,
      result.data.broadcast_result?.message ?? broadcastStatus,
      txId,
    );
  }

  onProgress?.({ stage: "submitted", transactionId: txId });
  return txId;
}

const USDCX_FUNCTIONS = {
  public: "transfer_public",
  shield: "transfer_public_to_private",
  private: "transfer_private",
  unshield: "transfer_private_to_public",
  join: "join",
} as const satisfies Record<UsdcxTransferMode | "join", string>;

const spendsRecords = (mode: UsdcxTransferMode | "join") =>
  mode === "private" || mode === "unshield" || mode === "join";

/**
 * Loads the prover and builds the keys for a USDCx transfer or join on this device, for example while the user fills in a
 * form. A later one with the same `local.prover` then only has to prove. It needs no account.
 *
 * The keys are kept for five minutes, or until `signal` is aborted.
 */
export async function prepareUsdcxTransfer(options: {
  rpc: AleoRpcClient;
  mode: UsdcxTransferMode | "join";
  local: Pick<AleoLocalProving, "prover" | "programs">;
  signal?: AbortSignal;
  onProgress?: (progress: AleoProverProgress) => void;
}): Promise<void> {
  const { mode, ...rest } = options;
  await prepareLocalProgram({
    ...rest,
    programName: options.rpc.network.usdcxProgram,
    functionName: USDCX_FUNCTIONS[mode],
    spendsRecords: spendsRecords(mode),
  });
}

async function runConsolidationChain(options: {
  sdk: ProvableSdkModule;
  rpc: AleoRpcClient;
  account: AleoDerivedAccount;
  records: readonly AleoUsdcxTokenRecord[];
  steps: readonly UsdcxJoinStepPlan[];
  finalFunction?: string;
  totalSteps: number;
  useFeeMaster?: boolean;
  local?: AleoLocalProving;
  signal?: AbortSignal;
  maySubmit?: () => boolean;
  proverFetch?: ProverTransport;
  onJoinStep?: UsdcxJoinStepHooks;
  onProgress?: (progress: UsdcxTransferProgress) => void;
  confirmPollIntervalMs?: number;
  confirmTimeoutMs?: number;
  statePathAttempts?: number;
  statePathBackoffMs?: number;
}): Promise<{ readonly record: AleoUsdcxTokenRecord; readonly transactionIds: readonly string[] }> {
  const {
    sdk,
    rpc,
    account,
    steps,
    totalSteps,
    useFeeMaster,
    local,
    signal,
    maySubmit,
    proverFetch,
    onJoinStep,
    onProgress,
  } = options;
  const checkCancelled = () => {
    if (signal?.aborted || maySubmit?.() === false) throw new AleoError("cancelled");
  };
  const emitProgress = onProgress
    ? (progress: UsdcxTransferProgress) => {
        try {
          onProgress(progress);
        } catch {
          // Never let a UI progress callback failure mask an already-broadcast join.
        }
      }
    : undefined;

  let pool: AleoUsdcxTokenRecord[] = [...options.records];
  const transactionIds: string[] = [];
  let nextPool: AleoUsdcxTokenRecord[] = [];
  let cursor = 0;
  let round = 1;
  // Do not let an idle timeout evict setup and proving keys between dependent transactions.
  const release = local?.prover.keep();
  try {
    for (const planned of steps) {
      checkCancelled();
      if (planned.round !== round) {
        pool = nextPool.concat(pool.slice(cursor));
        nextPool = [];
        cursor = 0;
        round = planned.round;
      }
      const { stepIndex, recordCount: batchSize, programName, functionName } = planned;
      const batch = pool.slice(cursor, cursor + batchSize);
      cursor += batchSize;
      if (batch.length !== batchSize) throw new AleoError("invalid_configuration", undefined, "Invalid join plan");

      const step: UsdcxTransferStepProgress = {
        kind: "consolidate",
        index: stepIndex,
        total: totalSteps,
        recordCount: batchSize,
      };
      const recordKeys = batch.map((r) => usdcxRecordKey(r));
      const combinedAmount = batch.reduce((sum, r) => sum + r.amount, 0n);

      let signed: string | undefined;
      const txId = await executeProgram({
        sdk,
        rpc,
        account,
        programName,
        functionName,
        inputs: batch.map((r) => r.recordPlaintext),
        spendsRecords: true,
        useFeeMaster: useFeeMaster ?? true,
        local,
        signal,
        onProved: (tx) => {
          signed = tx;
        },
        beforeSubmit: onJoinStep?.beforeSubmit
          ? async (sub) => {
              await onJoinStep.beforeSubmit!({
                transactionId: sub.transactionId,
                ...(signed !== undefined ? { signed } : {}),
                recordKeys,
                combinedAmount,
                step,
              });
            }
          : undefined,
        maySubmit,
        fetch: proverFetch,
        onProgress: emitProgress ? (p) => emitProgress({ ...p, step }) : undefined,
      });

      transactionIds.push(txId);
      await onJoinStep?.onSubmitted?.({
        transactionId: txId,
        ...(signed !== undefined ? { signed } : {}),
        recordKeys,
        combinedAmount,
        step,
      });

      checkCancelled();
      emitProgress?.({ stage: "confirming", transactionId: txId, step });
      // Autojoin imports the pinned token program, so the session already has the transfer's code and VK.
      // Only synthesize public circuit keys; do not sign, look up state, or start spending pending outputs.
      const token = rpc.network.usdcxProgram;
      if (local && stepIndex === steps.length && options.finalFunction &&
          (!local.programs || Object.hasOwn(local.programs[token]?.functions ?? {}, options.finalFunction))) {
        const circuit = { program: token, function: options.finalFunction };
        // Best effort. A cold or replaced session will prepare on demand during normal execution.
        void Promise.resolve().then(() => {
          checkCancelled();
          return local.prover.prepare(circuit, { signal });
        }).catch(() => undefined);
      }
      const outputRecord = await waitForUsdcxJoinOutput({
        sdk,
        rpc,
        transactionId: txId,
        viewKey: account.viewKey,
        expectedOwner: account.address,
        expectedAmount: combinedAmount,
        requireStatePath: Boolean(local),
        signal,
        maySubmit,
        pollIntervalMs: options.confirmPollIntervalMs,
        timeoutMs: options.confirmTimeoutMs,
        statePathAttempts: options.statePathAttempts,
        statePathBackoffMs: options.statePathBackoffMs,
      });

      await onJoinStep?.onConfirmed?.({
        transactionId: txId,
        record: outputRecord,
        recordKeys,
        combinedAmount,
        step,
      });
      nextPool.push(outputRecord);
    }
    if (nextPool.length !== 1 || cursor !== pool.length) {
      throw new AleoError("invalid_configuration", undefined, "Incomplete join plan");
    }
    return { record: nextPool[0]!, transactionIds };
  } finally {
    try {
      release?.();
    } catch {
      // Cleanup must not mask a submitted transaction or its error.
    }
  }
}

interface TransferOptions {
  sdk: ProvableSdkModule;
  rpc: AleoRpcClient;
  account: AleoDerivedAccount;
  mode: UsdcxTransferMode;
  recipient: string;
  amount: bigint;
  /** Whether Provable pays the fee of a transaction it proves. */
  useFeeMaster?: boolean;
  /** Proves on this device instead, and says who pays the fee. */
  local?: AleoLocalProving;
  /** Opt-in: automatically consolidate multiple private records when no single record covers `amount` (default `false`). */
  autoConsolidate?: boolean;
  /** Maximum records combined automatically for one transfer (default `16`). */
  maxJoinRecords?: number;
  /** Optional batch ceiling. Defaults to 5 on web, 9 native, 10 delegated. */
  maxBatchSize?: number;
  /** Defaults to balanced. Only used if consolidation is requested. */
  joinStrategy?: UsdcxJoinStrategy;
  /** Optional pre-scanned unspent private Token records (avoids an extra scan round-trip). */
  records?: readonly AleoUsdcxTokenRecord[];
  /** Finds the records if they are not given. Defaults to a new scanner. */
  scanner?: AleoRecordScanner;
  /**
   * Keys (`usdcxRecordKey`) of records an earlier, still unconfirmed transfer already
   * spent. They are never selected, even while the scanner still lists them as unspent.
   */
  excludeRecordKeys?: readonly string[];
  /** Reports the key of the private record this transfer spends, before proving starts. */
  onRecordSelected?: (recordKey: string) => void;
  /** Per-step lifecycle hooks for automatic consolidation joins (e.g. durable journal tracking). */
  onJoinStep?: UsdcxJoinStepHooks;
  signal?: AbortSignal;
  beforeSubmit?: UsdcxBeforeSubmit;
  /**
   * Asked right before each attempt to submit the transfer, and throughout one proven on this device. Returning `false`
   * cancels it if nothing was submitted, and stops further attempts otherwise.
   */
  maySubmit?: () => boolean;
  onScannerRegistered?: (uuid: string) => void;
  /** Transport for delegated-prover requests (defaults to the global `fetch`). */
  proverFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onProgress?: (progress: UsdcxTransferProgress) => void;
  /** Confirmation polling interval between consolidation rounds (default `2500` ms). */
  confirmPollIntervalMs?: number;
  /** Confirmation timeout per consolidation tx (default `180000` ms). */
  confirmTimeoutMs?: number;
  /** Max RPC `getStatePaths` retries after a local join confirms (default `6`). */
  statePathAttempts?: number;
  /** Initial backoff for `getStatePaths` retries in ms (default `1000`). */
  statePathBackoffMs?: number;
}

// Mainnet private_burn base fee at the pinned editions. A preflight estimate, not authority to pay.
const WITHDRAWAL_FEE = 19_818n;

async function privateSpend(options: Omit<TransferOptions, "mode">, mode: "private" | "unshield" | "withdraw") {
  const { sdk, rpc, account, amount, signal, onScannerRegistered, onProgress } = options;
  const network = rpc.network;
  const checkCancelled = () => {
    if (signal?.aborted || options.maySubmit?.() === false) throw new AleoError("cancelled");
  };
  let joinTransactionIds: readonly string[] | undefined;
  let transferStep: UsdcxTransferStepProgress | undefined;
  let records = options.records;
  if (!records) {
    onProgress?.({ stage: "scanning" });
    const scanner =
      options.scanner ??
      new AleoRecordScanner({
        sdk,
        network,
        viewKey: account.viewKey,
        onRegistered: onScannerRegistered,
      });
    records = await scanner.findUnspentUsdcxRecords(network.usdcxProgram, {
      waitForSync: true,
      signal,
    });
  }

  if (mode === "withdraw") {
    // Snapshot inputs before the first join; never turn stale or foreign scanner data into a partial withdrawal.
    records = records.filter((r) => !r.spent).map((r) => {
      const record = { ...r };
      const parsed = parseUsdcxTokenPlaintext(record.recordPlaintext);
      if (record.programName !== network.usdcxProgram || (record.recordName && record.recordName !== "Token") ||
          parsed?.owner !== account.address || parsed.amount !== record.amount ||
          (record.owner && record.owner !== account.address)) throw new AleoError("invalid_response");
      return record;
    });
  }
  let chosen: AleoUsdcxTokenRecord;
  if (options.autoConsolidate !== true) {
    const uniqueRecords = dedupeUsdcxRecords(records);
    const excluded = new Set(options.excludeRecordKeys ?? []);
    const usable = excluded.size
      ? uniqueRecords.filter((record) => !excluded.has(usdcxRecordKey(record)))
      : uniqueRecords;
    try {
      chosen = selectUsdcxRecord(usable, amount);
    } catch (error) {
      // Distinguish "you cannot afford this" from "the record that would cover it is
      // still in flight", so the UI can ask the user to wait instead of to consolidate.
      if (usable.length !== uniqueRecords.length) {
        try {
          selectUsdcxRecord(uniqueRecords, amount);
        } catch {
          throw error;
        }
        throw new AleoError("record_pending", error);
      }
      throw error;
    }
  } else {
    const plan = planUsdcxTransfer(records, amount, {
      local: options.local?.prover.native ? "native" : Boolean(options.local),
      maxBatchSize: options.maxBatchSize,
      joinStrategy: options.joinStrategy,
      localPrograms: options.local?.programs,
      maxJoinRecords: options.maxJoinRecords,
      excludeRecordKeys: options.excludeRecordKeys,
      usdcxProgram: network.usdcxProgram,
      autojoinProgram: network.usdcxAutojoinProgram,
    });
    if (plan.joinCount === 0) {
      chosen = plan.records[0]!;
    } else {
      // Check total self-paid ALEO balance up front before burning any fee on joins.
      const selfPaid = options.local
        ? options.local.feePayer.kind === "self"
        : options.useFeeMaster === false;
      if (selfPaid) {
        const publicCredits = await rpc.getPublicCreditsBalance(account.address, signal);
        checkCancelled();
        const required = mode === "withdraw"
          ? estimatedSelfConsolidationFee(plan.steps) + WITHDRAWAL_FEE
          : estimatedSelfConsolidationFee(plan.steps, mode);
        if (publicCredits < required) {
          throw new AleoError("insufficient_fee_balance");
        }
      }
      const totalSteps = plan.joinCount + 1;
      const consolidated = await runConsolidationChain({
        sdk,
        rpc,
        account,
        records: plan.records,
        steps: plan.steps,
        finalFunction: mode === "withdraw" ? undefined : USDCX_FUNCTIONS[mode],
        totalSteps,
        useFeeMaster: options.useFeeMaster,
        local: options.local,
        signal,
        maySubmit: options.maySubmit,
        proverFetch: options.proverFetch,
        onJoinStep: options.onJoinStep,
        onProgress,
        confirmPollIntervalMs: options.confirmPollIntervalMs,
        confirmTimeoutMs: options.confirmTimeoutMs,
        statePathAttempts: options.statePathAttempts,
        statePathBackoffMs: options.statePathBackoffMs,
      });
      checkCancelled();
      chosen = consolidated.record;
      joinTransactionIds = consolidated.transactionIds;
      transferStep = { kind: "transfer", index: totalSteps, total: totalSteps };
    }
  }

  checkCancelled();
  options.onRecordSelected?.(usdcxRecordKey(chosen));

  onProgress?.(
    transferStep
      ? { stage: "building_proof", step: transferStep }
      : { stage: "building_proof" },
  );
  const complianceProof = await resolveFreezelistProof(sdk, rpc, account.address, signal);
  checkCancelled();

  return { chosen, complianceProof, joinTransactionIds, transferStep };
}

export interface UsdcxWithdrawalOptions extends Omit<TransferOptions, "mode" | "local" | "useFeeMaster" | "proverFetch"> {
  /** The recipient and amount are public in the nested V2 burn. */
  destination: UsdcxWithdrawalDestination;
  /** No delegated fallback for withdrawals. */
  local: AleoLocalProving;
}

export interface UsdcxWithdrawalResult extends Omit<UsdcxTransferResult, "mode"> {
  readonly destination: UsdcxWithdrawalDestination;
  /** The Aleo burn was submitted. This is neither finalization nor receipt of USDC. */
  readonly status: "burn_submitted";
}

/** Submit a private USDCx burn for Circle xReserve. See the bridge guide before using real funds. */
export async function withdrawUsdcx(options: UsdcxWithdrawalOptions): Promise<UsdcxWithdrawalResult> {
  // Keep the approved destination, amount and local route stable across async callbacks.
  options = { ...options };
  const { sdk, rpc, account, amount, signal, local, recipient, destination, onProgress } = options;
  const domain = withdrawalDomain(destination);
  const encoded = encodeUsdcxWithdrawalRecipient(recipient);
  if (typeof amount !== "bigint" || amount <= 0n || amount >= 1n << 128n) throw new AleoError("invalid_amount");
  if (!local?.prover || !local.feePayer) throw new AleoError("local_proving_unavailable");
  const checkCancelled = () => {
    if (signal?.aborted || options.maySubmit?.() === false) throw new AleoError("cancelled");
  };
  const checkLimits = async () => {
    checkCancelled();
    const limits = await getUsdcxWithdrawalLimits(rpc, signal);
    checkCancelled();
    if (limits.paused) throw new AleoError("withdrawal_paused");
    if (amount < limits.minimum || amount > limits.maximum) throw new AleoError("withdrawal_out_of_range");
  };
  await checkLimits();
  // Check support before spending on consolidation. executeLocalProgram rechecks pins and the actual fee.
  const programName = SHIELDED_USDCX_PROGRAM;
  const functionName = "private_burn";
  const pins = local.programs ?? USDCX_PROGRAMS;
  const token = rpc.network.usdcxProgram;
  // A custom pin set may include an imported source without authorizing every function in it.
  for (const [id, name] of [
    [programName, functionName],
    [token, "transfer_private_to_public"],
    [BRIDGE, "burn_public"],
    [token, "burn_public"],
  ] as const) {
    if (!Object.hasOwn(pins[id]?.functions ?? {}, name) || !pins[id]?.functions[name]?.verifyingKey) {
      throw new AleoError("unsupported_program");
    }
  }
  if (local.feePayer.kind === "self" && (local.feePayer.maxFeeMicrocredits ?? WITHDRAWAL_FEE) < WITHDRAWAL_FEE) {
    throw new AleoError("fee_exceeds_limit");
  }
  await pinnedPrograms(rpc, programName, pins, signal);
  checkCancelled();
  // Keep the session across the final state refresh too, even with a short or zero idle timeout.
  const release = local.prover.keep();
  try {
    const { chosen, complianceProof, joinTransactionIds, transferStep } = await privateSpend(options, "withdraw");
    if (joinTransactionIds) await checkLimits();
    const transactionId = await executeLocalProgram({
      sdk, rpc, account, programName, functionName, local, signal,
      burn: { token, afterJoins: Boolean(joinTransactionIds?.length) },
      inputs: [chosen.recordPlaintext, `${amount}u128`, `${domain}u32`, encoded, complianceProof],
      spendsRecords: true,
      onProved: (transaction) => assertWithdrawalBurn(transaction, amount, domain, encoded),
      beforeSubmit: options.beforeSubmit,
      maySubmit: options.maySubmit,
      onProgress: onProgress ? (p) => onProgress(transferStep ? { ...p, step: transferStep } : p) : undefined,
    });
    return {
      transactionId, destination, recipient, amount, status: "burn_submitted",
      explorerUrl: aleoExplorerTxUrl(rpc.network, transactionId),
      ...(joinTransactionIds ? { joinTransactionIds } : {}),
    };
  } finally {
    try {
      release();
    } catch {
      // A cleanup failure must never disguise a broadcast.
    }
  }
}

/**
 * Executes an ARC-22 USDCx transfer, proven by Provable (+ FeeMaster by default) or, with `local`, on this device.
 *
 * When `mode` is `"private"` or `"unshield"` and no single record covers `amount`, pass
 * `autoConsolidate: true` (ideally with `onJoinStep` for durable journaling) to automatically
 * consolidate the minimal subset of records first; by default (`false`) this throws
 * `AleoError("record_fragmented")`.
 *
 * Supported modes:
 * - `"private"`: `transfer_private(recipient, amount, tokenRecord, complianceProof)`
 * - `"public"`: `transfer_public(recipient, amount)`
 * - `"shield"`: `transfer_public_to_private(recipient, amount)`
 * - `"unshield"`: `transfer_private_to_public(recipient, amount, tokenRecord, complianceProof)`
 */
export async function executeUsdcxTransfer(options: TransferOptions): Promise<UsdcxTransferResult> {
  const { sdk, rpc, account, mode, amount, signal, beforeSubmit, onProgress } =
    options;
  const recipient = assertValidAleoAddress(options.recipient);
  if (amount <= 0n) {
    throw new AleoError("invalid_amount");
  }

  const network = rpc.network;
  if (options.local) assertLocalNetwork(network);
  const checkCancelled = () => {
    if (signal?.aborted || options.maySubmit?.() === false) throw new AleoError("cancelled");
  };
  checkCancelled();
  const amountLiteral = `${amount.toString()}u128`;
  let inputs: string[];
  let joinTransactionIds: readonly string[] | undefined;
  let transferStep: UsdcxTransferStepProgress | undefined;

  if (mode === "public") {
    const publicBal = await rpc.getPublicUsdcxBalance(account.address, signal);
    if (publicBal < amount) {
      throw new AleoError("insufficient_funds");
    }
    inputs = [recipient, amountLiteral];
  } else if (mode === "shield") {
    const publicBal = await rpc.getPublicUsdcxBalance(account.address, signal);
    if (publicBal < amount) {
      throw new AleoError("insufficient_funds");
    }
    inputs = [recipient, amountLiteral];
  } else {
    // Private or unshield: requires an unspent Token record + Sealance freezelist proof.
    const spend = await privateSpend(options, mode);
    joinTransactionIds = spend.joinTransactionIds;
    transferStep = spend.transferStep;
    inputs = [recipient, amountLiteral, spend.chosen.recordPlaintext, spend.complianceProof];
  }

  const transactionId = await executeProgram({
    sdk,
    rpc,
    account,
    programName: network.usdcxProgram,
    functionName: USDCX_FUNCTIONS[mode],
    inputs,
    spendsRecords: spendsRecords(mode),
    useFeeMaster: options.useFeeMaster ?? true,
    local: options.local,
    signal,
    beforeSubmit,
    maySubmit: options.maySubmit,
    fetch: options.proverFetch,
    onProgress: onProgress
      ? (p) => onProgress(transferStep ? { ...p, step: transferStep } : p)
      : undefined,
  });

  return {
    transactionId,
    mode,
    recipient,
    amount,
    explorerUrl: aleoExplorerTxUrl(network, transactionId),
    ...(joinTransactionIds ? { joinTransactionIds } : {}),
  };
}

/**
 * Consolidates multiple unspent private `Token` records (up to `maxRecords`, default `16`)
 * down to a single combined record using the same batch planner as automatic transfers.
 */
export async function consolidateUsdcxRecords(options: {
  sdk: ProvableSdkModule;
  rpc: AleoRpcClient;
  account: AleoDerivedAccount;
  /** Optional pre-scanned unspent private Token records (avoids an extra scan round-trip). */
  records?: readonly AleoUsdcxTokenRecord[];
  scanner?: AleoRecordScanner;
  excludeRecordKeys?: readonly string[];
  /** Maximum records to consolidate in one call (default `16`). */
  maxRecords?: number;
  /** Optional batch ceiling. Defaults to 5 on web, 9 native, 10 delegated. */
  maxBatchSize?: number;
  /** Defaults to balanced. Only used if consolidation is requested. */
  joinStrategy?: UsdcxJoinStrategy;
  useFeeMaster?: boolean;
  local?: AleoLocalProving;
  signal?: AbortSignal;
  maySubmit?: () => boolean;
  onScannerRegistered?: (uuid: string) => void;
  proverFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onJoinStep?: UsdcxJoinStepHooks;
  onProgress?: (progress: UsdcxTransferProgress) => void;
  confirmPollIntervalMs?: number;
  confirmTimeoutMs?: number;
  statePathAttempts?: number;
  statePathBackoffMs?: number;
}): Promise<ConsolidateUsdcxResult> {
  const { sdk, rpc, account, signal, onScannerRegistered, onProgress } = options;
  const network = rpc.network;
  if (options.local) assertLocalNetwork(network);
  const checkCancelled = () => {
    if (signal?.aborted || options.maySubmit?.() === false) throw new AleoError("cancelled");
  };
  checkCancelled();

  const maxRecords = options.maxRecords ?? DEFAULT_MAX_JOIN_RECORDS;
  if (!Number.isInteger(maxRecords) || maxRecords < 2) {
    throw new AleoError("invalid_configuration", undefined, "maxRecords must be an integer >= 2");
  }
  const maxBatchSize = resolveJoinMaxBatchSize({
    local: options.local?.prover.native ? "native" : Boolean(options.local),
    maxBatchSize: options.maxBatchSize,
    autojoinProgram: network.usdcxAutojoinProgram,
    localPrograms: options.local?.programs,
  });

  let records = options.records;
  if (!records) {
    onProgress?.({ stage: "scanning" });
    const scanner =
      options.scanner ??
      new AleoRecordScanner({
        sdk,
        network,
        viewKey: account.viewKey,
        onRegistered: onScannerRegistered,
      });
    records = await scanner.findUnspentUsdcxRecords(network.usdcxProgram, {
      waitForSync: true,
      signal,
    });
  }
  checkCancelled();

  const positive = dedupeUsdcxRecords(records).filter((rec) => rec.amount > 0n);
  const excluded = new Set(options.excludeRecordKeys ?? []);
  const usable = positive
    .filter((rec) => !excluded.has(usdcxRecordKey(rec)))
    .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0))
    .slice(0, maxRecords);

  if (usable.length < 2) {
    if (positive.length >= 2) {
      throw new AleoError("record_pending");
    }
    throw new AleoError(
      "invalid_amount",
      undefined,
      "At least two unspent private records are required to consolidate",
    );
  }

  const schedule = buildJoinSchedule(usable, {
    local: options.local?.prover.native ? "native" : Boolean(options.local),
    maxBatchSize,
    joinStrategy: options.joinStrategy,
    usdcxProgram: network.usdcxProgram,
    autojoinProgram: network.usdcxAutojoinProgram,
    localPrograms: options.local?.programs,
  });

  const selfPaid = options.local
    ? options.local.feePayer.kind === "self"
    : options.useFeeMaster === false;
  if (selfPaid) {
    const publicCredits = await rpc.getPublicCreditsBalance(account.address, signal);
    checkCancelled();
    if (publicCredits < estimatedSelfConsolidationFee(schedule.steps)) {
      throw new AleoError("insufficient_fee_balance");
    }
  }

  const { record, transactionIds } = await runConsolidationChain({
    sdk,
    rpc,
    account,
    records: usable,
    steps: schedule.steps,
    totalSteps: schedule.joinCount,
    useFeeMaster: options.useFeeMaster,
    local: options.local,
    signal,
    maySubmit: options.maySubmit,
    proverFetch: options.proverFetch,
    onJoinStep: options.onJoinStep,
    onProgress,
    confirmPollIntervalMs: options.confirmPollIntervalMs,
    confirmTimeoutMs: options.confirmTimeoutMs,
    statePathAttempts: options.statePathAttempts,
    statePathBackoffMs: options.statePathBackoffMs,
  });

  return {
    recordsJoined: usable.length,
    combinedAmount: record.amount,
    transactionIds,
    explorerUrls: transactionIds.map((id) => aleoExplorerTxUrl(network, id)),
    record,
  };
}

/**
 * Joins two unspent private `Token` records into a single combined record via
 * `usdcx_stablecoin.aleo/join`. Useful when private balance is fragmented across records.
 */
export async function joinUsdcxRecords(options: {
  sdk: ProvableSdkModule;
  rpc: AleoRpcClient;
  account: AleoDerivedAccount;
  firstRecord: AleoUsdcxTokenRecord;
  secondRecord: AleoUsdcxTokenRecord;
  useFeeMaster?: boolean;
  local?: AleoLocalProving;
  signal?: AbortSignal;
  beforeSubmit?: UsdcxBeforeSubmit;
  maySubmit?: () => boolean;
  /** Transport for delegated-prover requests (defaults to the global `fetch`). */
  proverFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  onProgress?: (progress: UsdcxTransferProgress) => void;
}): Promise<{ transactionId: string; combinedAmount: bigint; explorerUrl: string }> {
  const transactionId = await executeProgram({
    sdk: options.sdk,
    rpc: options.rpc,
    account: options.account,
    programName: options.rpc.network.usdcxProgram,
    functionName: USDCX_FUNCTIONS.join,
    inputs: [options.firstRecord.recordPlaintext, options.secondRecord.recordPlaintext],
    spendsRecords: true,
    useFeeMaster: options.useFeeMaster ?? true,
    local: options.local,
    signal: options.signal,
    beforeSubmit: options.beforeSubmit,
    maySubmit: options.maySubmit,
    fetch: options.proverFetch,
    onProgress: options.onProgress,
  });

  return {
    transactionId,
    combinedAmount: options.firstRecord.amount + options.secondRecord.amount,
    explorerUrl: aleoExplorerTxUrl(options.rpc.network, transactionId),
  };
}
