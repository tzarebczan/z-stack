import type { PrivateTransparentHost, PrivateTransparentOperation } from "./private-transparent";
import type { PrivateEnhanceHost, PrivateEnhanceOperation } from "./private-enhance";
/**
 * Wallet scan session: in-process (Node / tests) or a dedicated Worker (browser).
 * Apply runs off the UI thread so fetch + paint keep moving during catch-up.
 */

import { minimumConfirmations } from "./confirmation-policy";
import {
  runHardware,
  type HardwareAction,
  type HardwareArgs,
  type HardwareResult,
  type HardwareStatics,
  type HardwareWalletHandle,
} from "./hardware-ops";
import { trackScanRevision } from "./scan-revision";
import { reportEngineProgress } from "./engine-progress";

export type HardwareAccountInput = {
  device: "keystone" | "ledger";
  ufvk: string;
  seedFingerprint: string;
  accountIndex: number;
};

export type PendingSubmission = { readonly txid: string; readonly hex: string };

export type ScanRuntime = {
  mode: "single-thread" | "multi-thread";
  threads: number;
  sharedArrayBuffer: boolean;
  crossOriginIsolated: boolean;
  orchardCircuit: boolean;
  simd: boolean;
  scanWorker?: boolean;
};

export type ApplySummary = {
  notesFound: number;
  spendsFound: number;
  scanned: number;
};

export type ScanSession = PrivateEnhanceHost & PrivateTransparentHost & {
  readonly kind?: "local" | "worker";
  create: (network: string, mnemonic: string, birthday: number, accountIndex: number) => Promise<void>;
  fromUfvk: (network: string, ufvk: string, birthday: number, accountIndex: number) => Promise<void>;
  fromHardware: (network: string, account: HardwareAccountInput, birthday: number) => Promise<void>;
  /**
   * Replace the wallet with saved bytes. A worker drops a held phrase unless
   * `keepSeed` is set and the phrase verifies against the restored wallet.
   */
  fromSnapshot: (bytes: Uint8Array, options?: { keepSeed?: boolean }) => Promise<void>;
  /** Hardware-wallet engine calls (see `hardware-ops`). */
  hardware: (action: HardwareAction, args?: HardwareArgs) => Promise<HardwareResult>;
  /**
   * `scanContinues` is true when another compact-block page follows. The last
   * nullifier-bearing block of this page then stays on the immediate path.
   */
  applyBlob: (blob: Uint8Array, transparent?: boolean, scanContinues?: boolean) => Promise<ApplySummary>;
  applyTreeState: (json: string) => Promise<void>;
  applySubtreeRoots: (protocol: string, json: string) => Promise<number>;
  applyUtxos: (json: string) => Promise<number>;
  applyMempool: (json: string) => Promise<number>;
  enhanceRawTx: (hex: string) => Promise<number>;
  /** Probe the underlying generated WASM, not just this session's wrapper. */
  supportsTransparentBlocks?: () => Promise<boolean>;
  applyTransparentBlocks?: (blob: Uint8Array) => Promise<number>;
  applySharedMemos?: (json: string) => Promise<number>;
  applyPrivateTxBucket?: (json: string) => Promise<number>;
  unverifiedTransparentHeights?: () => Promise<number[]>;
  verifyTransparentCompactBucket?: (blob: Uint8Array, trustedEndHashHex?: string) => Promise<number>;
  /** null only for older generated WASM without persisted enhancement state. */
  memoEnhancementTxids: (limit: number) => Promise<string[] | null>;
  rewindTo: (height: number) => Promise<number>;
  rewindToChecked: (height: number) => Promise<number>;
  /** Absent on a session that predates deferred trial decryption. */
  setDeferLargeOutputs?: (enabled: boolean) => Promise<void>;
  decryptDeferred?: (limit: number) => Promise<number>;
  deferredOutputCount?: () => Promise<number>;
  resetScan: () => Promise<void>;
  rescanFrom: (birthday: number) => Promise<void>;
  recomputePools: (onTick?: (p: { hashed: number; total: number; message: string }) => void) => Promise<void>;
  /** Note and history totals. Absent on a session that predates the split from tree finalization. */
  refreshHistory?: () => Promise<void>;
  /** True when deferred decryption recorded a note whose history totals are still old. */
  historyTotalsStale?: () => Promise<boolean>;
  nextUnifiedAddress: () => Promise<void>;
  nextTransparentAddress?: () => Promise<string>;
  attachSeed: (mnemonic: string) => Promise<void>;
  balanceWithConfirmations: (minConfirmations: number) => Promise<string>;
  estimateFee: (to: string, amountZec: string, memo?: string, minConfirmations?: number) => Promise<string>;
  estimateTransparentFee?: (to: string, amountZec: string) => Promise<string>;
  estimateTexFee?: (to: string, amountZec: string) => Promise<string>;
  supportsTransparentSend?: () => Promise<boolean>;
  /** True when this build can prove ZIP-320 TEX sends (capability, not a wallet-shape guarantee). */
  supportsTexSend?: () => Promise<boolean>;
  maxSend: (to?: string) => Promise<string>;
  /**
   * Transparent-pool-funded sends (pool-aware override). Shielded notes are
   * never selected as inputs; multi-payment URIs are refused. Same
   * reservation/durability contract as `proveSend`.
   */
  estimateFeeTransparentFunded?: (to: string, amountZec: string, memo?: string) => Promise<string>;
  maxSendTransparentFunded?: (to?: string) => Promise<string>;
  /**
   * PQ transparent surface (NU8+). `pqCoins` needs no key material and
   * throws `pq_incomplete` until `applyPqBlocks` has read every scanned block. `pqSign`
   * returns the reserve object: its `txHex` MUST be persisted before
   * broadcast; it is the only copy of the spend. v1 uses the index-0
   * external key only and never mixes legacy transparent inputs.
   */
  pqReceiver?: (mnemonic: string, targetHeight: number) => Promise<string>;
  /** Returns the next block `applyPqBlocks` needs. */
  pqWatch?: (commitmentHex: string) => Promise<number>;
  applyPqBlocks?: (blob: Uint8Array) => Promise<number>;
  pqCoins?: (commitmentHex: string) => Promise<string>;
  pqQuote?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => Promise<string>;
  pqSign?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => Promise<string>;
  /**
   * PQ transparent payments funded by scanned SHIELDED notes (not the PQ
   * coin scan). Quote and sign are deterministic rebuilds of one proposal,
   * exactly like `pqQuote`/`pqSign`; the sign output is the same
   * reserve-first object. Notes are consumed under the wallet's spend
   * anchor, so these fail if the trees or scan state are behind.
   */
  pqShieldedQuote?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => Promise<string>;
  pqShieldedSign?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => Promise<string>;
  /** Legacy transparent coins to a PQ receiver. The quote needs no phrase. */
  pqTransparentFundedQuote?: (to: string, amountZat: string, targetHeight: number) => Promise<string>;
  pqTransparentFundedSign?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => Promise<string>;
  snapshotJson: (server: string, summaryOnly?: boolean) => Promise<string>;
  toSnapshot: () => Promise<Uint8Array>;
  persistenceSnapshot: (binary?: boolean) => Promise<{ bytes: Uint8Array; previewJson: string }>;
  /** Conservative session revision; undefined while a mutation is in flight. */
  persistenceRevision?: () => number | undefined;
  history: (limit: number) => Promise<string>;
  historyQuery: (limit: number, status: string, txid: string) => Promise<string>;
  /** Delete one history row. Callers must already know it is expired. */
  abandon: (txid: string) => Promise<boolean>;
  /** JSON of what a signed, unmined payment spends. */
  paymentInputs?: (txid: string) => Promise<string>;
  /** JSON of whether scanned blocks spend these inputs. */
  inputsSpent?: (namesJson: string) => Promise<string>;
  /** JSON of scanned-block receipts on one of this wallet's shielded addresses. */
  receivedAt?: (address: string, minConfirmations: number) => Promise<string>;
  /** Raw hex of unmined, unexpired sends, for an idempotent rebroadcast. */
  pendingRawTxs: () => Promise<string[]>;
  pendingSubmissions: () => Promise<PendingSubmission[]>;
  scannedHeight: () => Promise<number>;
  birthday: () => Promise<number>;
  nextHeight: () => Promise<number>;
  treesReady: () => Promise<boolean>;
  /** In-memory shardtrees already hashed; follow-on must not re-finalize. */
  sinsemillaLive: () => Promise<boolean>;
  /** `null` when this wasm build cannot report stored shard counts. */
  subtreeRootCounts: () => Promise<{ sapling: number; orchard: number; ironwood: number } | null>;
  /** First shard to request per pool (birthday shard on a fresh restore); `null` on older wasm. */
  subtreeRootsStart: () => Promise<{ sapling: number; orchard: number; ironwood: number } | null>;
  transparentAddress: () => Promise<string | undefined>;
  /** `ext:N,int:N,eph:N` on a current engine. Absent on older wasm. */
  transparentScanScope?: () => Promise<string>;
  forget: () => Promise<void>;
  /**
   * Multicore scan worker only: prove on the worker's own wallet, whose trees
   * are built, using its Rayon pool. The wallet keeps the pending
   * transaction. Other sessions prove in the single-threaded prove worker.
   */
  prove?: (
    kind: "send" | "sendTransparent" | "sendTransparentFunded" | "sendTex" | "shield",
    mnemonic: string,
    args: { to?: string; amountZec?: string; memo?: string; maxFeeZat?: string; minConfirmations?: number; expiryBlocks?: number; thresholdZat?: number },
  ) => Promise<{ hex: string; txid?: string; steps?: Array<{ txid: string; hex: string }> }>;
  /** Build the Orchard proving key in the instance that proves (see `prove`). */
  warmProvingKey?: () => Promise<{ ready: boolean; ms: number }>;
  /**
   * Worker only (`seedHome: "session"`): verify the phrase against the loaded
   * wallet's viewing key and keep it in the worker. The host keeps no copy.
   */
  holdSeed?: (mnemonic: string, options?: { lockEpoch?: number }) => Promise<number | null>;
  /**
   * Worker only: clear the held phrase. Ordered after earlier requests. A plain
   * drop is a lock: it also refuses every hold whose `lockEpoch` predates it,
   * including one still queued behind a checkpoint. `onlyHold` clears only if
   * no hold reached the worker after that one, and refuses nothing.
   */
  dropSeed?: (options?: { onlyHold?: number }) => Promise<void>;
  /**
   * Worker only, synchronous. `lockEpoch`: pass to `holdSeed`, captured before
   * any wait, so a lock that lands first refuses the hold. `hold`: the id of
   * the latest hold sent to the worker, for `dropSeed({ onlyHold })`.
   */
  seedEpoch?: () => { lockEpoch: number; hold: number };
  /**
   * Worker only: whether this worker generation holds a verified phrase for
   * its current wallet, as of its latest reply. A restarted worker is a new
   * session and reports false.
   */
  seedHeld?: () => boolean;
  /** Worker only: prove on the worker's wallet with its held phrase. Sends no phrase. */
  proveWithHeldSeed?: (
    kind: "send" | "sendTransparent" | "sendTransparentFunded" | "sendTex" | "shield",
    args: { to?: string; amountZec?: string; memo?: string; maxFeeZat?: string; minConfirmations?: number; expiryBlocks?: number; thresholdZat?: number },
    options?: { dropAfter?: boolean },
  ) => Promise<{ hex: string; txid?: string; steps?: Array<{ txid: string; hex: string }> }>;
  /** Worker only: build the proving key in the scan worker, whatever its thread mode. */
  warmHeldSeedProvingKey?: () => Promise<{ ready: boolean; ms: number }>;
};

