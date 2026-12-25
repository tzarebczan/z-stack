/**
 * HTTP client for `z-wallet serve` / `z-desktop` loopback JSON.
 * Same method surface as {@link createWasmClient} ({@link EngineClient}).
 * Crypto stays in the engine. Pass `http://127.0.0.1:8787` (or a device
 * equivalent). Do not bind that API off localhost. Does **not** load WASM —
 * skip {@link initialize} unless you also need in-tab keys/scan.
 */

import {
  parseZip321,
  WalletError,
  type HistoryEntry,
  type HistoryQuery,
  type InspectedAddress,
  type UnlockPolicy,
  type WalletSnapshot,
} from "@z-stack/core";
import { balanceEvent, createEventBus, type EventBus, type WalletEventHandler, type WalletEventName } from "./events";
import type { HardwareAccount, HardwareSendOptions } from "./hardware";
import { minimumConfirmations } from "./confirmation-policy";
import { parseInputsSpent, parseReceivedAt, receivedAtConfirmations } from "./payment-inputs";
import { explainBridgeAuthError, splitProxyAuth, transportFetchOptions } from "./lwd";

export type { BalanceEvent, SyncEvent, WalletEventHandler, WalletEventMap, WalletEventName } from "./events";

/** Snapshot after a send or shield, with the broadcast transaction's id. */
export type SpendResult = WalletSnapshot & { txid?: string; txids?: string[] };

/** Creation succeeds at durable commit. Optional browser backup has its own outcome. */
export type CreationResult = WalletSnapshot & { localSeedBackup?: "saved" | "not-saved" };
export type CreationPreparation = { wallet: WalletSnapshot; recoveryPhrase: string; signal: AbortSignal };

function spendResult(snapshot: WalletSnapshot & { txid?: string; txids?: string[] }): SpendResult {
  const txid = snapshot.txid ?? snapshot.txids?.find((id) => typeof id === "string" && id.length > 0);
  return txid ? { ...snapshot, txid } : snapshot;
}

export type FeeEstimate = {
  feeZat: number;
  feeZec: string;
};

export type MaxSend = {
  maxSendZat: number;
  maxSendZec: string;
  feeZat: number;
  feeZec: string;
};

export type EngineHealth = {
  ok: boolean;
  wallet: boolean;
  bind: string;
  mode?: string;
  /** True when the engine exposes the ZIP-320 TEX routes (native bridge). */
  tex?: boolean;
};

export type ChainTip = { tip: number; scanned: number; behind: number };

export type WaitOpts = { timeoutMs?: number; intervalMs?: number };

export type LightProbe = {
  ok: boolean;
  url: string;
  chain: string;
  tip?: number | null;
  tScan?: boolean;
  error?: string | null;
};

export type ValidatorProbe = {
  ok: boolean;
  url: string;
  chain: string;
  height?: number | null;
  subversion?: string | null;
  error?: string | null;
};

export type SetupProbe = {
  network: string;
  light: LightProbe;
  validator: ValidatorProbe;
  defaults: { light: string; validatorRpc: string; publicLight: string };
};

export type BirthdayInput = number | string;

export type CreateOpts = {
  /** Browser only. Confirm or encrypt recovery before the first snapshot commits.
   * Rejection/cancellation leaves no replacement wallet. App-owned writes need
   * their own rollback; use the supplied signal for cancellable preparation. */
  beforeCommit?: (creation: CreationPreparation) => void | Promise<void>;
  /** Browser only: explicitly consent to replacing a saved wallet. */
  replace?: boolean;
  network: string;
  birthday?: BirthdayInput;
  server?: string;
  validatorRpc?: string;
  /** Optional. Encrypts the mnemonic on this device (WASM) or seeds SeedAuth (native).
   * Browser creation still returns its phrase if this backup fails; check
   * CreationResult.localSeedBackup separately before claiming backup success. */
  passphrase?: string;
  /**
   * WASM only. Registers a passkey as soon as the mnemonic exists (same click).
   * Native engine ignores this (OS credential store). Failure must not wipe the wallet.
   */
  passkey?: boolean;
};

