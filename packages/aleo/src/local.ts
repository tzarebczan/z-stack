import type { AleoDerivedAccount } from "./account";
import { AleoError, aleoOperation } from "./errors";
import type { AleoLocalProver } from "./local-prover";
import type { AleoNetworkConfig } from "./network";
import type { AleoCircuit, AleoProgramSource, AleoProverProgress } from "./prover-protocol";
import { sdkRequest, type AleoRpcClient } from "./rpc";
import type { ProvableSdkModule } from "./sdk";
import { USDCX_PROGRAMS } from "./usdcx-programs";
import type { UsdcxBeforeSubmit, UsdcxTransferProgress } from "./usdcx";

/** What a sponsor learns about a transaction. All of it is public once the transaction is. */
export interface AleoFeeRequest {
  /** The execution the fee has to name. */
  readonly executionId: string;
  readonly microcredits: bigint;
  /** The execution's transitions, as JSON. Its ID follows from them. */
  readonly transitions: string;
  readonly signal?: AbortSignal;
}

/** Default maximum self-paid fee (0.02 ALEO) per locally proven call, matching standard USDCx sponsor caps. */
export const DEFAULT_SELF_MAX_FEE_MICROCREDITS = 20_000n;

/** Who pays the network fee of a transaction proven on this device. */
export type AleoFeePayer =
  /** The sender, from their public ALEO. */
  | {
      readonly kind: "self";
      /** Maximum fee in microcredits allowed before signing `credits.aleo/fee_public` (default {@link DEFAULT_SELF_MAX_FEE_MICROCREDITS}). */
      readonly maxFeeMicrocredits?: bigint;
    }
  /** Someone else, who returns a signed call of `credits.aleo/fee_public`. */
  | { readonly kind: "sponsor"; authorizeFee(request: AleoFeeRequest): Promise<string> };

/** A reviewed deployment of a program. */
export interface AleoProgramPin {
  readonly edition: number;
  /** Of the source, as the network returns it, in hex. */
  readonly sha256: string;
  /** Those that may be called. */
  readonly functions: Readonly<Record<string, AleoFunctionPin>>;
}

export interface AleoFunctionPin {
  /** Spares the first proof a third of its time. */
  readonly verifyingKey: string;
  /** How much of the setup its proof needs: the first and last 2^n points. */
  readonly setupExponent: number;
}

/** As above, for `credits.aleo/fee_public` and for the proof that spent records exist. */
const FEE_EXPONENT = 16;
const INCLUSION_EXPONENT = 19;

function setupExponent(local: Pick<AleoLocalProving, "programs">, program: string, name: string, spends: boolean) {
  const pins = local.programs ?? USDCX_PROGRAMS;
  const functions = Object.hasOwn(pins, program) ? pins[program]!.functions : {};
  if (!Object.hasOwn(functions, name)) throw new AleoError("unsupported_program", undefined, `${program}/${name}`);
  return Math.max(functions[name]!.setupExponent, FEE_EXPONENT, spends ? INCLUSION_EXPONENT : 0);
}

/** How long an unused preparation is good for, and holds the prover's memory. */
const KEEP_MS = 5 * 60_000;
/** Includes amendment lookups, response bodies and SDK retry delays, per authorization. */
const SDK_AUTHORIZATION_MS = 30_000;

export interface AleoLocalProving {
  readonly prover: AleoLocalProver;
  readonly feePayer: AleoFeePayer;
  /**
   * The programs that may be proven with, by name. A node could otherwise pass off a program that reveals what USDCx keeps
   * private. Defaults to {@link USDCX_PROGRAMS}, and has to be updated when USDCx or a program it imports is.
   */
  readonly programs?: Readonly<Record<string, AleoProgramPin>>;
}

/** Fails early on a network that the prover is not built for. */
export function assertLocalNetwork(network: AleoNetworkConfig): void {
  if (network.name !== "mainnet") {
    throw new AleoError("local_proving_unavailable", undefined, `The prover is for mainnet, not ${network.name}`);
  }
}

interface PinnedPrograms {
  readonly programs: ReadonlyMap<string, AleoProgramSource>;
  readonly verifyingKeys: readonly string[];
}

/**
 * Programs found to match their pins a moment ago, by the object with the pins, which is replaced and never changed. Should one be upgraded meanwhile, the network refuses the transaction,
 * as it does when that happens during a proof.
 */
const recentPrograms = new WeakMap<object, Map<string, { found: PinnedPrograms; at: number }>>();