type WalletHandle = HardwareWalletHandle & {
  free?: () => void;
  applyCompactBlocksSummary?: (blob: Uint8Array) => string;
  applyCompactBlocks: (blob: Uint8Array) => string;
  applyTreeState?: (json: string) => void;
  applySubtreeRoots?: (protocol: string, json: string) => number;
  applyUtxos?: (json: string) => number;
  applyMempool?: (json: string) => number;
  enhanceRawTx?: (hex: string) => number;
  applyTransparentBlocks?: (blob: Uint8Array) => number;
  applySharedMemos?: (json: string) => number;
  applyPrivateTxBucket?: (json: string) => number;
  unverifiedTransparentHeights?: () => string;
  verifyTransparentCompactBucket?: (blob: Uint8Array, trustedEndHashHex?: string) => number;
  privateTransparent?: (operation: PrivateTransparentOperation, bytes: Uint8Array) => Uint8Array;
  privateTransparentSnapshot?: (checkpointId: string, binary?: boolean) => unknown;
  privateEnhance?: (operation: PrivateEnhanceOperation, bytes: Uint8Array, time: number) => Uint8Array;
  memoEnhancementTxids?: (limit: number) => string;
  rewindTo?: (height: number) => number;
  rewindToChecked?: (height: number) => number;
  setDeferLargeOutputs?: (enabled: boolean) => void;
  setScanContinues?: (continues: boolean) => void;
  decryptDeferred?: (limit: number) => number;
  deferredOutputCount?: () => number;
  resetScan?: () => void;
  rescanFrom?: (birthday: number) => void;
  recomputePools?: () => void;
  refreshHistory?: () => void;
  historyTotalsStale?: () => boolean;
  recomputePoolsWithTick?: (
    cb: (hashed: number, total: number, message: string) => void,
  ) => void;
  nextUnifiedAddress: () => string;
  nextTransparentAddress?: () => string;
  attachSeed?: (mnemonic: string) => void;
  balanceWithConfirmations?: (minConfirmations: number) => string;
  estimateFee?: (to: string, amountZec: string, memo?: string, minConfirmations?: number) => string;
  estimateTransparentFee?: (to: string, amountZec: string) => string;
  estimateTexFee?: (to: string, amountZec: string) => string;
  proveTransparentSend?: (mnemonic: string, to: string, amountZec: string, maxFeeZat?: string, expiryBlocks?: number) => string;
  proveSendTransparentFunded?: (mnemonic: string, to: string, amountZec: string, memo?: string) => string;
  estimateFeeTransparentFunded?: (to: string, amountZec: string, memo?: string) => string;
  maxSendTransparentFunded?: (to?: string) => string;
  proveTexSend?: (mnemonic: string, to: string, amountZec: string, maxFeeZat?: string) => string;
  maxSend?: (to?: string) => string;
  snapshotJson: (server: string) => string;
  summaryJson?: (server: string) => string;
  toSnapshot: () => Uint8Array;
  toBinarySnapshot?: () => Uint8Array;
  history: (limit: number) => string;
  historyQuery?: (limit: number, status: string, txid: string) => string;
  abandonExpired?: (txid: string) => boolean;
  paymentInputs?: (txid: string) => string;
  inputsSpent?: (namesJson: string) => string;
  receivedAt?: (address: string, minConfirmations: number) => string;
  pendingRawTxs?: () => string;
  pendingSubmissions?: () => string;
  scannedHeight: () => number;
  birthday: () => number;
  nextHeight: () => number;
  treesReady?: () => boolean;
  sinsemillaLive?: () => boolean;
  subtreeRootCount?: (protocol: string) => number;
  subtreeRootsStart?: (protocol: string) => number;
  transparentAddress: () => string | undefined;
  transparentScanScope?: () => string;
  pqReceiver?: (mnemonic: string, targetHeight: number) => string;
  pqWatch?: (commitmentHex: string) => number;
  applyPqBlocks?: (blob: Uint8Array) => number;
  pqCoins?: (commitmentHex: string) => string;
  pqQuote?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => string;
  pqSign?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => string;
  pqShieldedQuote?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => string;
  pqShieldedSign?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => string;
  pqTransparentFundedQuote?: (to: string, amountZat: string, targetHeight: number) => string;
  pqTransparentFundedSign?: (mnemonic: string, to: string, amountZat: string, targetHeight: number) => string;
};

function parseRawTxs(json: unknown): string[] {
  if (typeof json !== "string") return [];
  try {
    const list: unknown = JSON.parse(json);
    return Array.isArray(list) ? list.filter((hex): hex is string => typeof hex === "string") : [];
  } catch {
    return [];
  }
}