export type RestoreOpts = {
  /** Browser only: explicitly consent to replacing a saved wallet. */
  replace?: boolean;
  server?: string;
  validatorRpc?: string;
  /** Save this policy for the restored wallet. Omitted keeps the engine's existing default. */
  unlockPolicy?: UnlockPolicy;
  /** Optional. Encrypts the mnemonic on this device (WASM) or seeds SeedAuth (native). */
  passphrase?: string;
  /** WASM only. Same as {@link CreateOpts.passkey}. */
  passkey?: boolean;
  /** WASM restoreUfvk only. Cancels preparation and any uncommitted replacement transaction. */
  signal?: AbortSignal;
  /** WASM restoreUfvk only. Revalidate the caller before asynchronous work can publish state. */
  assertCurrent?: () => void;
  /**
   * WASM restoreUfvk only. Prepare dependent state before the first durable wallet save.
   * The snapshot and history are readable here. Do not start sync or publish UI state.
   * A rejected/cancelled restore leaves the prior saved wallet intact. Callers that
   * write their own storage here must roll back those exact writes on failure.
   */
  beforeCommit?: (snapshot: WalletSnapshot) => void | Promise<void>;
};
/** Browser software wallets only. Applies to current unspent notes and proposal selection. */
export type ConfirmationOptions = { minConfirmations: number };
export type SendOptions = Partial<HardwareSendOptions> & {
  /** Browser software wallets only. Enforced on the actual single-recipient shielded proposal. */
  maxFeeZat?: string;
  /** Browser software wallets only. Integer 1..4294967295; omitted uses the engine default. */
  minConfirmations?: number;
  /** Browser software wallets only, for `send` to one plain address and `sendTransparent`. It may be mined in
   * at most this many blocks after the scanned height: an integer from 20 to 120. Omitted uses the network's
   * default, 120. Rejects with `expiry_conflict` for a canonical ZIP 318 pool crossing, whose expiry is shared
   * by all wallets: nothing was reserved or sent, and one block later the same payment works. */
  expiryBlocks?: number;
};

/** See {@link EngineClient.inputsSpent}. */
export type InputsSpent = {
  /** Every block up to here was read. */
  height: number;
  /**
   * In the order asked. `true`: a block that this wallet read, and that is still in its chain,
   * spends it. `null`: this wallet cannot tell, also if only a server says that it was spent.
   * Never treat that as unspent.
   *
   * Native wallets never answer `true`, return `null` for every transparent coin, and return
   * `null` for a shielded note while any stored spending transaction of it exists (mined or
   * unmined, including a refused payment until it is no longer stored). Do not wait on native
   * for `true` or for `false` while a spending payment is stored, and do not delete stored
   * payments to force `false`.
   */
  spent: Array<boolean | null>;
  /**
   * In the order asked: the transaction (display-order ID) in that block. `null` where `spent`
   * is not `true` (always `null` on native wallets). The block can still be undone: compare
   * its height with `height`.
   */
  spentBy: Array<{ txid: string; height: number } | null>;
};

/** Options for {@link EngineClient.receivedAt}. */
export type ReceivedAtOptions = {
  /** Minimum confirmations in scanned blocks (positive integer, e.g. 1_000 for finality). */
  minConfirmations: number;
};

/** See {@link EngineClient.receivedAt}. */
export type ReceivedAt = {
  /** Every block up to here was read. */
  height: number;
  /** Total zatoshis received on the address in scanned blocks at least `minConfirmations` deep (including spent notes). */
  receivedZat: number;
};

/** Browser shielding cancellation. Once submission starts, preserve its outcome. */
export type ShieldOptions = Pick<SendOptions, "signal" | "beforeBroadcast">;

export type EngineClientOpts = {
  /** Bearer token for `z-wallet serve` / desktop bridge (401 without it on spend routes). */
  token?: string;
};

/**
 * Shared wallet façade. Two constructors, same methods:
 *
 * - `createEngineClient` / `createNativeClient` — native sqlite over loopback
 *   JSON (`z-desktop` / `z-wallet serve` on `:8787`).
 * - `createWasmClient` — in-tab `z-wasm` (scan, history, Orchard prove).
 *
 * History is always `HistoryEntry` (`v_transactions` columns). WASM `saveSetup`
 * throws (lab URLs live in the page, not the snapshot).
 *
 * Listen with `on("sync" | "balance")` / `off`. Do not call `initialize()` for
 * the native constructor.
 */