/** A program with its imports, imports first, all of which match their pins, and the verifying keys of their functions. */
export async function pinnedPrograms(
  rpc: AleoRpcClient,
  name: string,
  pins: Readonly<Record<string, AleoProgramPin>> = USDCX_PROGRAMS,
  signal?: AbortSignal,
): Promise<PinnedPrograms> {
  const recent = recentPrograms.get(pins) ?? new Map<string, { found: PinnedPrograms; at: number }>();
  recentPrograms.set(pins, recent);
  const key = `${rpc.network.rpcUrl} ${name}`;
  const known = recent.get(key);
  if (known && Math.abs(Date.now() - known.at) < KEEP_MS) return known.found;
  const found = await fetchPinnedPrograms(rpc, name, pins, signal);
  recent.set(key, { found, at: Date.now() });
  return found;
}

async function fetchPinnedPrograms(
  rpc: AleoRpcClient,
  name: string,
  pins: Readonly<Record<string, AleoProgramPin>>,
  signal?: AbortSignal,
): Promise<PinnedPrograms> {
  const programs = await rpc.getProgramWithImports(name, signal);
  for (const program of programs.values()) Object.freeze(program);
  const verifyingKeys: string[] = [];
  for (const [id, { source, edition }] of programs) {
    const pin = Object.hasOwn(pins, id) ? pins[id] : undefined;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
    const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (pin?.edition !== edition || pin.sha256 !== sha256) {
      throw new AleoError("unsupported_program", undefined, `${id} edition ${edition}, SHA-256 ${sha256}`);
    }
    verifyingKeys.push(...Object.values(pin.functions).map(({ verifyingKey }) => verifyingKey));
  }
  return { programs, verifyingKeys: Object.freeze(verifyingKeys) };
}

/**
 * Signs a call, proves it on this device and broadcasts it.
 *
 * The prover signs too, and so gets the private key, unless it has no `authorize`: then the SDK does. The transaction's ID is known before it is broadcast, so an
 * uncertain broadcast can always be looked up.
 */