const NO_INPUTS = "this wasm build cannot tell what a payment spends";

function parsePendingSubmissions(json: unknown): PendingSubmission[] {
  if (typeof json !== "string") throw new Error("WASM needs a signed submission context upgrade");
  const value: unknown = JSON.parse(json);
  if (!Array.isArray(value)) throw new Error("invalid pending submissions");
  return value.map((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || !("txid" in entry) || !("hex" in entry)
      || typeof entry.txid !== "string" || !/^[a-f0-9]{64}$/.test(entry.txid)
      || typeof entry.hex !== "string" || entry.hex.length === 0) throw new Error("invalid pending submission");
    return { txid: entry.txid, hex: entry.hex };
  });
}

export function localScanSession(
  handle: WalletHandle,
  revive?: (bytes: Uint8Array) => WalletHandle,
  statics: HardwareStatics = {},
): ScanSession {
  let current: WalletHandle | null = handle;
  const w = () => {
    if (!current) throw new Error("no wasm wallet");
    return current;
  };
  return trackScanRevision({
    kind: "local",
    create: async () => {
      throw new Error("local session is created via WasmWallet.create");
    },
    fromUfvk: async () => {
      throw new Error("local session is created via WasmWallet.fromUfvk");
    },
    fromHardware: async () => {
      throw new Error("local session is created via WasmWallet.fromHardware");
    },
    hardware: async (action, args = {}) => runHardware(w(), statics, action, args),
    fromSnapshot: async (bytes) => {
      w(); // Explicitly forgotten handles cannot be revived by a late rollback.
      if (!revive) throw new Error("local session cannot revive snapshot");
      const next = revive(bytes);
      current?.free?.();
      current = next;
    },
    applyBlob: async (blob, transparent = false, scanContinues = false) => {
      const wallet = w();
      try {
        wallet.setScanContinues?.(scanContinues);
        if (transparent && !wallet.applyTransparentBlocks) throw new Error("WASM needs a public-data upgrade");
        let notesFound = 0;
        let spendsFound = 0;
        if (typeof wallet.applyCompactBlocksSummary === "function") {
          const s = JSON.parse(wallet.applyCompactBlocksSummary!(blob)) as {
            notesFound?: number;
            spendsFound?: number;
          };
          notesFound = s.notesFound ?? 0;
          spendsFound = s.spendsFound ?? 0;
        } else {
          const deltas = JSON.parse(wallet.applyCompactBlocks(blob)) as Array<{
            notesFound?: number;
            spendsFound?: number;
          }>;
          for (const d of deltas) {
            notesFound += d.notesFound ?? 0;
            spendsFound += d.spendsFound ?? 0;
          }
        }
        if (transparent) {
          if (!wallet.applyTransparentBlocks) throw new Error("WASM needs a public-data upgrade");
          wallet.applyTransparentBlocks(blob);
        }
        return { notesFound, spendsFound, scanned: wallet.scannedHeight() };
      } catch (e) {
        throw new Error(formatScanWorkerError(e instanceof Error ? e.message : String(e)));
      } finally {
        wallet.setScanContinues?.(false);
      }
    },
    applyTreeState: async (json) => {
      try {
        w().applyTreeState?.(json);
      } catch (e) {
        throw new Error(formatScanWorkerError(e instanceof Error ? e.message : String(e)));
      }
    },
    applySubtreeRoots: async (protocol, json) => {
      try {
        return w().applySubtreeRoots?.(protocol, json) ?? 0;
      } catch (e) {
        throw new Error(formatScanWorkerError(e instanceof Error ? e.message : String(e)));
      }
    },
    applyUtxos: async (json) => w().applyUtxos?.(json) ?? 0,
    applyMempool: async (json) => w().applyMempool?.(json) ?? 0,
    enhanceRawTx: async (hex) => w().enhanceRawTx?.(hex) ?? 0,
    supportsTransparentBlocks: async () => typeof w().applyTransparentBlocks === "function",
    applyTransparentBlocks: async (blob) => {
      const wallet = w();
      if (!wallet.applyTransparentBlocks) throw new Error("WASM needs a public-data upgrade");
      return wallet.applyTransparentBlocks(blob);
    },
    applySharedMemos: async (json) => {
      const wallet = w();
      if (!wallet.applySharedMemos) throw new Error("WASM needs a public-data upgrade");
      return wallet.applySharedMemos(json);
    },
    applyPrivateTxBucket: async (json) => {
      const wallet = w();
      if (!wallet.applyPrivateTxBucket) throw new Error("WASM needs a private-tx-bucket upgrade");
      return wallet.applyPrivateTxBucket(json);
    },
    unverifiedTransparentHeights: async () => {
      const wallet = w();
      if (!wallet.unverifiedTransparentHeights) return [];
      return JSON.parse(wallet.unverifiedTransparentHeights()) as number[];
    },
    verifyTransparentCompactBucket: async (blob, trustedEndHashHex) => {
      const wallet = w();
      if (!wallet.verifyTransparentCompactBucket) throw new Error("WASM needs a transparent-verify upgrade");
      return wallet.verifyTransparentCompactBucket(blob, trustedEndHashHex);
    },
    supportsPrivateTransparentCheckpoints: async () => typeof w().privateTransparentSnapshot === "function",
    privateTransparentSnapshot: async (checkpointId, binary) => {
      const wallet = w();
      if (!wallet.privateTransparentSnapshot) throw new Error("WASM needs a transactional transparent PIR upgrade");
      if (binary && !wallet.toBinarySnapshot) throw new Error("WASM needs binary snapshot support");
      const candidate: unknown = wallet.privateTransparentSnapshot(checkpointId, binary);
      if (!Array.isArray(candidate) || candidate.length !== 2 || !(candidate[0] instanceof Uint8Array) || typeof candidate[1] !== "string")
        throw new Error("transparent_pir_engine_invalid");
      return { bytes: candidate[0].slice(), previewJson: candidate[1] };
    },
    privateTransparent: async (operation, bytes) => {
      const wallet = w();
      if (!wallet.privateTransparent) throw new Error("WASM needs a transparent PIR upgrade");
      return wallet.privateTransparent(operation, bytes);
    },
    privateEnhance: async (operation, bytes, time) => {
      const wallet = w();
      if (!wallet.privateEnhance) throw new Error("WASM needs an Enhance v9 upgrade");
      return wallet.privateEnhance(operation, bytes, time);
    },
    memoEnhancementTxids: async (limit) => {
      const cur = w();
      return cur.memoEnhancementTxids ? JSON.parse(cur.memoEnhancementTxids(limit)) as string[] : null;
    },
    rewindTo: async (height) => w().rewindTo?.(height) ?? 0,
    setDeferLargeOutputs: async (enabled) => { w().setDeferLargeOutputs?.(enabled); },
    decryptDeferred: async (limit) => w().decryptDeferred?.(limit) ?? 0,
    deferredOutputCount: async () => w().deferredOutputCount?.() ?? 0,
    rewindToChecked: async (height) => {
      if (!Number.isInteger(height) || height < 0 || height > 0xffffffff) throw new Error("invalid rewind height");
      const cur = w();
      if (typeof cur.rewindToChecked !== "function") throw new Error("this wasm build cannot verify a rewind checkpoint");
      return cur.rewindToChecked(height);
    },
    rescanFrom: async (birthday) => {
      const cur = w();
      if (!cur.rescanFrom) throw new Error("this wasm build cannot rescan an earlier birthday");
      cur.rescanFrom(birthday);
    },
    resetScan: async () => {
      const cur = w();
      if (typeof cur.resetScan !== "function") throw new Error("this wasm build cannot reset scan");
      cur.resetScan();
    },
    recomputePools: async (onTick) => {
      try {
        const cur = w();
        if (typeof cur.recomputePoolsWithTick === "function") {
          cur.recomputePoolsWithTick((hashed, total, message) => {
            onTick?.({ hashed, total, message });
          });
        } else {
          cur.recomputePools?.();
        }
      } catch (e) {
        throw new Error(formatScanWorkerError(e instanceof Error ? e.message : String(e)));
      }
    },
    refreshHistory: async () => {
      const cur = w();
      if (typeof cur.refreshHistory === "function") cur.refreshHistory();
      else cur.recomputePools?.();
    },
    historyTotalsStale: async () => {
      const cur = w();
      return typeof cur.historyTotalsStale === "function" && cur.historyTotalsStale() === true;
    },
    nextUnifiedAddress: async () => {
      w().nextUnifiedAddress();
    },
    nextTransparentAddress: async () => {
      const cur = w();
      if (typeof cur.nextTransparentAddress !== "function") throw new Error("this wasm build cannot rotate transparent addresses");
      return cur.nextTransparentAddress();
    },
    attachSeed: async (mnemonic) => {
      const cur = w();
      if (typeof cur.attachSeed !== "function") throw new Error("attachSeed missing");
      cur.attachSeed(mnemonic);
    },
    balanceWithConfirmations: async (minConfirmations) => {
      minimumConfirmations(minConfirmations);
      const cur = w();
      if (typeof cur.balanceWithConfirmations !== "function") throw new Error("this wasm build cannot enforce confirmation policies");
      return cur.balanceWithConfirmations(minConfirmations);
    },
    estimateFee: async (to, amountZec, memo, minConfirmations) => {
      minimumConfirmations(minConfirmations);
      const cur = w();
      if (minConfirmations !== undefined && typeof cur.balanceWithConfirmations !== "function") throw new Error("this wasm build cannot enforce confirmation policies");
      if (typeof cur.estimateFee !== "function") throw new Error("this wasm build cannot estimate fees");
      return cur.estimateFee(to, amountZec, memo, minConfirmations);
    },
    supportsTransparentSend: async () => typeof w().estimateTransparentFee === "function" && typeof w().proveTransparentSend === "function",
    supportsTexSend: async () => typeof w().estimateTexFee === "function" && typeof w().proveTexSend === "function",
    estimateTransparentFee: async (to, amountZec) => {
      const cur = w();
      if (typeof cur.estimateTransparentFee !== "function") throw new Error("this wasm build cannot estimate transparent swap outputs");
      return cur.estimateTransparentFee(to, amountZec);
    },
    estimateTexFee: async (to, amountZec) => {
      const cur = w();
      if (typeof cur.estimateTexFee !== "function") throw new Error("this wasm build cannot estimate ZIP-320 TEX fees");
      return cur.estimateTexFee(to, amountZec);
    },
    maxSend: async (to) => {
      const cur = w();
      if (typeof cur.maxSend !== "function") throw new Error("this wasm build cannot estimate max send");
      return cur.maxSend(to);
    },
    estimateFeeTransparentFunded: async (to, amountZec, memo) => {
      const cur = w();
      if (typeof cur.estimateFeeTransparentFunded !== "function") throw new Error("this wasm build cannot estimate transparent-funded sends");
      return cur.estimateFeeTransparentFunded(to, amountZec, memo);
    },
    maxSendTransparentFunded: async (to) => {
      const cur = w();
      if (typeof cur.maxSendTransparentFunded !== "function") throw new Error("this wasm build cannot estimate max transparent-funded send");
      return cur.maxSendTransparentFunded(to);
    },
    pqReceiver: async (mnemonic, targetHeight) => {
      const cur = w();
      if (typeof cur.pqReceiver !== "function") throw new Error("this wasm build has no PQ transparent support");
      return cur.pqReceiver(mnemonic, targetHeight);
    },
    pqWatch: async (commitmentHex) => {
      const cur = w();
      if (typeof cur.pqWatch !== "function") throw new Error("this wasm build has no PQ transparent support");
      return cur.pqWatch(commitmentHex);
    },
    applyPqBlocks: async (blob) => {
      const cur = w();
      if (typeof cur.applyPqBlocks !== "function") throw new Error("this wasm build has no PQ transparent support");
      return cur.applyPqBlocks(blob);
    },
    pqCoins: async (commitmentHex) => {
      const cur = w();
      if (typeof cur.pqCoins !== "function") throw new Error("this wasm build has no PQ transparent support");
      return cur.pqCoins(commitmentHex);
    },
    pqQuote: async (mnemonic, to, amountZat, targetHeight) => {
      const cur = w();
      if (typeof cur.pqQuote !== "function") throw new Error("this wasm build has no PQ transparent support");
      return cur.pqQuote(mnemonic, to, amountZat, targetHeight);
    },
    pqSign: async (mnemonic, to, amountZat, targetHeight) => {
      const cur = w();
      if (typeof cur.pqSign !== "function") throw new Error("this wasm build has no PQ transparent support");
      return cur.pqSign(mnemonic, to, amountZat, targetHeight);
    },
    pqShieldedQuote: async (mnemonic, to, amountZat, targetHeight) => {
      const cur = w();
      if (typeof cur.pqShieldedQuote !== "function") throw new Error("this wasm build cannot quote shielded-input PQ payments");
      return cur.pqShieldedQuote(mnemonic, to, amountZat, targetHeight);
    },
    pqShieldedSign: async (mnemonic, to, amountZat, targetHeight) => {
      const cur = w();
      if (typeof cur.pqShieldedSign !== "function") throw new Error("this wasm build cannot sign shielded-input PQ payments");
      return cur.pqShieldedSign(mnemonic, to, amountZat, targetHeight);
    },
    pqTransparentFundedQuote: async (to, amountZat, targetHeight) => {
      const cur = w();
      if (typeof cur.pqTransparentFundedQuote !== "function") throw new Error("this wasm build cannot fund PQ payments from transparent coins");
      return cur.pqTransparentFundedQuote(to, amountZat, targetHeight);
    },
    pqTransparentFundedSign: async (mnemonic, to, amountZat, targetHeight) => {
      const cur = w();
      if (typeof cur.pqTransparentFundedSign !== "function") throw new Error("this wasm build cannot fund PQ payments from transparent coins");
      return cur.pqTransparentFundedSign(mnemonic, to, amountZat, targetHeight);
    },
    snapshotJson: async (server, summaryOnly) => {
      const cur = w();
      return (summaryOnly ? cur.summaryJson?.(server) : undefined) ?? cur.snapshotJson(server);
    },
    toSnapshot: async () => w().toSnapshot(),
    persistenceSnapshot: async (binary) => {
      const cur = w();
      // No await between serialization and preview: both describe one wallet state.
      if (binary && !cur.toBinarySnapshot) throw new Error("WASM needs binary snapshot support");
      const bytes = binary ? cur.toBinarySnapshot!() : cur.toSnapshot();
      return { bytes, previewJson: cur.summaryJson?.("") ?? cur.snapshotJson("") };
    },
    history: async (limit) => w().history(limit),
    historyQuery: async (limit, status, txid) => {
      const cur = w();
      if (typeof cur.historyQuery !== "function") throw new Error("this wasm build cannot query complete transaction history");
      return cur.historyQuery(limit, status, txid);
    },
    abandon: async (txid) => {
      const cur = w();
      if (typeof cur.abandonExpired !== "function") throw new Error("this wasm build cannot remove an expired payment");
      return cur.abandonExpired(txid);
    },
    paymentInputs: async (txid) => {
      const cur = w();
      if (typeof cur.paymentInputs !== "function") throw new Error(NO_INPUTS);
      return cur.paymentInputs(txid);
    },
    inputsSpent: async (namesJson) => {
      const cur = w();
      if (typeof cur.inputsSpent !== "function") throw new Error(NO_INPUTS);
      return cur.inputsSpent(namesJson);
    },
    receivedAt: async (address, minConfirmations) => {
      const cur = w();
      if (typeof cur.receivedAt !== "function") throw new Error(NO_INPUTS);
      return cur.receivedAt(address, minConfirmations);
    },
    pendingRawTxs: async () => parseRawTxs(w().pendingRawTxs?.()),
    pendingSubmissions: async () => parsePendingSubmissions(w().pendingSubmissions?.()),
    scannedHeight: async () => w().scannedHeight(),
    birthday: async () => w().birthday(),
    nextHeight: async () => w().nextHeight(),
    treesReady: async () => !!w().treesReady?.(),
    sinsemillaLive: async () => !!w().sinsemillaLive?.(),
    subtreeRootCounts: async () => {
      const cur = w();
      if (typeof cur.subtreeRootCount !== "function") return null;
      return {
        sapling: cur.subtreeRootCount("sapling"),
        orchard: cur.subtreeRootCount("orchard"),
        ironwood: cur.subtreeRootCount("ironwood"),
      };
    },
    subtreeRootsStart: async () => {
      const cur = w();
      if (typeof cur.subtreeRootsStart !== "function") return null;
      return {
        sapling: cur.subtreeRootsStart("sapling"),
        orchard: cur.subtreeRootsStart("orchard"),
        ironwood: cur.subtreeRootsStart("ironwood"),
      };
    },
    transparentAddress: async () => w().transparentAddress(),
    transparentScanScope: async () => {
      const wallet = w();
      if (typeof wallet.transparentScanScope !== "function") throw new Error("this wasm build cannot report the transparent scan scope");
      // Keep the wallet as the receiver. An unbound call rejects in the browser,
      // and the sync controller then treats every scope as the external address.
      return wallet.transparentScanScope();
    },
    forget: async () => {
      current?.free?.();
      current = null;
    },
  });
}

