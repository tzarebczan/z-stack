import { minimumConfirmations } from "./confirmation-policy";

/**
 * Where a software wallet's recovery phrase lives between unlock and spend.
 *
 * - `"caller"` (default): the thread that called `createWallet()` keeps the
 *   phrase in memory and passes it to whichever worker proves each spend.
 * - `"session"`: the background scan worker verifies the phrase against the
 *   wallet's viewing key and keeps it. The calling thread keeps no copy and
 *   spends send no phrase.
 *
 * A later `"signer"` value is reserved for a separate signing-only worker
 * that signs PCZTs for a view-only scan wallet.
 */
export type SeedHome = "caller" | "session";

export const SEED_HOMES: readonly SeedHome[] = ["caller", "session"];

export function isSeedHome(value: unknown): value is SeedHome {
  return typeof value === "string" && (SEED_HOMES as readonly string[]).includes(value);
}

/** The engine call that checks a phrase against the loaded wallet's viewing key. */
export type SeedVerifier = { attachSeed?: (mnemonic: string) => void };

export const NO_HELD_SEED = "re-enter spending seed to spend (the scan worker holds no recovery phrase)";

/**
 * Scan-worker state for `seedHome: "session"`. The phrase is bound to the
 * wallet it was verified against: replacing that wallet drops it, unless the
 * caller reloads the same wallet (`keep`) and the phrase verifies against it.
 * JavaScript strings cannot be zeroized; dropping clears the only reference.
 */
export function createWorkerSeed() {
  let held: string | null = null;
  return {
    held: (): boolean => held !== null,
    /** Verify against `wallet` (throws on mismatch) and keep the phrase. */
    hold(wallet: SeedVerifier, mnemonic: string): void {
      if (typeof wallet.attachSeed !== "function") throw new Error("attachSeed missing");
      const words = mnemonic.trim();
      held = null;
      wallet.attachSeed(words);
      held = words;
    },
    drop(): void {
      held = null;
    },
    /**
     * Run `use` with the held phrase. `dropAfter` (each-spend unlock policy)
     * clears it once `use` returns or throws.
     */
    spend<T>(use: (mnemonic: string) => T, dropAfter = false): T {
      const words = held;
      try {
        if (!words) throw new Error(NO_HELD_SEED);
        return use(words);
      } finally {
        if (dropAfter) held = null;
      }
    },
    /**
     * Swap the wallet. The phrase survives only when `keep` is set and it
     * verifies against the new wallet; otherwise the worker is locked.
     */
    replace(next: SeedVerifier | null, keep = false): void {
      const words = keep ? held : null;
      held = null;
      if (!words || !next || typeof next.attachSeed !== "function") return;
      try {
        next.attachSeed(words);
        held = words;
      } catch {
        /* a different wallet: stay locked */
      }
    },
  };
}

export type WorkerSeed = ReturnType<typeof createWorkerSeed>;

export type ProveKind = "send" | "sendTransparent" | "sendTransparentFunded" | "sendTex" | "shield";

export type ProveRequest = {
  kind?: ProveKind;
  to?: string;
  amountZec?: string;
  memo?: string;
  maxFeeZat?: string;
  minConfirmations?: number;
  expiryBlocks?: number;
  thresholdZat?: number;
};

/** The wallet calls a scan-worker proof uses. */
export type ProvingWallet = {
  balanceWithConfirmations?: (minConfirmations: number) => string;
  proveSend?: (mnemonic: string, to: string, amountZec: string, memo?: string, maxFeeZat?: string, minConfirmations?: number, expiryBlocks?: number) => string;
  proveShield?: (mnemonic: string, thresholdZat: number) => string;
  proveTransparentSend?: (mnemonic: string, to: string, amountZec: string, maxFeeZat?: string, expiryBlocks?: number) => string;
  proveSendTransparentFunded?: (mnemonic: string, to: string, amountZec: string, memo?: string) => string;
  proveTexSend?: (mnemonic: string, to: string, amountZec: string, maxFeeZat?: string) => string;
};

export type ScanWorkerProof = { hex: string; txid?: string; steps?: Array<{ txid: string; hex: string }> };

/**
 * Prove `request` on the scan worker's own wallet. The wallet records the
 * pending transaction, as a prove-worker round trip did.
 */
export function proveOnWallet(w: ProvingWallet, request: ProveRequest, mnemonic: string): ScanWorkerProof {
  const minConfirmations = minimumConfirmations(request.minConfirmations);
  if (minConfirmations !== undefined && (request.kind !== "send" || typeof w.balanceWithConfirmations !== "function")) throw new Error("this wasm build cannot enforce confirmation policies for this payment");
  // Nothing if the caller did not ask, so that older engines see the same call.
  const expiry: [] | [number] = request.expiryBlocks === undefined ? [] : [request.expiryBlocks];
  if (request.kind === "sendTex") {
    const out = w.proveTexSend?.(mnemonic, request.to ?? "", request.amountZec ?? "0", request.maxFeeZat);
    if (typeof out !== "string") throw new Error("this wasm build cannot prove ZIP-320 TEX sends");
    const steps = JSON.parse(out) as Array<{ txid: string; hex: string }>;
    if (!Array.isArray(steps) || steps.length === 0 || !steps[0]?.hex) throw new Error("proveTexSend returned no transactions");
    const last = steps[steps.length - 1]!;
    return { hex: last.hex, txid: last.txid, steps };
  }
  const out = request.kind === "shield"
    ? w.proveShield?.(mnemonic, request.thresholdZat ?? 100_000)
    : request.kind === "sendTransparent"
      ? w.proveTransparentSend?.(mnemonic, request.to ?? "", request.amountZec ?? "0", request.maxFeeZat, ...expiry)
    : request.kind === "sendTransparentFunded"
      ? w.proveSendTransparentFunded?.(mnemonic, request.to ?? "", request.amountZec ?? "0", request.memo)
    : w.proveSend?.(mnemonic, request.to ?? "", request.amountZec ?? "0", request.memo, request.maxFeeZat, minConfirmations, ...expiry);
  if (typeof out !== "string") throw new Error("this wasm build cannot prove");
  const { hex, txid } = JSON.parse(out) as { hex?: string; txid?: string };
  if (!hex) throw new Error("prove returned no hex");
  return { hex, ...(txid ? { txid } : {}) };
}