export async function executeLocalProgram(options: {
  sdk: ProvableSdkModule;
  rpc: AleoRpcClient;
  account: AleoDerivedAccount;
  programName: string;
  functionName: string;
  inputs: string[];
  /** Whether the call spends records, which takes another proof. */
  spendsRecords: boolean;
  local: AleoLocalProving;
  signal?: AbortSignal;
  /** The inner transfer can be prepared before building the wrapper's witness. */
  burn?: { token: string; afterJoins: boolean };
  /** Optional internal hook capturing the signed transaction JSON right after proving. */
  onProved?: (transaction: string) => void;
  beforeSubmit?: UsdcxBeforeSubmit;
  maySubmit?: () => boolean;
  onProgress?: (progress: UsdcxTransferProgress) => void;
}): Promise<string> {
  const { sdk, rpc, account, programName, functionName, inputs, signal, maySubmit } = options;
  const { prover, feePayer, programs: pins } = options.local;
  const checkCancelled = () => {
    if (signal?.aborted || maySubmit?.() === false) throw new AleoError("cancelled");
  };
  // A listener that throws must not make a sent transaction look like one that failed.
  const onProgress = (progress: UsdcxTransferProgress) => {
    try {
      options.onProgress?.(progress);
    } catch {
      // Not ours.
    }
  };
  assertLocalNetwork(rpc.network);
  const maxSelfFee =
    feePayer.kind === "self" ? (feePayer.maxFeeMicrocredits ?? DEFAULT_SELF_MAX_FEE_MICROCREDITS) : undefined;
  if (maxSelfFee !== undefined && maxSelfFee <= 0n) {
    throw new AleoError("invalid_configuration", undefined, "maxFeeMicrocredits must be positive");
  }
  const exponent = setupExponent(options.local, programName, functionName, options.spendsRecords);
  checkCancelled();
  onProgress({ stage: "building_proof" });

  // Requests to the network may take longer than the prover would wait for its next call.
  const release = prover.keep();
  // Ends what is still running if something else fails.
  const ending = new AbortController();
  const abort = () => ending.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    // Keys can take a while to download, so that starts first.
    const warm = prover.warmUp({
      setupExponent: exponent,
      ...(options.burn?.afterJoins && !prover.native && { reclaimMemory: true }),
      signal: ending.signal,
      onProgress(progress) {
        if (progress.stage === "downloading") onProgress({ ...progress, stage: "downloading" });
        else onProgress({ stage: "building_proof" });
      },
    });
    // Handled below, unless something else fails before.
    warm.catch(() => undefined);

    const { programs, verifyingKeys } = await pinnedPrograms(rpc, programName, pins, signal);
    checkCancelled();

    const loaded = warm.then(async ({ lowMemory }) => {
      await prover.load([...programs.values()], verifyingKeys, { signal: ending.signal });
      if (!lowMemory || prover.native || !options.burn) return;
      // Prepare the inner transfer before its wrapper, then inclusion. This avoids synthesizing keys
      // alongside live witness data, and leaves smaller reusable holes in the linear heap.
      for (const circuit of [
        { program: "credits.aleo", function: "fee_public" },
        { program: options.burn.token, function: "transfer_private_to_public" },
        { program: programName, function: functionName },
        "inclusion",
      ] as const) {
        checkCancelled();
        await prover.prepare(circuit, { signal });
      }
    });
    loaded.catch(() => undefined);
    const sign = prover.authorize
      ? async (call: AleoCircuit & { inputs: string[] }) => {
          await loaded;
          checkCancelled();
          return prover.authorize!({ ...call, privateKey: account.privateKey }, { signal });
        }
      : sdkSigner(sdk, rpc, account, programs, ending);
    // Not long before the proof, which depends on it.
    const chain = loaded.then(() => rpc.getLatestHeight(ending.signal));
    chain.catch(() => undefined);
    const balance =
      feePayer.kind === "self"
        ? loaded.then(() => rpc.getPublicCreditsBalance(account.address, ending.signal))
        : Promise.resolve(0n);
    balance.catch(() => undefined);
    const authorization = await aleoOperation(
      () => sign({ program: programName, function: functionName, inputs }),
      "local_proving_failed",
    );
    checkCancelled();
    onProgress({ stage: "building_proof" });
    await loaded;
    const height = await chain;
    const quote = await prover.quote(authorization, height, { signal });
    checkCancelled();

    const ledger = quote.commitments.length
      ? rpc.getStatePaths(quote.commitments, ending.signal).then((statePaths) => ({ statePaths }))
      : rpc.getLatestStateRoot(ending.signal).then((stateRoot) => ({ statePaths: [], stateRoot }));
    ledger.catch(() => undefined);
    let fee: string;
    if (feePayer.kind === "self") {
      if (maxSelfFee !== undefined && quote.microcredits > maxSelfFee) {
        throw new AleoError("fee_exceeds_limit", undefined, `${quote.microcredits} > ${maxSelfFee}`);
      }
      if ((await balance) < quote.microcredits) throw new AleoError("insufficient_fee_balance");
      checkCancelled();
      const inputs = [`${quote.microcredits}u64`, "0u64", quote.executionId];
      fee = await aleoOperation(
        () => sign({ program: "credits.aleo", function: "fee_public", inputs }),
        "local_proving_failed",
      );
    } else {
      const { transitions } = JSON.parse(authorization) as { transitions: unknown[] };
      // Fails before the sponsor counts a fee that would not be used.
      await ledger;
      checkCancelled();
      fee = await aleoOperation(
        () =>
          feePayer.authorizeFee({
            executionId: quote.executionId,
            microcredits: quote.microcredits,
            transitions: JSON.stringify(transitions),
            signal,
          }),
        "fee_sponsor_unavailable",
      );
    }
    checkCancelled();

    onProgress({ stage: "proving" });
    // Refuses a fee for any other transaction, and verifies both proofs.
    const transaction = await prover.prove({ authorization, fee, height, ...(await ledger) }, { signal });
    const { id } = JSON.parse(transaction) as { id?: unknown };
    if (typeof id !== "string" || !/^at1[a-z0-9]{58}$/.test(id)) throw new AleoError("local_proving_failed");

    checkCancelled();
    options.onProved?.(transaction);
    await options.beforeSubmit?.({ transactionId: id });
    onProgress({ stage: "broadcasting", transactionId: id });
    await rpc.broadcastTransaction(transaction, id, { signal, mayContinue: maySubmit });
    onProgress({ stage: "submitted", transactionId: id });
    return id;
  } finally {
    signal?.removeEventListener("abort", abort);
    ending.abort();
    try {
      release();
    } catch {
      // As above.
    }
  }
}