export function canUseScanWorker(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof document !== "undefined"
  );
}

let worker: Worker | null = null;
let workerRuntime: ScanRuntime | null = null;
let seq = 1;
let rpcGen = 0;
let inflight = 0;
let rpcTail: Promise<void> = Promise.resolve();
let attachTail: Promise<boolean> = Promise.resolve(false);
let spawnWorker: (() => Worker) | null = null;
let lastOpts: { threads: number; preferMulticore: boolean; wasmBasePath?: string } | null = null;
let currentOp = "";
let failedWorker = false;
let removeWorkerListeners: (() => void) | null = null;
const runtimeListeners = new Set<() => void>();
export function observeScanRuntime(handler: () => void): () => void {
  runtimeListeners.add(handler);
  return () => { runtimeListeners.delete(handler); };
}
function runtimeChanged(): void {
  for (const handler of runtimeListeners) {
    try { handler(); } catch { console.warn("runtime event handler"); }
  }
}

const RESTART_FOR = new Set(["applyBlob", "fromSnapshot", "create", "fromUfvk", "fromHardware"]);
let attaching: Promise<(ScanRuntime & { scanWorker: true }) | null> | null = null;

export function isTreeConflictError(msg: string): boolean {
  return /selective-scan (insert_tree|tree conflict)|Inserted root conflicts|Wipe scan & resync/i.test(
    msg,
  );
}

