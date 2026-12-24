import type { AleoDerivedAccount } from "./account";
import { AleoError, aleoOperation } from "./errors";
import type { AleoLocalProver } from "./local-prover";
import type { AleoRpcClient } from "./rpc";
import type { ProvableSdkModule } from "./sdk";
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

/** Who pays the network fee of a transaction proven on this device. */
export type AleoFeePayer =
  /** The sender, from their public ALEO. */
  | { readonly kind: "self" }
  /** Someone else, who returns a signed call of `credits.aleo/fee_public`. */
  | { readonly kind: "sponsor"; authorizeFee(request: AleoFeeRequest): Promise<string> };

export interface AleoLocalProving {
  readonly prover: AleoLocalProver;
  readonly feePayer: AleoFeePayer;
  /** Remembers verifying keys between visits, which spare the first proof of each most of its time. */
  readonly keys?: {
    get(id: string): Promise<string | null | undefined>;
    set(id: string, key: string): Promise<void>;
  };
}

/**
 * Signs a call with the SDK, proves it on this device and broadcasts it.
 *
 * The prover gets the signed call, never the private key. The transaction's ID is known before it is broadcast, so an
 * uncertain broadcast can always be looked up.
 */
export async function executeLocalProgram(options: {
  sdk: ProvableSdkModule;
  rpc: AleoRpcClient;
  account: AleoDerivedAccount;
  programName: string;
  functionName: string;
  inputs: string[];
  local: AleoLocalProving;
  signal?: AbortSignal;
  beforeSubmit?: UsdcxBeforeSubmit;
  onProgress?: (progress: UsdcxTransferProgress) => void;
}): Promise<string> {
  const { sdk, rpc, account, programName, functionName, inputs, signal, onProgress } = options;
  const { prover, feePayer, keys } = options.local;
  const checkCancelled = () => {
    if (signal?.aborted) throw new AleoError("cancelled");
  };
  checkCancelled();
  onProgress?.({ stage: "building_proof" });

  // Keys can take a while to download, so that starts first.
  const warm = prover.warmUp((progress) => {
    if (progress.stage === "downloading") onProgress?.({ ...progress, stage: "downloading" });
  }, signal);
  // Handled below, unless something else fails before.
  warm.catch(() => undefined);

  const programs = await rpc.getProgramWithImports(programName, signal);
  const program = programs.get(programName)!;
  checkCancelled();

  const manager = new sdk.ProgramManager(bareUrl(rpc.network.rpcUrl), undefined, undefined);
  if (!manager.buildAuthorization || !manager.buildFeeAuthorization) throw new AleoError("sdk_unavailable");
  const sdkAccount = new sdk.Account({ privateKey: account.privateKey });
  try {
    manager.setAccount(sdkAccount);
    const programImports: Record<string, string> = {};
    for (const [id, { source }] of programs) if (id !== programName) programImports[id] = source;
    const authorization = await aleoOperation(
      async () =>
        String(
          await manager.buildAuthorization!({
            programName,
            functionName,
            inputs,
            programSource: program.source,
            programImports,
            edition: program.edition,
          }),
        ),
      "local_proving_failed",
    );
    checkCancelled();

    // A call can make others, in programs it imports, and each needs a proof.
    const { transitions } = JSON.parse(authorization) as { transitions: { program: string; function: string }[] };
    const functions = new Map(
      transitions.map((t) => [`${rpc.network.name}/${t.program}/${programs.get(t.program)?.edition}/${t.function}`, t]),
    );
    const unremembered = new Set<string>();
    const verifyingKeys = (
      await Promise.all(
        Array.from(functions, async ([keyId, t]) => {
          const remembered = await keys?.get(keyId).catch(() => null);
          if (remembered) return remembered;
          unremembered.add(keyId);
          // Without it, the prover works the key out by itself.
          return rpc.getVerifyingKey(t.program, t.function, signal).catch(() => null);
        }),
      )
    ).filter((key) => key !== null);
    checkCancelled();

    await warm;
    onProgress?.({ stage: "building_proof" });
    // Loading again costs nothing unless the prover was unloaded in the meantime.
    const load = () => prover.load([...programs.values()], verifyingKeys, { signal });
    await load();
    const height = await rpc.getLatestHeight(signal);
    const quote = await prover.quote(authorization, height, { signal });
    const [statePaths, stateRoot] = quote.commitments.length
      ? [await rpc.getStatePaths(quote.commitments, signal), undefined]
      : [[], await rpc.getLatestStateRoot(signal)];

    let fee: string;
    if (feePayer.kind === "self") {
      const balance = await rpc.getPublicCreditsBalance(account.address, signal);
      if (balance < quote.microcredits) throw new AleoError("insufficient_fee_balance");
      fee = await aleoOperation(
        async () =>
          String(
            await manager.buildFeeAuthorization!({
              deploymentOrExecutionId: quote.executionId,
              // The SDK rounds a floating point number of credits down to microcredits.
              baseFeeCredits: (Number(quote.microcredits) + 0.5) / 1_000_000,
              priorityFeeCredits: 0,
            }),
          ),
        "local_proving_failed",
      );
    } else {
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

    onProgress?.({ stage: "proving" });
    await load();
    // Refuses a fee for any other transaction, and verifies both proofs.
    const transaction = await prover.prove({ authorization, fee, height, stateRoot, statePaths }, { signal });
    const { id } = JSON.parse(transaction) as { id?: unknown };
    if (typeof id !== "string" || !/^at1[a-z0-9]{58}$/.test(id)) throw new AleoError("local_proving_failed");
    if (keys) {
      for (const keyId of unremembered) {
        const { program: name, function: called } = functions.get(keyId)!;
        await prover
          .verifyingKey(name, called)
          .then((key) => keys.set(keyId, key))
          .catch(() => undefined);
      }
    }

    checkCancelled();
    await options.beforeSubmit?.({ transactionId: id });
    checkCancelled();
    onProgress?.({ stage: "broadcasting", transactionId: id });
    await rpc.broadcastTransaction(transaction, id);
    onProgress?.({ stage: "submitted", transactionId: id });
    return id;
  } finally {
    sdkAccount.free?.();
  }
}

/** The SDK appends the network to the URL by itself. */
function bareUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/(mainnet|testnet)$/, "");
}