/** Signs calls with the SDK, for provers that cannot. */
function sdkSigner(
  sdk: ProvableSdkModule,
  rpc: AleoRpcClient,
  account: AleoDerivedAccount,
  programs: PinnedPrograms["programs"],
  ending: AbortController,
): (call: AleoCircuit & { inputs: string[] }) => Promise<string> {
  const { signal } = ending;
  if (signal.aborted) throw new AleoError("cancelled");
  const manager = new sdk.ProgramManager(bareUrl(rpc.network.rpcUrl), undefined, undefined, {
    async transport(input, init): Promise<Response> {
      // Also gate retries scheduled before cancellation, even for a custom fetch that ignores signals.
      if (signal.aborted) throw new AleoError("cancelled");
      // The SDK omits its identification and method headers when given a custom transport.
      const client = manager.networkClient;
      const headers = new Headers({ ...client?.headers, ...client?.ctx });
      const request = input instanceof Request ? input : undefined;
      new Headers(init?.headers ?? request?.headers).forEach((value, name) => headers.set(name, value));
      const other = init?.signal ?? request?.signal;
      return rpc[sdkRequest](input, { ...init, headers, signal: other ? AbortSignal.any([signal, other]) : signal });
    },
  });
  if (!manager.buildAuthorization || !manager.buildFeeAuthorization) throw new AleoError("sdk_unavailable");
  const sdkAccount = new sdk.Account({ privateKey: account.privateKey });
  // buildAuthorization borrows the account's WASM key across awaits. Release it only after the
  // SDK settles, even if the caller has already stopped waiting and released the wallet lock.
  let pending: Promise<string> | undefined;
  const dispose = () => {
    try {
      if (sdkAccount.destroy) sdkAccount.destroy();
      else sdkAccount.free?.();
    } catch {
      // Cleanup must not mask the outcome.
    }
  };
  signal.addEventListener("abort", () => {
    if (pending) void pending.then(dispose, dispose);
    else dispose();
  }, { once: true });
  manager.setAccount(sdkAccount);
  const authorize = async ({ program, function: functionName, inputs }: AleoCircuit & { inputs: string[] }) => {
    if (program === "credits.aleo" && functionName === "fee_public") {
      const [microcredits, , executionId] = inputs;
      const authorization = await manager.buildFeeAuthorization!({
        deploymentOrExecutionId: executionId!,
        // The SDK rounds a floating point number of credits down to microcredits.
        baseFeeCredits: (parseInt(microcredits!, 10) + 0.5) / 1_000_000,
        priorityFeeCredits: 0,
      });
      return String(authorization);
    }
    const { source, edition } = programs.get(program)!;
    const programImports: Record<string, string> = {};
    for (const [id, imported] of programs) if (id !== program) programImports[id] = imported.source;
    const authorization = await manager.buildAuthorization!({
      programName: program,
      functionName,
      inputs,
      programSource: source,
      programImports,
      edition,
    });
    return String(authorization);
  };
  return async (call) => {
    if (signal.aborted) throw new AleoError("cancelled");
    // The SDK catches amendment read failures and can still return an authorization. Race only
    // signing, never the continuation that proves, journals and broadcasts the transaction.
    let cancel!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason instanceof AleoError ? signal.reason : new AleoError("cancelled"));
      signal.addEventListener("abort", cancel, { once: true });
    });
    const timer = setTimeout(() => ending.abort(new AleoError("rpc_unavailable")), SDK_AUTHORIZATION_MS);
    try {
      pending = Promise.resolve().then(() => {
        if (signal.aborted) throw new AleoError("cancelled");
        return authorize(call);
      });
      return await Promise.race([stopped, pending]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  };
}

/**
 * Loads the prover and builds the keys that a call needs, so that a later {@link executeLocalProgram} only has to prove.
 *
 * Nothing about the user is needed or sent. The keys stay in memory for five minutes, or until `signal` is aborted, which
 * also skips the steps that have not begun.
 */
export async function prepareLocalProgram(options: {
  rpc: AleoRpcClient;
  programName: string;
  functionName: string;
  /** Whether the call spends records, which takes another proof. */
  spendsRecords: boolean;
  local: Pick<AleoLocalProving, "prover" | "programs">;
  signal?: AbortSignal;
  onProgress?: (progress: AleoProverProgress) => void;
}): Promise<void> {
  const { rpc, programName, functionName, signal } = options;
  const { prover, programs: pins } = options.local;
  const checkCancelled = () => {
    if (signal?.aborted) throw new AleoError("cancelled");
  };
  assertLocalNetwork(rpc.network);
  const exponent = setupExponent(options.local, programName, functionName, options.spendsRecords);
  checkCancelled();
  const release = prover.keep();
  const timer = setTimeout(release, KEEP_MS);
  const stop = () => {
    clearTimeout(timer);
    release();
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const [{ programs, verifyingKeys }] = await Promise.all([
      pinnedPrograms(rpc, programName, pins, signal),
      prover.warmUp({ setupExponent: exponent, signal, onProgress: options.onProgress }),
    ]);
    checkCancelled();
    await prover.load([...programs.values()], verifyingKeys, { signal });
    // One at a time, so that a transfer gets its turn in between.
    const steps: (AleoCircuit | "inclusion")[] = [
      { program: "credits.aleo", function: "fee_public" },
      { program: programName, function: functionName },
    ];
    if (options.spendsRecords) steps.unshift("inclusion");
    for (const step of steps) {
      checkCancelled();
      await prover.prepare(step, { signal });
    }
  } catch (error) {
    stop();
    throw error;
  }
}

/** The SDK appends the network to the URL by itself. */
function bareUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/(mainnet|testnet)$/, "");
}