export function treeConflictUserMessage(raw: string): string {
  const msg = raw.trim();
  if (!isTreeConflictError(msg)) return msg;
  if (/Wipe scan & resync/i.test(msg)) return msg;
  return `${msg} Wipe scan & resync (or rewind to last good mark). Do not keep scanning or send until trees rebuild.`;
}

function formatScanWorkerError(raw: unknown): string {
  return treeConflictUserMessage(typeof raw === "string" ? raw : String(raw));
}

type PendingRpc = {
  finish: (fn: () => void) => void;
  reject: (error: Error) => void;
};
const pending = new Map<number, PendingRpc>();

function abortAll(reason: string): void {
  const err = new Error(reason);
  for (const p of [...pending.values()]) {
    p.finish(() => p.reject(err));
  }
  pending.clear();
}

function dispatchRpc(
  op: string,
  payload: Record<string, unknown>,
  transfer: Transferable[] | undefined,
  timeoutMs: number,
  onProgress?: (p: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  const w = worker;
  if (!w) return Promise.reject(new Error("no scan worker"));
  const generation = rpcGen;
  const id = seq++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      pending.delete(id);
      w.removeEventListener("message", onMsg);
      if (timer) clearTimeout(timer);
      fn();
    };
    const onMsg = (ev: MessageEvent) => {
      if (ev.data?.id !== id) return;
      if (ev.data?.progress) {
        onProgress?.(ev.data as Record<string, unknown>);
        return;
      }
      if (ev.data.error) finish(() => reject(new Error(formatScanWorkerError(ev.data.error))));
      else finish(() => resolve(ev.data as Record<string, unknown>));
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (w === worker && generation === rpcGen) {
              retireScanWorker(`scan worker ${op} timed out after ${timeoutMs}ms`, true);
            }
          }, timeoutMs)
        : undefined;
    pending.set(id, { finish, reject });
    w.addEventListener("message", onMsg);
    try {
      if (transfer?.length) w.postMessage({ id, op, ...payload }, transfer);
      else w.postMessage({ id, op, ...payload });
    } catch (e) {
      if (w === worker && generation === rpcGen) {
        retireScanWorker(e instanceof Error ? e.message : String(e), true);
      } else finish(() => reject(e));
    }
  });
}

function rpc(
  op: string,
  payload: Record<string, unknown> = {},
  transfer?: Transferable[],
  timeoutMs = 60_000,
  onProgress?: (p: Record<string, unknown>) => void,
): Promise<Record<string, unknown>> {
  const g = rpcGen;
  inflight++;
  const run = () => {
    if (g !== rpcGen) return Promise.reject(new Error("scan worker restarted"));
    currentOp = op;
    return dispatchRpc(op, payload, transfer, timeoutMs, onProgress).finally(() => {
      if (g === rpcGen && currentOp === op) currentOp = "";
    });
  };
  const p = rpcTail.then(run, run);
  rpcTail = p.then(
    () => {},
    () => {},
  );
  void p.catch(() => {});
  const settled = () => {
    if (g === rpcGen) inflight = Math.max(0, inflight - 1);
  };
  void p.then(settled, settled);
  return p;
}

export function scanWorkerBusy(): boolean {
  return inflight > 0;
}

/** Retire exactly this worker generation, rejecting queued and active RPCs. */
function retireScanWorker(reason = "scan worker restarted", failed = false): void {
  removeWorkerListeners?.();
  removeWorkerListeners = null;
  failedWorker = failed;
  rpcGen += 1;
  inflight = 0;
  currentOp = "";
  abortAll(reason);
  rpcTail = Promise.resolve();
  try { worker?.terminate(); } catch { /* already stopped */ }
  worker = null;
  workerRuntime = null;
  attaching = null;
  attachTail = Promise.resolve(false);
  seq = 1;
  runtimeChanged();
}

/** A failed generation can be recovered by a later explicit saved-wallet load. */
export function scanWorkerFailed(): boolean { return failedWorker; }

/** Reuse pending initialization; never replace another caller's healthy worker. */
export function recoverScanWorker(): Promise<(ScanRuntime & { scanWorker: true }) | null> {
  if (workerRuntime) return Promise.resolve({ ...workerRuntime, scanWorker: true });
  if (attaching) return attaching;
  if (!failedWorker || !spawnWorker || !lastOpts) return Promise.resolve(null);
  return attachScanWorker(spawnWorker(), lastOpts, spawnWorker);
}

/** Kill the worker (cancels applyBlob). Next attach/restart loads wasm again. */
export async function restartScanWorker(
  spawn?: () => Worker,
): Promise<(ScanRuntime & { scanWorker: true }) | null> {
  const make = spawn ?? spawnWorker;
  retireScanWorker();
  if (!make || !lastOpts) return null;
  spawnWorker = make;
  return attachScanWorker(make(), lastOpts, make);
}

/**
 * Drop the in-memory wallet before create/restore. If a snapshot load or compact-block
 * apply is running, terminate — those ops cannot be cancelled and would eat the create timeout.
 */
export async function prepareScanWorkerForNewWallet(spawn?: () => Worker): Promise<void> {
  if (!worker) return;
  const original = worker;
  const generation = rpcGen;
  const current = () => original === worker && generation === rpcGen;
  if (inflight > 0 && RESTART_FOR.has(currentOp)) {
    await restartScanWorker(spawn);
    return;
  }
  if (inflight > 0) {
    try {
      await rpcTail;
    } catch {
      /* worker going idle */
    }
  }
  if (!current()) throw new Error("scan worker restarted");
  try {
    await rpc("forget", {}, undefined, 8_000);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!current() || /scan worker restarted/i.test(msg)) throw e;
    await restartScanWorker(spawn);
  }
}