export type EngineClient = {
  baseUrl: string;
  on: <K extends WalletEventName>(event: K, handler: WalletEventHandler<K>) => () => void;
  off: <K extends WalletEventName>(event: K, handler: WalletEventHandler<K>) => void;
  health: () => Promise<EngineHealth>;
  getWallet: () => Promise<WalletSnapshot>;
  /** Current unspent balance; an explicit confirmation policy requires the browser software engine. */
  balance: (options?: ConfirmationOptions) => Promise<WalletSnapshot["balance"]>;
  sync: () => Promise<WalletSnapshot>;
  /** Shield transparent funds at or above `threshold` zatoshis. Resolves after broadcast. */
  shield: (threshold?: number, options?: ShieldOptions) => Promise<SpendResult>;
  /**
   * Send to a unified address or a ZIP-321 `zcash:` URI (multi-pay `address.N`
   * ok). `amountZec` is decimal ZEC. Shielded destinations only on WASM.
   * Resolves after broadcast with the new snapshot and the txid.
   */
  send: (to: string, amountZec: string, memo?: string, opts?: SendOptions) => Promise<SpendResult>;
  /** Explicit reviewed swap output. Bare network-correct P2PKH/P2SH only, shielded inputs.
   * No URI/memo/multipay; WASM software wallets only. Exposes recipient and amount. */
  /** Explicit public swap output from shielded notes. Optional maximum fee is an exact integer zatoshi string. */
  sendTransparent: (to: string, amountZec: string, options?: Pick<SendOptions, "maxFeeZat" | "expiryBlocks" | "beforeBroadcast" | "beforeSubmit" | "requirePayment">) => Promise<SpendResult>;
  estimateTransparentFee: (to: string, amountZec: string) => Promise<FeeEstimate>;
  /** Runtime support only; spending still requires the matching seed and spendable notes. */
  supportsTransparentSend: () => Promise<boolean>;
  /**
   * ZIP-320 TEX send: two transactions in broadcast order (shielded → ephemeral
   * transparent → TEX). Both are persisted before broadcast; a crash between
   * steps is recovered by `retryPendingSubmission`. No memos — the delivery
   * step is transparent. Hardware wallets cannot sign TEX sends. `options`
   * hooks (`beforeBroadcast`/`beforeSubmit`) apply to the wallet-controlled
   * broadcast on the WASM engine; the native loopback bridge submits inside
   * the engine process. The optional maximum fee is an exact integer zatoshi
   * string spanning both steps.
   */
  sendTex: (to: string, amountZec: string, options?: Pick<SendOptions, "maxFeeZat" | "beforeBroadcast" | "beforeSubmit">) => Promise<SpendResult>;
  /** ZIP-317 fee across both steps of a ZIP-320 TEX send. */
  estimateTexFee: (to: string, amountZec: string) => Promise<FeeEstimate>;
  /**
   * Runtime capability only: this build can construct TEX proofs and the
   * account is not hardware-backed. Wallets restored from an Orchard-only
   * UFVK have no transparent receiver and fail closed at prove time.
   */
  supportsTexSend: () => Promise<boolean>;
  /** ZIP-317 fee from engine `propose_transfer`. Not a TypeScript pad. */
  estimateFee: (to: string, amountZec?: string, memo?: string, options?: ConfirmationOptions) => Promise<FeeEstimate>;
  /** Max shielded sendable from engine propose (own UA if `to` omitted). */
  maxSend: (to?: string) => Promise<MaxSend>;
  /** Receivers on a UA / t-addr / sapling string. */
  inspectAddress: (encoded: string) => Promise<InspectedAddress>;
  create: (
    network: string,
    birthday?: BirthdayInput,
    opts?: Omit<CreateOpts, "network" | "birthday">,
  ) => Promise<CreationResult>;
  restore: (
    mnemonic: string,
    network: string,
    birthday?: BirthdayInput,
    opts?: RestoreOpts,
  ) => Promise<WalletSnapshot>;
  restoreUfvk: (
    ufvk: string,
    network: string,
    birthday?: BirthdayInput,
    opts?: RestoreOpts,
  ) => Promise<WalletSnapshot>;
  /**
   * A hardware-wallet account (browser engine): watch with the device's
   * viewing key, send with `send(to, amount, memo, { signer })`. Get the
   * account from the hardware entry point's `ledgerAccount` or Keystone's `zcash-accounts` QR.
   */
  restoreHardware: (account: HardwareAccount, network: string, birthday?: BirthdayInput, opts?: { replace?: boolean }) => Promise<WalletSnapshot>;
  attachSeed: (mnemonic: string, opts?: { signal?: AbortSignal }) => Promise<WalletSnapshot>;
  setUnlockPolicy: (policy: UnlockPolicy) => Promise<WalletSnapshot | void>;
  unlockPolicy: () => UnlockPolicy;
  hasSpendingSeed: () => boolean;
  /** Probe Zaino (light) and Zakura (RPC) independently. */
  probeSetup: (network: string, server?: string, rpc?: string) => Promise<SetupProbe>;
  saveSetup: (opts: { network: string; server?: string; validatorRpc?: string }) => Promise<WalletSnapshot>;
  /**
   * Newest first. `status` and `txid` are applied before the limit on the native bridge.
   * WASM filters before the 500-row result cap; older WASM without filtered queries rejects.
   * Each entry's `scannedMinedHeight` is written only by compact block scanning (still in the
   * wallet's current chain), cleared on rewind/rescan, and never written by coin lists,
   * private transparent lookups, or native node transaction status.
   */
  history: (limit?: number, query?: HistoryQuery) => Promise<HistoryEntry[]>;
  /** One row, or null when the wallet has no such txid. See `scannedMinedHeight` on {@link HistoryEntry} for scanned-block-only inclusion evidence. */
  transaction: (txid: string) => Promise<HistoryEntry | null>;
  /**
   * Remove one expired, unmined payment from activity.
   * Confirmed and still-pending payments stay.
   * Returns false when the wallet has no such transaction.
   */
  abandonExpired: (txid: string) => Promise<boolean>;
  /**
   * Whether a scanned block spends each of these inputs, named by `beforeSubmit`'s receipt. Asks no
   * server. For a payment that this wallet no longer lists, because the network refused it or
   * the user removed it: it was not mined if every input is `false` at least 1,000 blocks past
   * its expiry, or if a transaction at least that deep, other than the payment, spends one. A
   * server that leaves out spends also leads to `false`: never use it against a payment that
   * the wallet lists as mined.
   */
  inputsSpent: (inputs: readonly string[]) => Promise<InputsSpent>;
  /**
   * Total zatoshis received on one of this wallet's external shielded-only addresses (no
   * transparent, PQ-transparent, or unknown receivers) in scanned blocks at least
   * `minConfirmations` deep, including spent notes and self-sends to that external address
   * (excluding internal change notes). Local only: asks no server.
   * Returns `null` during a rescan, while outputs await decryption, before any block is scanned,
   * or on an upgraded native DB / legacy web snapshot whose local scanned history cannot cover
   * back to birthday (until rescanned). Rejects non-own, internal, transparent, PQ-transparent,
   * unknown-receiver, or invalid addresses and invalid `minConfirmations`.
   */
  receivedAt: (address: string, opts: ReceivedAtOptions) => Promise<ReceivedAt | null>;
  /** Unmined rows that have not expired (`status=pending`). */
  pending: (limit?: number) => Promise<HistoryEntry[]>;
  tip: () => Promise<ChainTip>;
  nextAddress: () => Promise<WalletSnapshot>;
  /**
   * Wipe notes, trees, history, and compact-block cache.
   * Keys, birthday, addresses, and seed stay. Call `sync` to rescan from birthday.
   */
  resetScan: () => Promise<WalletSnapshot>;
  /** Sync in a loop until `scanned >= tip` or timeout. */
  waitUntilCaughtUp: (opts?: WaitOpts) => Promise<ChainTip>;
};

