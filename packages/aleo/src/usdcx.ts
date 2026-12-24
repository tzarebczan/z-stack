import { assertValidAleoAddress, type AleoDerivedAccount } from "./account";
import { AleoError } from "./errors";
import { assertLocalNetwork, executeLocalProgram, prepareLocalProgram, type AleoLocalProving } from "./local";
import type { AleoProverProgress } from "./prover-protocol";
import { aleoExplorerTxUrl, networkEndpoint } from "./network";
import type { AleoRpcClient } from "./rpc";
import {
  AleoRecordScanner,
  selectUsdcxRecord,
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
    | "submitted";
  readonly transactionId?: string;
  /** While downloading. */
  readonly loadedBytes?: number;
  readonly totalBytes?: number;
}

export interface UsdcxTransferResult {
  readonly transactionId: string;
  readonly mode: UsdcxTransferMode;
  readonly recipient: string;
  readonly amount: bigint;
  readonly explorerUrl: string;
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
  beforeSubmit?: UsdcxBeforeSubmit;
  maySubmit?: () => boolean;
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

  if (signal?.aborted) {
    throw new AleoError("cancelled");
  }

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

  if (signal?.aborted) {
    throw new AleoError("cancelled");
  }
  await beforeSubmit?.({});
  if (signal?.aborted) {
    throw new AleoError("cancelled");
  }

  onProgress?.({ stage: "broadcasting" });
  const dpsClient = new sdk.AleoNetworkClient(proverUrl);
  let result: Awaited<ReturnType<typeof dpsClient.submitProvingRequestSafe>>;
  try {
    result = await dpsClient.submitProvingRequestSafe({
      provingRequest,
      url: proverUrl,
      broadcast: true,
    });
  } catch (error) {
    // Network drop after POST may still have broadcast the proved transaction.
    throw new AleoError(
      "submission_unknown",
      error,
      error instanceof Error ? error.message : undefined,
    );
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
    // @provablehq/sdk catches network drops, timeouts, and 5xx/200 parse errors into
    // `{ ok: false, status }`. Treat anything other than a definite client rejection
    // (400/401/403/404/422) as `submission_unknown` to prevent double-pay retries.
    const isDefiniteRejection =
      typeof status === "number" && DEFINITE_PROVER_REJECTION_STATUSES.has(status);
    throw new AleoError(isDefiniteRejection ? "proving_failed" : "submission_unknown", result.error, errMsg);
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

/**
 * Executes an ARC-22 USDCx transfer, proven by Provable (+ FeeMaster by default) or, with `local`, on this device.
 *
 * Supported modes:
 * - `"private"`: `transfer_private(recipient, amount, tokenRecord, complianceProof)`
 * - `"public"`: `transfer_public(recipient, amount)`
 * - `"shield"`: `transfer_public_to_private(recipient, amount)`
 * - `"unshield"`: `transfer_private_to_public(recipient, amount, tokenRecord, complianceProof)`
 */
export async function executeUsdcxTransfer(options: {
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
  /** Optional pre-scanned unspent private Token records (avoids an extra scan round-trip). */
  records?: readonly AleoUsdcxTokenRecord[];
  /** Finds the records if they are not given. Defaults to a new scanner. */
  scanner?: AleoRecordScanner;
  signal?: AbortSignal;
  beforeSubmit?: UsdcxBeforeSubmit;
  /**
   * Asked throughout a transfer proven on this device, last right before each attempt to submit it. Returning `false`
   * cancels it if nothing was submitted, and stops further attempts otherwise.
   */
  maySubmit?: () => boolean;
  onScannerRegistered?: (uuid: string) => void;
  onProgress?: (progress: UsdcxTransferProgress) => void;
}): Promise<UsdcxTransferResult> {
  const { sdk, rpc, account, mode, amount, signal, beforeSubmit, onScannerRegistered, onProgress } =
    options;
  const recipient = assertValidAleoAddress(options.recipient);
  if (amount <= 0n) {
    throw new AleoError("invalid_amount");
  }

  const network = rpc.network;
  if (options.local) assertLocalNetwork(network);
  if (signal?.aborted) throw new AleoError("cancelled");
  const amountLiteral = `${amount.toString()}u128`;
  let inputs: string[];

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

    const chosen = selectUsdcxRecord(records, amount);

    onProgress?.({ stage: "building_proof" });
    const complianceProof = await resolveFreezelistProof(sdk, rpc, account.address, signal);

    inputs = [recipient, amountLiteral, chosen.recordPlaintext, complianceProof];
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
    onProgress,
  });

  return {
    transactionId,
    mode,
    recipient,
    amount,
    explorerUrl: aleoExplorerTxUrl(network, transactionId),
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
    onProgress: options.onProgress,
  });

  return {
    transactionId,
    combinedAmount: options.firstRecord.amount + options.secondRecord.amount,
    explorerUrl: aleoExplorerTxUrl(options.rpc.network, transactionId),
  };
}