export async function attachScanWorker(
  spawned: Worker,
  opts: {
    threads: number;
    preferMulticore: boolean;
    wasmBasePath?: string;
    regtestNu63Height?: number;
    regtestNu7Height?: number;
    regtestNu8Height?: number;
  },
  spawn?: () => Worker,
): Promise<(ScanRuntime & { scanWorker: true }) | null> {
  if (worker && workerRuntime) {
    try {
      if (spawned !== worker) spawned.terminate();
    } catch {
      /* already have one */
    }
    return { ...workerRuntime, scanWorker: true };
  }
  if (worker && attaching) {
    if (spawned !== worker) spawned.terminate();
    return attaching;
  }
  lastOpts = { ...opts };
  if (spawn) spawnWorker = spawn;
  const work = attachScanWorkerInner(spawned, opts);
  attaching = work;
  const release = () => { if (attaching === work) attaching = null; };
  void work.then(release, release);
  attachTail = work.then(
    (wr) => !!wr,
    () => false,
  );
  return work;
}

async function attachScanWorkerInner(
  spawned: Worker,
  opts: {
    threads: number;
    preferMulticore: boolean;
    wasmBasePath?: string;
    regtestNu63Height?: number;
    regtestNu7Height?: number;
    regtestNu8Height?: number;
  },
): Promise<(ScanRuntime & { scanWorker: true }) | null> {
  worker = spawned;
  failedWorker = false;
  const generation = rpcGen;
  const current = () => worker === spawned && generation === rpcGen;
  const failCurrent = (reason: string) => {
    if (!current()) return;
    retireScanWorker(reason, true);
    if (worker !== null) return;
    reportEngineProgress({ component: "scanner", phase: "fallback" });
    // An observer may start a successor; never announce readiness for it.
    if (worker === null) reportEngineProgress({ component: "scanner", phase: "ready" });
  };
  const onFailure = () => {
    failCurrent(`scan worker ${currentOp || "idle"} failed`);
  };
  spawned.addEventListener("error", onFailure);
  spawned.addEventListener("messageerror", onFailure);
  removeWorkerListeners = () => {
    spawned.removeEventListener("error", onFailure);
    spawned.removeEventListener("messageerror", onFailure);
  };
  // Publish attachTail before calling observers that can retire this generation.
  await Promise.resolve();
  if (!current()) return null;
  runtimeChanged();
  if (!current()) return null;
  reportEngineProgress({ component: "scanner", phase: "initialize" });
  if (!current()) return null;
  try {
    const data = await rpc(
      "init",
      {
        preferMulticore: opts.preferMulticore,
        threads: opts.threads,
        wasmBasePath: opts.wasmBasePath,
        ...(opts.regtestNu63Height ? { regtestNu63Height: opts.regtestNu63Height } : {}),
        ...(opts.regtestNu7Height ? { regtestNu7Height: opts.regtestNu7Height } : {}),
        ...(opts.regtestNu8Height ? { regtestNu8Height: opts.regtestNu8Height } : {}),
      },
      undefined,
      90_000,
      (data) => {
        if (!current()) return;
        const phase = data.phase;
        if (phase !== "download" && phase !== "verify" && phase !== "initialize" && phase !== "fallback") return;
        reportEngineProgress({ component: "scanner", phase,
          ...(typeof data.loadedBytes === "number" && Number.isSafeInteger(data.loadedBytes) && data.loadedBytes >= 0 ? { loadedBytes: data.loadedBytes } : {}),
          ...(typeof data.totalBytes === "number" && Number.isSafeInteger(data.totalBytes) && data.totalBytes > 0 ? { totalBytes: data.totalBytes } : {}) });
      },
    );
    if (!current()) return null;
    workerRuntime = {
      mode: data.mode === "multi-thread" ? "multi-thread" : "single-thread",
      threads: Number(data.threads) || 1,
      sharedArrayBuffer: !!data.sharedArrayBuffer,
      crossOriginIsolated: !!data.crossOriginIsolated,
      orchardCircuit: !!data.orchardCircuit,
      simd: !!data.simd,
      scanWorker: true,
    };
    runtimeChanged();
    if (!current()) return null;
    reportEngineProgress({ component: "scanner", phase: "ready" });
    return { ...workerRuntime, scanWorker: true };
  } catch {
    if (current()) console.warn("scan worker failed; apply stays on this thread");
    failCurrent("scan worker init failed");
    return null;
  }
}

export function scanWorkerReady(): boolean {
  return !!workerRuntime;
}

/** Includes a worker whose initialization is still pending. */
export function scanWorkerPresent(): boolean { return worker !== null; }

/** Resolves when the in-flight scan-worker init finishes (or immediately if none). */
export function scanWorkerStarting(): Promise<boolean> {
  if (workerRuntime) return Promise.resolve(true);
  return attachTail;
}

export function scanWorkerRuntime(): ScanRuntime | null {
  return workerRuntime;
}

let sessionWorker: Worker | null = null;
let sessionGeneration = -1;
let cachedWorkerSession: ScanSession | null = null;