function jsonHeaders(token?: string, extra?: HeadersInit): HeadersInit {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (token) h.authorization = `Bearer ${token}`;
  return { ...h, ...(extra ?? {}) };
}

async function req<T>(base: string, path: string, init?: RequestInit, token?: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      ...init,
      ...transportFetchOptions,
      headers: jsonHeaders(token, init?.headers),
    });
  } catch (e) {
    throw WalletError.fromUnknown(e);
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw WalletError.fromMessage(
      explainBridgeAuthError(res.status, data.error) || data.error || `${res.status} ${path}`,
    );
  }
  return data;
}

async function afterWallet(
  bus: EventBus,
  work: Promise<WalletSnapshot>,
  sync?: boolean,
): Promise<WalletSnapshot> {
  if (sync) bus.emit("sync", { stage: "connecting" });
  try {
    const w = await work;
    if (sync) {
      bus.emit("sync", {
        stage: "synced",
        scanned: w.scannedHeight,
        percent: 100,
      });
    }
    const bal = balanceEvent(w);
    if (bal) bus.emit("balance", bal);
    return w;
  } catch (e) {
    if (sync) {
      const err = WalletError.fromUnknown(e);
      bus.emit("sync", { stage: "error", message: err.message });
      throw err;
    }
    throw WalletError.fromUnknown(e);
  }
}