export function workerScanSession(): ScanSession | null {
  if (!worker || !workerRuntime) return null;
  if (sessionWorker === worker && sessionGeneration === rpcGen && cachedWorkerSession) return cachedWorkerSession;
  sessionWorker = worker;
  sessionGeneration = rpcGen;
  const ownedWorker = worker;
  const generation = rpcGen;
  const current = () => ownedWorker === worker && generation === rpcGen;
  const sessionRpc = (...args: Parameters<typeof rpc>) => current()
    ? rpc(...args) : Promise.reject(new Error("scan worker restarted"));
  const multicore = workerRuntime.mode === "multi-thread";
  // Mirror of the worker's held phrase. Every request that can change it
  // clears this first; only a reply can set it, and only when no drop or
  // wallet replacement was requested after the call that produced it.
  let seedHeld = false;
  let seedChanges = 0;
  const clearSeed = () => { seedChanges++; seedHeld = false; return seedChanges; };
  const settleSeed = (change: number, held: unknown) => {
    if (change === seedChanges) seedHeld = held === true;
  };
  // Locks and holds, counted when they reach this host (past any revision
  // gate). A hold checks the lock count it captured before it waited, then
  // posts in the same tick: a lock after that point queues its drop behind it.
  let lockEpoch = 0;
  let holds = 0;
  const parseProof = (data: Record<string, unknown>) => ({
    hex: String(data.hex ?? ""),
    ...(typeof data.txid === "string" ? { txid: data.txid } : {}),
    ...(Array.isArray(data.steps) ? { steps: data.steps as Array<{ txid: string; hex: string }> } : {}),
  });
  return cachedWorkerSession = trackScanRevision({
    kind: "worker",
    create: async (network, mnemonic, birthday, accountIndex) => {
      clearSeed();
      await sessionRpc("create", { network, mnemonic, birthday, accountIndex }, undefined, 90_000);
    },
    fromUfvk: async (network, ufvk, birthday, accountIndex) => {
      clearSeed();
      await sessionRpc("fromUfvk", { network, ufvk, birthday, accountIndex }, undefined, 90_000);
    },
    fromHardware: async (network, account, birthday) => {
      clearSeed();
      await sessionRpc("fromHardware", { network, birthday, ...account }, undefined, 90_000);
    },
    hardware: async (action, args = {}) => {
      const transfer: Transferable[] = [];
      const own = (b?: Uint8Array) => {
        if (!b) return undefined;
        const copy = b.slice();
        transfer.push(copy.buffer);
        return copy.buffer;
      };
      const { pczt, signed, ...rest } = args;
      // Proving can take a while; the rest are quick.
      const data = await sessionRpc(
        "hardware",
        { action, ...rest, pczt: own(pczt), signed: own(signed) },
        transfer,
        action === "prove" ? 600_000 : 60_000,
      );
      const buf = data.bytes as ArrayBuffer | Uint8Array | undefined;
      return {
        ...(buf ? { bytes: buf instanceof Uint8Array ? buf : new Uint8Array(buf) } : {}),
        ...(typeof data.json === "string" ? { json: data.json } : {}),
        ...(typeof data.n === "number" ? { n: data.n } : {}),
      };
    },
    fromSnapshot: async (bytes, options) => {
      const copy =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes
          : bytes.slice();
      const change = clearSeed();
      // Transfer the IDB buffer — do not clone 60MB again. A timeout retires
      // this worker; only a later explicit wallet load may restore saved bytes.
      const data = await sessionRpc("fromSnapshot", { snapshot: copy.buffer, ...(options?.keepSeed ? { keepSeed: true } : {}) },
        [copy.buffer], 180_000);
      settleSeed(change, data.seedHeld);
    },
    applyBlob: async (blob, transparent = false, scanContinues = false) => {
      const buf =
        blob.byteOffset === 0 && blob.byteLength === blob.buffer.byteLength
          ? blob.buffer
          : blob.slice().buffer;
      const data = await sessionRpc("applyBlob", { blob: buf, transparent, scanContinues }, [buf], 0);
      return {
        notesFound: Number(data.notesFound) || 0,
        spendsFound: Number(data.spendsFound) || 0,
        scanned: Number(data.scanned) || 0,
      };
    },
    applyTreeState: async (json) => {
      await sessionRpc("applyTreeState", { json });
    },
    applySubtreeRoots: async (protocol, json) => {
      const data = await sessionRpc("applySubtreeRoots", { protocol, json }, undefined, 180_000);
      return Number(data.n) || 0;
    },
    applyUtxos: async (json) => {
      const data = await sessionRpc("applyUtxos", { json });
      return Number(data.n) || 0;
    },
    applyMempool: async (json) => {
      const data = await sessionRpc("applyMempool", { json });
      return Number(data.n) || 0;
    },
    supportsTransparentBlocks: async () => (await sessionRpc("meta")).transparentCompact === true,
    applyTransparentBlocks: async (blob) => {
      const buf = blob.slice().buffer as ArrayBuffer;
      return Number((await sessionRpc("applyTransparentBlocks", { blob: buf }, [buf], 0)).n) || 0;
    },
    applySharedMemos: async (json) => {
      return Number((await sessionRpc("applySharedMemos", { json }, undefined, 180_000)).n) || 0;
    },
    applyPrivateTxBucket: async (json) => {
      return Number((await sessionRpc("applyPrivateTxBucket", { json }, undefined, 180_000)).n) || 0;
    },
    unverifiedTransparentHeights: async () => {
      const data = await sessionRpc("unverifiedTransparentHeights");
      return data.json ? JSON.parse(String(data.json)) as number[] : [];
    },
    verifyTransparentCompactBucket: async (blob, trustedEndHashHex) => {
      const buf = blob.slice().buffer as ArrayBuffer;
      return Number((await sessionRpc("verifyTransparentCompactBucket", { blob: buf, ...(trustedEndHashHex ? { trustedEndHashHex } : {}) }, [buf], 180_000)).n) || 0;
    },
    supportsPrivateTransparentCheckpoints: async () => (await sessionRpc("meta")).transparentPirCheckpoint === true,
    privateTransparentSnapshot: async (checkpointId, binary) => {
      const data = await sessionRpc("privateTransparentSnapshot", { checkpointId, ...(binary ? { binarySnapshot: true } : {}) }, undefined, 180_000);
      if (!(data.snapshot instanceof ArrayBuffer) || typeof data.json !== "string") throw new Error("transparent_pir_engine_invalid");
      return { bytes: new Uint8Array(data.snapshot), previewJson: data.json };
    },
    privateTransparent: async (operation, bytes) => {
      const buf = bytes.slice().buffer;
      const data = await sessionRpc("privateTransparent", { transparentOperation: operation, blob: buf }, [buf], 180_000);
      if (!(data.blob instanceof ArrayBuffer)) throw new Error("transparent_pir_engine_invalid");
      return new Uint8Array(data.blob);
    },
    privateEnhance: async (operation, bytes, time) => {
      const buf = bytes.slice().buffer as ArrayBuffer;
      const data = await sessionRpc("privateEnhance", { operation, blob: buf, time }, [buf], 180_000);
      if (!(data.blob instanceof ArrayBuffer)) throw new Error("enhance_engine_invalid");
      return new Uint8Array(data.blob);
    },
    enhanceRawTx: async (hex) => {
      const data = await sessionRpc("enhanceRawTx", { hex });
      return Number(data.n) || 0;
    },
    memoEnhancementTxids: async (limit) => {
      const data = await sessionRpc("memoEnhancementTxids", { limit });
      return data.json == null ? null : JSON.parse(String(data.json)) as string[];
    },
    rewindTo: async (height) => {
      const data = await sessionRpc("rewindTo", { height });
      return Number(data.height) || 0;
    },
    setDeferLargeOutputs: async (enabled) => { await sessionRpc("setDeferLargeOutputs", { enabled }); },
    decryptDeferred: async (limit) => {
      const data = await sessionRpc("decryptDeferred", { limit });
      const found = Number(data.found);
      if (!Number.isInteger(found) || found < 0) throw new Error("invalid deferred decrypt result");
      return found;
    },
    deferredOutputCount: async () => {
      const data = await sessionRpc("deferredOutputCount");
      // A worker that does not report a count has nothing queued. A present
      // value that is not a count is a broken engine, not an empty queue.
      if (data.count == null) return 0;
      const count = Number(data.count);
      if (!Number.isInteger(count) || count < 0) throw new Error("invalid deferred output count");
      return count;
    },
    rewindToChecked: async (height) => {
      if (!Number.isInteger(height) || height < 0 || height > 0xffffffff) throw new Error("invalid rewind height");
      const data = await sessionRpc("rewindToChecked", { height });
      if (!Number.isInteger(data.height) || Number(data.height) < 0 || Number(data.height) > height) throw new Error("invalid rewind result");
      return Number(data.height);
    },
    rescanFrom: async (birthday) => { await sessionRpc("rescanFrom", { birthday }); },
    resetScan: async () => {
      await sessionRpc("resetScan");
    },
    recomputePools: async (onTick) => {
      await sessionRpc("recomputePools", {}, undefined, 600_000, (p) => {
        onTick?.({
          hashed: Number(p.hashed) || 0,
          total: Number(p.total) || 0,
          message: String(p.message ?? ""),
        });
      });
    },
    refreshHistory: async () => {
      await sessionRpc("refreshHistory");
    },
    historyTotalsStale: async () => {
      const data = await sessionRpc("historyTotalsStale");
      return data.stale === true;
    },
    nextUnifiedAddress: async () => {
      await sessionRpc("nextUnifiedAddress");
    },
    nextTransparentAddress: async () => {
      const data = await sessionRpc("nextTransparentAddress");
      return String(data.address ?? "");
    },
    attachSeed: async (mnemonic) => {
      await sessionRpc("attachSeed", { mnemonic });
    },
    balanceWithConfirmations: async (minConfirmations) => {
      minimumConfirmations(minConfirmations);
      const data = await sessionRpc("balanceWithConfirmations", { minConfirmations });
      return String(data.json ?? "{}");
    },
    estimateFee: async (to, amountZec, memo, minConfirmations) => {
      minimumConfirmations(minConfirmations);
      const data = await sessionRpc("estimateFee", { to, amountZec, memo, minConfirmations });
      return String(data.json ?? "{}");
    },
    supportsTransparentSend: async () => !!(await sessionRpc("supportsTransparentSend")).supported,
    supportsTexSend: async () => !!(await sessionRpc("supportsTexSend")).supported,
    estimateTransparentFee: async (to, amountZec) => {
      const data = await sessionRpc("estimateTransparentFee", { to, amountZec });
      return String(data.json ?? "{}");
    },
    estimateTexFee: async (to, amountZec) => {
      const data = await sessionRpc("estimateTexFee", { to, amountZec });
      return String(data.json ?? "{}");
    },
    maxSend: async (to) => {
      const data = await sessionRpc("maxSend", { to });
      return String(data.json ?? "{}");
    },
    estimateFeeTransparentFunded: async (to, amountZec, memo) => {
      const data = await sessionRpc("estimateFeeTransparentFunded", { to, amountZec, memo });
      return String(data.json ?? data.data ?? "");
    },
    maxSendTransparentFunded: async (to) => {
      const data = await sessionRpc("maxSendTransparentFunded", { to });
      return String(data.json ?? "{}");
    },
    pqReceiver: async (mnemonic, targetHeight) => {
      const data = await sessionRpc("pqReceiver", { mnemonic, targetHeight });
      return String(data.json ?? "{}");
    },
    pqWatch: async (commitmentHex) => Number((await sessionRpc("pqWatch", { commitmentHex })).n),
    applyPqBlocks: async (blob) => {
      const buf = blob.slice().buffer as ArrayBuffer;
      return Number((await sessionRpc("applyPqBlocks", { blob: buf }, [buf], 0)).n);
    },
    pqCoins: async (commitmentHex) => String((await sessionRpc("pqCoins", { commitmentHex })).json),
    pqQuote: async (mnemonic, to, amountZat, targetHeight) => {
      const data = await sessionRpc("pqQuote", { mnemonic, to, amountZat, targetHeight });
      return String(data.json ?? "{}");
    },
    pqShieldedQuote: async (mnemonic, to, amountZat, targetHeight) => {
      const data = await sessionRpc("pqShieldedQuote", { mnemonic, to, amountZat, targetHeight });
      return String(data.data ?? data.json ?? "");
    },
    pqShieldedSign: async (mnemonic, to, amountZat, targetHeight) => {
      const data = await sessionRpc("pqShieldedSign", { mnemonic, to, amountZat, targetHeight });
      return String(data.data ?? data.json ?? "");
    },
    pqTransparentFundedQuote: async (to, amountZat, targetHeight) => {
      const data = await sessionRpc("pqTransparentFundedQuote", { to, amountZat, targetHeight });
      return String(data.json ?? "");
    },
    pqTransparentFundedSign: async (mnemonic, to, amountZat, targetHeight) => {
      const data = await sessionRpc("pqTransparentFundedSign", { mnemonic, to, amountZat, targetHeight });
      return String(data.json ?? "");
    },
    pqSign: async (mnemonic, to, amountZat, targetHeight) => {
      const data = await sessionRpc("pqSign", { mnemonic, to, amountZat, targetHeight });
      return String(data.json ?? "{}");
    },
    snapshotJson: async (server, summaryOnly) => {
      const data = await sessionRpc("snapshotJson", { server, summaryOnly });
      return String(data.json ?? "{}");
    },
    toSnapshot: async () => {
      const data = await sessionRpc("toSnapshot", {}, undefined, 180_000);
      const buf = data.snapshot as ArrayBuffer | Uint8Array;
      return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    },
    persistenceSnapshot: async (binary) => {
      const data = await sessionRpc("persistenceSnapshot", binary ? { binarySnapshot: true } : {}, undefined, 180_000);
      const buf = data.snapshot as ArrayBuffer | Uint8Array;
      return { bytes: buf instanceof Uint8Array ? buf : new Uint8Array(buf), previewJson: String(data.json) };
    },
    history: async (limit) => {
      const data = await sessionRpc("history", { limit });
      return String(data.json ?? "[]");
    },
    historyQuery: async (limit, status, txid) => {
      const data = await sessionRpc("historyQuery", { limit, status, txid });
      return String(data.json ?? "[]");
    },
    abandon: async (txid) => {
      const data = await sessionRpc("abandon", { txid });
      return data.removed === true;
    },
    paymentInputs: async (txid) => String((await sessionRpc("paymentInputs", { txid })).json),
    inputsSpent: async (json) => String((await sessionRpc("inputsSpent", { json })).json),
    receivedAt: async (address, minConfirmations) =>
      String((await sessionRpc("receivedAt", { address, minConfirmations })).json),
    scannedHeight: async () => {
      const data = await sessionRpc("meta");
      return Number(data.scanned) || 0;
    },
    birthday: async () => {
      const data = await sessionRpc("meta");
      return Number(data.birthday) || 1;
    },
    nextHeight: async () => {
      const data = await sessionRpc("meta");
      return Number(data.nextHeight) || 1;
    },
    pendingRawTxs: async () => parseRawTxs((await sessionRpc("pendingRawTxs")).json),
    pendingSubmissions: async () => parsePendingSubmissions((await sessionRpc("pendingSubmissions")).json),
    treesReady: async () => {
      const data = await sessionRpc("meta");
      return !!data.treesReady;
    },
    sinsemillaLive: async () => {
      const data = await sessionRpc("meta");
      return !!data.sinsemillaLive;
    },
    subtreeRootCounts: async () => {
      const data = await sessionRpc("meta");
      if (!data.hasIncrementalRoots) return null;
      return {
        sapling: Number(data.saplingRoots) || 0,
        orchard: Number(data.orchardRoots) || 0,
        ironwood: Number(data.ironwoodRoots) || 0,
      };
    },
    subtreeRootsStart: async () => {
      const data = await sessionRpc("meta");
      if (!data.hasRootsStart) return null;
      return {
        sapling: Number(data.saplingRootsStart) || 0,
        orchard: Number(data.orchardRootsStart) || 0,
        ironwood: Number(data.ironwoodRootsStart) || 0,
      };
    },
    transparentAddress: async () => {
      const data = await sessionRpc("meta");
      return (data.transparentAddress as string | undefined) || undefined;
    },
    transparentScanScope: async () => {
      const data = await sessionRpc("meta");
      if (typeof data.transparentScope !== "string" || !data.transparentScope.startsWith("ext:")) {
        throw new Error("this wasm build cannot report the transparent scan scope");
      }
      return data.transparentScope;
    },
    forget: async () => {
      lockEpoch++;
      clearSeed();
      await sessionRpc("forget");
    },
    holdSeed: async (mnemonic, options) => {
      if (options?.lockEpoch !== undefined && options.lockEpoch !== lockEpoch) return null;
      const hold = ++holds;
      const change = clearSeed();
      const data = await sessionRpc("holdSeed", { mnemonic });
      settleSeed(change, data.seedHeld);
      return hold;
    },
    dropSeed: async (options) => {
      if (options?.onlyHold !== undefined) {
        if (options.onlyHold !== holds) return;
      } else lockEpoch++;
      clearSeed();
      await sessionRpc("dropSeed", {}, undefined, 0);
    },
    seedEpoch: () => ({ lockEpoch, hold: holds }),
    seedHeld: () => seedHeld && current(),
    proveWithHeldSeed: async (kind, args, options) => {
      // Each-spend: the worker drops its phrase as this proof finishes.
      const dropAfter = options?.dropAfter === true;
      if (dropAfter) clearSeed();
      const data = await sessionRpc("prove", { ...args, kind, heldSeed: true, ...(dropAfter ? { dropSeed: true } : {}) }, undefined, 600_000);
      return parseProof(data);
    },
    warmHeldSeedProvingKey: async () => {
      const data = await sessionRpc("warmProvingKey", {}, undefined, 600_000);
      return { ready: !!data.ready, ms: Number(data.ms) || 0 };
    },
    ...(multicore
      ? {
          prove: async (
            kind: "send" | "sendTransparent" | "sendTransparentFunded" | "sendTex" | "shield",
            mnemonic: string,
            args: { to?: string; amountZec?: string; memo?: string; maxFeeZat?: string; minConfirmations?: number; expiryBlocks?: number; thresholdZat?: number },
          ) => {
            // Same limit as the prove worker; a first send may also build the key.
            const data = await sessionRpc("prove", { kind, mnemonic, ...args }, undefined, 600_000);
            return parseProof(data);
          },
          warmProvingKey: async () => {
            const data = await sessionRpc("warmProvingKey", {}, undefined, 600_000);
            return { ready: !!data.ready, ms: Number(data.ms) || 0 };
          },
        }
      : {}),
  });
}

/** Interrupt only the captured session; never retire a successor's worker. */
export function interruptScanWorkerSession(expected: ScanSession): boolean {
  if (workerScanSession() !== expected) return false;
  retireScanWorker("wallet proof cancelled before broadcast");
  return true;
}

export async function forgetScanWorkerWallet(): Promise<void> {
  retireScanWorker();
}