function birthdayJson(birthday: BirthdayInput | undefined): number | string | undefined {
  if (birthday == null || birthday === "") return undefined;
  if (typeof birthday === "number") return birthday;
  const s = birthday.trim();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return Number(s);
  // The bridge resolves dates against its live tip and actual network schedule.
  // A typical-tip estimate can omit receipts on a faster or lagging chain.
  return s;
}

/** Native loopback JSON client. Alias: `createNativeClient`. Does not load WASM. */
export function createEngineClient(baseUrl: string, opts?: EngineClientOpts): EngineClient {
  const { base, token } = splitProxyAuth(baseUrl, opts?.token);
  let policy: UnlockPolicy = "session";
  const bus = createEventBus();
  const call = <T>(path: string, init?: RequestInit) => req<T>(base, path, init, token);
  const snap = (path: string, init?: RequestInit, sync?: boolean) =>
    afterWallet(bus, call<WalletSnapshot>(path, init).then((wallet) => {
      if (wallet.unlockPolicy) policy = wallet.unlockPolicy;
      return wallet;
    }), sync);
  return {
    baseUrl: base,
    on: (event, handler) => bus.on(event, handler),
    off: (event, handler) => bus.off(event, handler),
    health: () => call<EngineHealth>("/health"),
    getWallet: () => call<WalletSnapshot>("/wallet"),
    balance: async (options) => {
      if (minimumConfirmations(options?.minConfirmations) !== undefined)
        throw new WalletError("unknown", "Confirmation policies require the browser software engine.");
      return (await call<WalletSnapshot>("/wallet")).balance;
    },
    sync: () => snap("/sync", { method: "POST", body: "{}" }, true),
    shield: async (threshold, options) => {
      if (options?.signal || options?.beforeBroadcast)
        throw new WalletError("unknown", "Shielding cancellation hooks require the browser engine.");
      return spendResult(await snap("/shield", {
        method: "POST",
        body: JSON.stringify({ threshold }),
      }));
    },
    send: (to, amountZec, memo, sendOpts) => {
      try {
        if (minimumConfirmations(sendOpts?.minConfirmations) !== undefined)
          return Promise.reject(new WalletError("unknown", "Confirmation policies require the browser software engine."));
      } catch (error) { return Promise.reject(error); }
      if (sendOpts?.signer) {
        return Promise.reject(new WalletError("hardware_unsupported", "hardware wallets need the browser engine (createWallet)"));
      }
      if (sendOpts?.signal || sendOpts?.beforeBroadcast || sendOpts?.beforeSubmit || sendOpts?.onStage || sendOpts?.maxFeeZat !== undefined || sendOpts?.expiryBlocks !== undefined || sendOpts?.requirePayment) {
        return Promise.reject(new WalletError("unknown", "Send review and cancellation hooks require the browser engine."));
      }
      const dest = to.trim();
      try {
        if (dest.toLowerCase().startsWith("zcash:")) {
          parseZip321(dest);
        }
      } catch (e) {
        return Promise.reject(WalletError.fromUnknown(e));
      }
      return snap("/send", {
        method: "POST",
        body: JSON.stringify({ to: dest, amountZec, memo }),
      }).then(spendResult);
    },
    supportsTransparentSend: async () => false,
    sendTransparent: async () => { throw new Error("transparent swap outputs require the WASM software wallet"); },
    estimateTransparentFee: async () => { throw new Error("transparent swap outputs require the WASM software wallet"); },
    supportsTexSend: async () => {
      try {
        return (await call<EngineHealth>("/health")).tex === true;
      } catch {
        return false;
      }
    },
    sendTex: async (to, amountZec, sendOpts) => {
      if (sendOpts?.beforeBroadcast || sendOpts?.beforeSubmit || sendOpts?.maxFeeZat !== undefined) {
        throw new WalletError("unknown", "TEX review and cancellation hooks require the browser engine.");
      }
      return snap("/send/tex", {
        method: "POST",
        body: JSON.stringify({ to: to.trim(), amountZec }),
      }).then(spendResult);
    },
    estimateTexFee: async (to, amountZec) =>
      call<FeeEstimate>("/send/tex/estimate", {
        method: "POST",
        body: JSON.stringify({ to: to.trim(), amountZec }),
      }),
    estimateFee: async (to, amountZec, memo, options) => {
      if (minimumConfirmations(options?.minConfirmations) !== undefined)
        throw new WalletError("unknown", "Confirmation policies require the browser software engine.");
      const dest = to.trim();
      try {
        if (dest.toLowerCase().startsWith("zcash:")) {
          parseZip321(dest);
        }
      } catch (e) {
        throw WalletError.fromUnknown(e);
      }
      return call<FeeEstimate>("/send/estimate", {
        method: "POST",
        body: JSON.stringify({ to: dest, amountZec, memo }),
      });
    },
    maxSend: (to) =>
      call<MaxSend>("/send/max", {
        method: "POST",
        body: JSON.stringify({ to: to?.trim() || undefined }),
      }),
    inspectAddress: (encoded) =>
      call<InspectedAddress>("/address/inspect", {
        method: "POST",
        body: JSON.stringify({ address: encoded.trim() }),
      }),
    create: (network, birthday, createOpts) =>
      createOpts?.beforeCommit ? Promise.reject(new Error("creation preparation requires the browser engine")) : snap("/create", {
        method: "POST",
        body: JSON.stringify({
          network,
          birthday: birthdayJson(birthday),
          server: createOpts?.server,
          validatorRpc: createOpts?.validatorRpc,
          passphrase: createOpts?.passphrase?.trim() || undefined,
        }),
      }),
    restore: (mnemonic, network, birthday, restoreOpts) =>
      restoreOpts?.signal || restoreOpts?.assertCurrent || restoreOpts?.beforeCommit
        ? Promise.reject(new Error("guarded restore requires browser restoreUfvk"))
        : snap("/restore", {
        method: "POST",
        body: JSON.stringify({
          mnemonic,
          network,
          birthday: birthdayJson(birthday),
          unlockPolicy: restoreOpts?.unlockPolicy,
          server: restoreOpts?.server,
          validatorRpc: restoreOpts?.validatorRpc,
          passphrase: restoreOpts?.passphrase?.trim() || undefined,
        }),
      }),
    restoreHardware: () =>
      Promise.reject(new WalletError("hardware_unsupported", "hardware wallets need the browser engine (createWallet)")),
    restoreUfvk: (ufvk, network, birthday, restoreOpts) =>
      restoreOpts?.signal || restoreOpts?.assertCurrent || restoreOpts?.beforeCommit
        ? Promise.reject(new Error("guarded restore requires browser restoreUfvk"))
        : snap("/restore", {
        method: "POST",
        body: JSON.stringify({
          ufvk: ufvk.trim(),
          network,
          birthday: birthdayJson(birthday),
          unlockPolicy: restoreOpts?.unlockPolicy,
          server: restoreOpts?.server,
          validatorRpc: restoreOpts?.validatorRpc,
          passphrase: restoreOpts?.passphrase?.trim() || undefined,
        }),
      }),
    attachSeed: (mnemonic) =>
      snap("/attach-seed", {
        method: "POST",
        body: JSON.stringify({ mnemonic }),
      }),
    setUnlockPolicy: async (next) => {
      const wallet = await snap("/unlock-policy", {
        method: "POST",
        body: JSON.stringify({ policy: next }),
      });
      policy = wallet.unlockPolicy ?? next;
      return wallet;
    },
    unlockPolicy: () => policy,
    hasSpendingSeed: () => false,
    probeSetup: (network, server, rpc) => {
      const q = new URLSearchParams({ network });
      if (server?.trim()) q.set("server", server.trim());
      if (rpc?.trim()) q.set("rpc", rpc.trim());
      return call<SetupProbe>(`/setup/probe?${q}`);
    },
    saveSetup: (setup) =>
      snap("/setup", {
        method: "POST",
        body: JSON.stringify(setup),
      }),
    history: async (limit = 50, query) => {
      const q = new URLSearchParams();
      q.set("limit", String(query?.txid ? 1 : limit));
      if (query?.status) q.set("status", query.status);
      if (query?.txid?.trim()) q.set("txid", query.txid.trim());
      const r = await call<{ transactions: HistoryEntry[] }>(`/history?${q}`);
      return r.transactions ?? [];
    },
    transaction: async (txid) => {
      const id = txid.trim();
      if (!id) return null;
      try {
        return await call<HistoryEntry>(`/tx?txid=${encodeURIComponent(id)}`);
      } catch (e) {
        const err = WalletError.fromUnknown(e);
        if (err.message.toLowerCase().includes("not found")) return null;
        throw err;
      }
    },
    inputsSpent: async (inputs) => parseInputsSpent(
      await call<unknown>("/inputs/spent", { method: "POST", body: JSON.stringify({ inputs }) }), inputs.length),
    receivedAt: async (address, opts) => {
      const minConfirmations = receivedAtConfirmations(opts?.minConfirmations);
      return parseReceivedAt(
        await call<unknown>("/received/at", {
          method: "POST",
          body: JSON.stringify({ address, minConfirmations }),
        }),
      );
    },
    abandonExpired: async (txid) => {
      const id = txid.trim();
      if (!/^[0-9a-fA-F]{64}$/.test(id)) {
        throw new WalletError("unknown", "That transaction id is not valid.");
      }
      const listed = await call<{ transactions: HistoryEntry[] }>(
        `/history?${new URLSearchParams({ limit: "1", txid: id })}`,
      );
      const row = listed.transactions?.[0];
      if (!row) return false;
      if (row.status !== "expired") {
        throw new WalletError("unknown", "Only an expired payment can be removed.");
      }
      const removed = await call<{ removed: boolean }>("/history/remove", {
        method: "POST",
        body: JSON.stringify({ txid: id }),
      });
      return removed.removed === true;
    },
    pending: (limit = 50) => {
      const q = new URLSearchParams({ limit: String(limit), status: "pending" });
      return call<{ transactions: HistoryEntry[] }>(`/history?${q}`).then((r) => r.transactions ?? []);
    },
    tip: () => call<ChainTip>("/tip"),
    nextAddress: () => snap("/address/next", { method: "POST", body: "{}" }),
    resetScan: () => snap("/scan/reset", { method: "POST", body: "{}" }),
    waitUntilCaughtUp: async (wait) => {
      const timeoutMs = wait?.timeoutMs ?? 120_000;
      const intervalMs = wait?.intervalMs ?? 1_000;
      const start = Date.now();
      let last: ChainTip | null = null;
      while (Date.now() - start < timeoutMs) {
        await snap("/sync", { method: "POST", body: "{}" }, true);
        last = await call<ChainTip>("/tip");
        if (last.behind === 0) return last;
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      throw WalletError.fromMessage(
        `still behind tip=${last?.tip} scanned=${last?.scanned} after ${timeoutMs}ms`,
      );
    },
  };
}

export async function probeEngine(baseUrl: string, opts?: EngineClientOpts): Promise<EngineHealth | null> {
  try {
    return await createEngineClient(baseUrl, opts).health();
  } catch {
    return null;
  }
}
