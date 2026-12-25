import type { PrivateTransparentOperation } from "./private-transparent";
import type { PrivateEnhanceOperation } from "./private-enhance";
/// Compact-block scan worker — MT/ST wasm lives here so the UI thread stays free.

import { minimumConfirmations } from "./confirmation-policy";
import { allowMissingBuiltWasm, verifyWasmAt } from "./integrity";
import { runHardware, type HardwareAction, type HardwareStatics, type HardwareWalletHandle } from "./hardware-ops";
import type { EngineLoadProgress } from "./engine-progress";
import { createWorkerSeed, proveOnWallet } from "./worker-seed";

type InitMod = {
  default: (args?: unknown) => Promise<unknown>;
  initThreadPool?: (n: number) => Promise<void>;
  threadCount?: () => number;
  warmOrchardProvingKey?: () => boolean;
  orchardProvingKeyReady?: () => boolean;
  setRegtestNu63Height?: (height: number) => void;
  setRegtestNu7Height?: (height: number) => void;
  setRegtestNu8Height?: (height: number) => void;
  WasmWallet: {
    create: (network: string, mnemonic: string, birthday: number, accountIndex: number) => Wallet;
    fromSnapshot: (bytes: Uint8Array) => Wallet;
    fromUfvk?: (network: string, ufvk: string, birthday: number, accountIndex: number) => Wallet;
    fromHardware?: (
      network: string,
      ufvk: string,
      birthday: number,
      device: string,
      seedFingerprint: string,
      accountIndex: number,
    ) => Wallet;
    capabilities: () => string;
  } & HardwareStatics;
};

type Wallet = HardwareWalletHandle & {
  free?: () => void;
  applyCompactBlocksSummary: (blob: Uint8Array) => string;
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
  proveSend?: (mnemonic: string, to: string, amountZec: string, memo?: string, maxFeeZat?: string, minConfirmations?: number, expiryBlocks?: number) => string;
  proveShield?: (mnemonic: string, thresholdZat: number) => string;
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
  unifiedAddress: () => string;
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

type Req = {
  id: number;
  op: string;
  operation?: PrivateEnhanceOperation;
  transparentOperation?: PrivateTransparentOperation;
  checkpointId?: string;
  time?: number;
  preferMulticore?: boolean;
  wasmBasePath?: string;
  threads?: number;
  network?: string;
  mnemonic?: string;
  ufvk?: string;
  birthday?: number;
  accountIndex?: number;
  snapshot?: ArrayBuffer;
  blob?: ArrayBuffer;
  transparent?: boolean;
  scanContinues?: boolean;
  json?: string;
  address?: string;
  protocol?: string;
  hex?: string;
  height?: number;
  server?: string;
  summaryOnly?: boolean;
  limit?: number;
  enabled?: boolean;
  status?: string;
  to?: string;
  amountZec?: string;
  maxFeeZat?: string;
  minConfirmations?: number;
  expiryBlocks?: number;
  memo?: string;
  kind?: "send" | "sendTransparent" | "sendTransparentFunded" | "sendTex" | "shield";
  thresholdZat?: number;
  regtestNu63Height?: number;
  regtestNu7Height?: number;
  regtestNu8Height?: number;
  device?: string;
  seedFingerprint?: string;
  action?: HardwareAction;
  pczt?: ArrayBuffer;
  signed?: ArrayBuffer;
  copy?: "full" | "compact" | "batch";
  appVersion?: string;
  txid?: string;
  trustedEndHashHex?: string;
  binarySnapshot?: boolean;
  /** `seedHome: "session"`: reloading the same wallet; keep the held phrase if it re-verifies. */
  keepSeed?: boolean;
  /** `seedHome: "session"`: prove with the phrase this worker holds. */
  heldSeed?: boolean;
  /** Drop the held phrase once this proof finishes (each-spend unlock policy). */
  dropSeed?: boolean;
  /** PQ transparent operations. */
  targetHeight?: number;
  amountZat?: string;
  commitmentHex?: string;
};

let wasm: InitMod | null = null;
let wallet: Wallet | null = null;
let mode: "single-thread" | "multi-thread" = "single-thread";
/** The recovery phrase for `seedHome: "session"`. Never posted back. */
const seed = createWorkerSeed();

async function loadWasm(preferMulticore: boolean, threads: number, wasmBasePath: string | undefined,
  progress: (progress: Omit<EngineLoadProgress, "component">) => void): Promise<InitMod> {
  const base = wasmBasePath?.replace(/\/+$/, "");
  if (preferMulticore && !base) {
    try {
      const mt = (await import("./generated-mt/z_wasm.js")) as unknown as InitMod;
      const wasmUrl = new URL("./generated-mt/z_wasm_bg.wasm", import.meta.url);
      const bytes = await verifyWasmAt(wasmUrl.href, new URL("./generated-mt/integrity.json", import.meta.url).href, {
        allowMissing: allowMissingBuiltWasm(false),
        onProgress: progress,
      });
      progress({ phase: "initialize" });
      await mt.default({ module_or_path: bytes ?? wasmUrl });
      if (typeof mt.initThreadPool !== "function") throw new Error("multicore wasm is missing initThreadPool");
      await mt.initThreadPool(Math.max(1, threads));
      mode = "multi-thread";
      return mt;
    } catch {
      console.warn("scan worker MT failed; using single-thread");
      progress({ phase: "fallback" });
    }
  }
  const st = (await import("./generated/z_wasm.js")) as unknown as InitMod;
  const wasmUrl = base ? `${base}/z_wasm_bg.wasm` : new URL("./generated/z_wasm_bg.wasm", import.meta.url).href;
  const integrityUrl = base ? `${base}/integrity.json` : new URL("./generated/integrity.json", import.meta.url).href;
  const bytes = await verifyWasmAt(wasmUrl, integrityUrl, { allowMissing: allowMissingBuiltWasm(!!base), onProgress: progress });
  progress({ phase: "initialize" });
  await st.default({ module_or_path: bytes ?? wasmUrl });
  mode = "single-thread";
  return st;
}

function replaceWallet(next: Wallet | null, keepSeed = false): void {
  wallet?.free?.();
  wallet = next;
  // A held phrase belongs to the wallet it was verified against.
  seed.replace(next, keepSeed);
}

function needWallet(): Wallet {
  if (!wallet) throw new Error("no wasm wallet in scan worker");
  return wallet;
}

function needWasm(): InitMod {
  if (!wasm) throw new Error("scan worker not initialized");
  return wasm;
}

function applyBlob(
  buf: ArrayBuffer,
  transparent = false,
  scanContinues = false,
): { notesFound: number; spendsFound: number; scanned: number } {
  const w = needWallet();
  if (transparent && !w.applyTransparentBlocks) throw new Error("WASM needs a public-data upgrade");
  w.setScanContinues?.(scanContinues);
  try {
    const blob = new Uint8Array(buf);
    let notesFound = 0;
    let spendsFound = 0;
    if (typeof w.applyCompactBlocksSummary === "function") {
      const s = JSON.parse(w.applyCompactBlocksSummary(blob)) as {
        notesFound?: number;
        spendsFound?: number;
      };
      notesFound = s.notesFound ?? 0;
      spendsFound = s.spendsFound ?? 0;
    } else {
      const deltas = JSON.parse(w.applyCompactBlocks(blob)) as Array<{
        notesFound?: number;
        spendsFound?: number;
      }>;
      for (const d of deltas) {
        notesFound += d.notesFound ?? 0;
        spendsFound += d.spendsFound ?? 0;
      }
    }
    if (transparent) {
      if (!w.applyTransparentBlocks) throw new Error("WASM needs a public-data upgrade");
      w.applyTransparentBlocks(blob);
    }
    return { notesFound, spendsFound, scanned: w.scannedHeight() };
  } finally {
    w.setScanContinues?.(false);
  }
}

async function handle(msg: Req): Promise<void> {
  const post = self.postMessage.bind(self) as (data: unknown, transfer?: Transferable[]) => void;
  try {
    switch (msg.op) {
      case "init": {
        wasm = await loadWasm(!!msg.preferMulticore, msg.threads ?? 8, msg.wasmBasePath,
          progress => post({ id: msg.id, progress: true, ...progress }));
        if (msg.regtestNu63Height) wasm.setRegtestNu63Height?.(msg.regtestNu63Height);
        if (msg.regtestNu7Height) wasm.setRegtestNu7Height?.(msg.regtestNu7Height);
        if (msg.regtestNu8Height) wasm.setRegtestNu8Height?.(msg.regtestNu8Height);
        const caps = JSON.parse(needWasm().WasmWallet.capabilities()) as {
          simd?: boolean;
          orchardCircuit?: boolean;
          threads?: number;
          multicore?: boolean;
        };
        post({
          id: msg.id,
          mode,
          threads: needWasm().threadCount?.() ?? caps.threads ?? msg.threads ?? 1,
          simd: !!caps.simd,
          orchardCircuit: !!caps.orchardCircuit,
          multicore: mode === "multi-thread",
          sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
          crossOriginIsolated: typeof crossOriginIsolated !== "undefined" && crossOriginIsolated,
        });
        return;
      }
      case "create": {
        replaceWallet(needWasm().WasmWallet.create(
          msg.network ?? "testnet",
          msg.mnemonic ?? "",
          msg.birthday ?? 1,
          msg.accountIndex ?? 0,
        ));
        post({ id: msg.id, ok: true });
        return;
      }
      case "fromUfvk": {
        const fromUfvk = needWasm().WasmWallet.fromUfvk;
        if (typeof fromUfvk !== "function") throw new Error("this wasm build cannot restore from UFVK");
        replaceWallet(fromUfvk(msg.network ?? "testnet", msg.ufvk ?? "", msg.birthday ?? 1, msg.accountIndex ?? 0));
        post({ id: msg.id, ok: true });
        return;
      }
      case "fromHardware": {
        const fromHardware = needWasm().WasmWallet.fromHardware;
        if (typeof fromHardware !== "function") throw new Error("this wasm build has no hardware-wallet support");
        replaceWallet(fromHardware(
          msg.network ?? "testnet",
          msg.ufvk ?? "",
          msg.birthday ?? 1,
          msg.device ?? "",
          msg.seedFingerprint ?? "",
          msg.accountIndex ?? 0,
        ));
        post({ id: msg.id, ok: true });
        return;
      }
      case "hardware": {
        const out = runHardware(needWallet(), needWasm().WasmWallet, msg.action as HardwareAction, {
          ...(msg.pczt ? { pczt: new Uint8Array(msg.pczt) } : {}),
          ...(msg.signed ? { signed: new Uint8Array(msg.signed) } : {}),
          ...(msg.to !== undefined ? { to: msg.to } : {}),
          ...(msg.amountZec !== undefined ? { amountZec: msg.amountZec } : {}),
          ...(msg.memo !== undefined ? { memo: msg.memo } : {}),
          ...(msg.copy ? { copy: msg.copy } : {}),
          ...(msg.json !== undefined ? { json: msg.json } : {}),
          ...(msg.appVersion !== undefined ? { appVersion: msg.appVersion } : {}),
          ...(msg.txid !== undefined ? { txid: msg.txid } : {}),
        });
        const buf = out.bytes?.buffer as ArrayBuffer | undefined;
        post({ id: msg.id, bytes: buf, json: out.json, n: out.n }, buf ? [buf] : []);
        return;
      }
      case "fromSnapshot": {
        if (!msg.snapshot) throw new Error("fromSnapshot needs bytes");
        replaceWallet(needWasm().WasmWallet.fromSnapshot(new Uint8Array(msg.snapshot)), msg.keepSeed === true);
        post({ id: msg.id, ok: true, seedHeld: seed.held() });
        return;
      }
      case "applyBlob": {
        if (!msg.blob) throw new Error("applyBlob needs bytes");
        post({ id: msg.id, ...applyBlob(msg.blob, msg.transparent, msg.scanContinues) });
        return;
      }
      case "applyTreeState": {
        const w = needWallet();
        if (typeof w.applyTreeState !== "function") throw new Error("no applyTreeState");
        w.applyTreeState(msg.json ?? "{}");
        post({ id: msg.id, ok: true, treesReady: !!w.treesReady?.() });
        return;
      }
      case "applySubtreeRoots": {
        const w = needWallet();
        const n = w.applySubtreeRoots?.(msg.protocol ?? "orchard", msg.json ?? "{}") ?? 0;
        post({ id: msg.id, n });
        return;
      }
      case "applyUtxos": {
        const n = needWallet().applyUtxos?.(msg.json ?? "{}") ?? 0;
        post({ id: msg.id, n });
        return;
      }
      case "applyMempool": {
        const n = needWallet().applyMempool?.(msg.json ?? "{}") ?? 0;
        post({ id: msg.id, n });
        return;
      }
      case "applyTransparentBlocks": {
        const w = needWallet();
        if (!w.applyTransparentBlocks || !msg.blob) throw new Error("WASM needs a public-data upgrade");
        post({ id: msg.id, n: w.applyTransparentBlocks(new Uint8Array(msg.blob)) });
        return;
      }
      case "applySharedMemos": {
        const w = needWallet();
        if (!w.applySharedMemos) throw new Error("WASM needs a public-data upgrade");
        post({ id: msg.id, n: w.applySharedMemos(msg.json ?? "") });
        return;
      }
      case "applyPrivateTxBucket": {
        const w = needWallet();
        if (!w.applyPrivateTxBucket) throw new Error("WASM needs a private-tx-bucket upgrade");
        post({ id: msg.id, n: w.applyPrivateTxBucket(msg.json ?? "") });
        return;
      }
      case "unverifiedTransparentHeights": {
        const w = needWallet();
        post({ id: msg.id, json: w.unverifiedTransparentHeights?.() ?? "[]" });
        return;
      }
      case "verifyTransparentCompactBucket": {
        const w = needWallet();
        if (!w.verifyTransparentCompactBucket || !msg.blob) throw new Error("WASM needs a transparent-verify upgrade");
        post({ id: msg.id, n: w.verifyTransparentCompactBucket(new Uint8Array(msg.blob), msg.trustedEndHashHex) });
        return;
      }
      case "privateTransparentSnapshot": {
        const w = needWallet();
        if (!w.privateTransparentSnapshot || !msg.checkpointId) throw new Error("WASM needs a transactional transparent PIR upgrade");
        if (msg.binarySnapshot && !w.toBinarySnapshot) throw new Error("WASM needs binary snapshot support");
        const candidate: unknown = w.privateTransparentSnapshot(msg.checkpointId, msg.binarySnapshot);
        if (!Array.isArray(candidate) || candidate.length !== 2 || !(candidate[0] instanceof Uint8Array) || typeof candidate[1] !== "string")
          throw new Error("transparent_pir_engine_invalid");
        const snapshot = candidate[0].slice().buffer;
        post({ id: msg.id, snapshot, json: candidate[1] }, [snapshot]);
        return;
      }
      case "privateTransparent": {
        const w = needWallet();
        if (!w.privateTransparent || !msg.transparentOperation || !msg.blob) throw new Error("WASM needs a transparent PIR upgrade");
        const bytes = w.privateTransparent(msg.transparentOperation, new Uint8Array(msg.blob));
        const blob = bytes.slice().buffer;
        post({ id: msg.id, blob }, [blob]);
        return;
      }
      case "privateEnhance": {
        const w = needWallet();
        if (!w.privateEnhance || !msg.operation || !msg.blob || msg.time == null) throw new Error("WASM needs an Enhance v7 upgrade");
        const bytes = w.privateEnhance(msg.operation, new Uint8Array(msg.blob), msg.time);
        const blob = bytes.slice().buffer;
        post({ id: msg.id, blob }, [blob]);
        return;
      }
      case "enhanceRawTx": {
        const n = needWallet().enhanceRawTx?.(msg.hex ?? "") ?? 0;
        post({ id: msg.id, n });
        return;
      }
      case "rewindTo": {
        const h = needWallet().rewindTo?.(msg.height ?? 0) ?? 0;
        post({ id: msg.id, height: h });
        return;
      }
      case "setDeferLargeOutputs": {
        needWallet().setDeferLargeOutputs?.(msg.enabled === true);
        post({ id: msg.id });
        return;
      }
      case "decryptDeferred": {
        const found = needWallet().decryptDeferred?.(msg.limit ?? 0);
        if (found === undefined) throw new Error("this wasm build cannot verify deferred notes");
        post({ id: msg.id, found });
        return;
      }
      case "deferredOutputCount": {
        post({ id: msg.id, count: needWallet().deferredOutputCount?.() ?? 0 });
        return;
      }
      case "rewindToChecked": {
        if (!Number.isInteger(msg.height) || msg.height! < 0 || msg.height! > 0xffffffff) throw new Error("invalid rewind height");
        const w = needWallet();
        if (typeof w.rewindToChecked !== "function") throw new Error("this wasm build cannot verify a rewind checkpoint");
        post({ id: msg.id, height: w.rewindToChecked(msg.height!) });
        return;
      }
      case "rescanFrom": {
        const w = needWallet();
        if (!w.rescanFrom) throw new Error("this wasm build cannot rescan an earlier birthday");
        if (!Number.isInteger(msg.birthday) || msg.birthday! < 1 || msg.birthday! > 0xffff_ffff) throw new Error("invalid birthday height");
        w.rescanFrom(msg.birthday!);
        post({ id: msg.id });
        break;
      }
      case "resetScan": {
        const w = needWallet();
        if (typeof w.resetScan !== "function") throw new Error("this wasm build cannot reset scan");
        w.resetScan();
        post({ id: msg.id, ok: true });
        return;
      }
      case "recomputePools": {
        const w = needWallet();
        if (typeof w.recomputePoolsWithTick === "function") {
          w.recomputePoolsWithTick((hashed, total, message) => {
            post({ id: msg.id, progress: true, hashed, total, message });
          });
        } else {
          w.recomputePools?.();
        }
        post({ id: msg.id, ok: true });
        return;
      }
      case "refreshHistory": {
        const w = needWallet();
        if (typeof w.refreshHistory === "function") w.refreshHistory();
        else w.recomputePools?.();
        post({ id: msg.id, ok: true });
        return;
      }
      case "historyTotalsStale": {
        const w = needWallet();
        post({
          id: msg.id,
          stale: typeof w.historyTotalsStale === "function" && w.historyTotalsStale() === true,
        });
        return;
      }
      case "nextUnifiedAddress": {
        needWallet().nextUnifiedAddress();
        post({ id: msg.id, ok: true });
        return;
      }
      case "nextTransparentAddress": {
        const w = needWallet();
        if (typeof w.nextTransparentAddress !== "function") throw new Error("this wasm build cannot rotate transparent addresses");
        post({ id: msg.id, address: w.nextTransparentAddress() });
        return;
      }
      case "attachSeed": {
        const w = needWallet();
        if (typeof w.attachSeed !== "function") throw new Error("attachSeed missing");
        w.attachSeed(msg.mnemonic ?? "");
        post({ id: msg.id, ok: true });
        return;
      }
      case "holdSeed": {
        seed.hold(needWallet(), msg.mnemonic ?? "");
        post({ id: msg.id, ok: true, seedHeld: true });
        return;
      }
      case "dropSeed": {
        seed.drop();
        post({ id: msg.id, ok: true, seedHeld: false });
        return;
      }
      case "balanceWithConfirmations": {
        const minConfirmations = minimumConfirmations(msg.minConfirmations);
        if (minConfirmations === undefined) throw new Error("confirmation policy is required");
        const w = needWallet();
        if (typeof w.balanceWithConfirmations !== "function") throw new Error("this wasm build cannot enforce confirmation policies");
        post({ id: msg.id, json: w.balanceWithConfirmations(minConfirmations) });
        return;
      }
      case "estimateFee": {
        const minConfirmations = minimumConfirmations(msg.minConfirmations);
        const w = needWallet();
        if (minConfirmations !== undefined && typeof w.balanceWithConfirmations !== "function") throw new Error("this wasm build cannot enforce confirmation policies");
        if (typeof w.estimateFee !== "function") throw new Error("this wasm build cannot estimate fees");
        post({ id: msg.id, json: w.estimateFee(msg.to ?? "", msg.amountZec ?? "", msg.memo, minConfirmations) });
        return;
      }
      case "supportsTransparentSend": {
        const w = needWallet();
        post({ id: msg.id, supported: typeof w.estimateTransparentFee === "function" && typeof w.proveTransparentSend === "function" });
        return;
      }
      case "supportsTexSend": {
        const w = needWallet();
        post({ id: msg.id, supported: typeof w.estimateTexFee === "function" && typeof w.proveTexSend === "function" });
        return;
      }
      case "estimateTransparentFee": {
        const w = needWallet();
        if (typeof w.estimateTransparentFee !== "function") throw new Error("this wasm build cannot estimate transparent swap outputs");
        post({ id: msg.id, json: w.estimateTransparentFee(msg.to ?? "", msg.amountZec ?? "") });
        return;
      }
      case "estimateTexFee": {
        const w = needWallet();
        if (typeof w.estimateTexFee !== "function") throw new Error("this wasm build cannot estimate ZIP-320 TEX fees");
        post({ id: msg.id, json: w.estimateTexFee(msg.to ?? "", msg.amountZec ?? "") });
        return;
      }
      case "maxSend": {
        const w = needWallet();
        if (typeof w.maxSend !== "function") throw new Error("this wasm build cannot estimate max send");
        post({ id: msg.id, json: w.maxSend(msg.to) });
        return;
      }
      case "estimateFeeTransparentFunded": {
        const w = needWallet();
        if (typeof w.estimateFeeTransparentFunded !== "function") throw new Error("this wasm build cannot estimate transparent-funded sends");
        post({ id: msg.id, json: w.estimateFeeTransparentFunded(msg.to ?? "", msg.amountZec ?? "", msg.memo) });
        return;
      }
      case "maxSendTransparentFunded": {
        const w = needWallet();
        if (typeof w.maxSendTransparentFunded !== "function") throw new Error("this wasm build cannot estimate max transparent-funded send");
        post({ id: msg.id, json: w.maxSendTransparentFunded(msg.to) });
        return;
      }
      case "pqReceiver":
      case "pqQuote":
      case "pqSign": {
        const w = needWallet();
        if (typeof w.pqReceiver !== "function") throw new Error("this wasm build has no PQ transparent support");
        const json = msg.op === "pqReceiver"
          ? w.pqReceiver(msg.mnemonic ?? "", msg.targetHeight ?? 0)
          : msg.op === "pqQuote"
            ? w.pqQuote!(msg.mnemonic ?? "", msg.to ?? "", msg.amountZat ?? "", msg.targetHeight ?? 0)
            : w.pqSign!(msg.mnemonic ?? "", msg.to ?? "", msg.amountZat ?? "", msg.targetHeight ?? 0);
        post({ id: msg.id, json });
        return;
      }
      case "pqWatch":
      case "applyPqBlocks":
      case "pqCoins": {
        const w = needWallet();
        if (!w.pqWatch || !w.applyPqBlocks || !w.pqCoins) throw new Error("this wasm build has no PQ transparent support");
        if (msg.op === "pqCoins") post({ id: msg.id, json: w.pqCoins(msg.commitmentHex ?? "") });
        else if (msg.op === "pqWatch") post({ id: msg.id, n: w.pqWatch(msg.commitmentHex ?? "") });
        else if (!msg.blob) throw new Error("applyPqBlocks needs bytes");
        else post({ id: msg.id, n: w.applyPqBlocks(new Uint8Array(msg.blob)) });
        return;
      }
      case "pqTransparentFundedQuote":
      case "pqTransparentFundedSign": {
        const w = needWallet();
        const json = msg.op === "pqTransparentFundedQuote"
          ? w.pqTransparentFundedQuote?.(msg.to ?? "", msg.amountZat ?? "", msg.targetHeight ?? 0)
          : w.pqTransparentFundedSign?.(msg.mnemonic ?? "", msg.to ?? "", msg.amountZat ?? "", msg.targetHeight ?? 0);
        if (typeof json !== "string") throw new Error("this wasm build cannot fund PQ payments from transparent coins");
        post({ id: msg.id, json });
        return;
      }
      case "pqShieldedQuote":
      case "pqShieldedSign": {
        const w = needWallet();
        const json = msg.op === "pqShieldedQuote"
          ? w.pqShieldedQuote?.(msg.mnemonic ?? "", msg.to ?? "", msg.amountZat ?? "", msg.targetHeight ?? 0)
          : w.pqShieldedSign?.(msg.mnemonic ?? "", msg.to ?? "", msg.amountZat ?? "", msg.targetHeight ?? 0);
        if (typeof json !== "string") throw new Error("this wasm build cannot make shielded-input PQ payments");
        post({ id: msg.id, json });
        return;
      }
      case "prove": {
        // Proves on this worker's wallet: its trees are already built and, on
        // the multicore build, the proof runs on the Rayon pool. The wallet
        // records the pending transaction, as a prove-worker round trip did.
        // With `heldSeed` the phrase is the one this worker verified and
        // keeps (`seedHome: "session"`); the request carries none.
        const w = needWallet();
        const result = msg.heldSeed
          ? seed.spend(words => proveOnWallet(w, msg, words), msg.dropSeed === true)
          : proveOnWallet(w, msg, msg.mnemonic ?? "");
        post({ id: msg.id, ...result });
        return;
      }
      case "warmProvingKey": {
        const start = Date.now();
        const ready = needWasm().warmOrchardProvingKey?.() ?? false;
        post({ id: msg.id, ready, ms: Date.now() - start });
        return;
      }
      case "snapshotJson": {
        const w = needWallet();
        const server = msg.server ?? "";
        const json = (msg.summaryOnly ? w.summaryJson?.(server) : undefined) ?? w.snapshotJson(server);
        post({ id: msg.id, json });
        return;
      }
      case "pendingSubmissions": {
        const read = needWallet().pendingSubmissions;
        if (!read) throw new Error("WASM needs a signed submission context upgrade");
        post({ id: msg.id, json: read.call(needWallet()) });
        return;
      }
      case "pendingRawTxs": {
        post({ id: msg.id, json: needWallet().pendingRawTxs?.() ?? "[]" });
        return;
      }
      case "toSnapshot": {
        const snapshot = needWallet().toSnapshot();
        post({ id: msg.id, snapshot: snapshot.buffer }, [snapshot.buffer]);
        return;
      }
      case "persistenceSnapshot": {
        const w = needWallet();
        // Capture both synchronously; a queued apply cannot race the preview.
        if (msg.binarySnapshot && !w.toBinarySnapshot) throw new Error("WASM needs binary snapshot support");
        const snapshot = msg.binarySnapshot ? w.toBinarySnapshot!() : w.toSnapshot();
        const json = w.summaryJson?.("") ?? w.snapshotJson("");
        post({ id: msg.id, snapshot: snapshot.buffer, json }, [snapshot.buffer]);
        return;
      }
      case "memoEnhancementTxids": {
        post({ id: msg.id, json: needWallet().memoEnhancementTxids?.(msg.limit ?? 40) ?? null });
        return;
      }
      case "historyQuery": {
        const w = needWallet();
        if (typeof w.historyQuery !== "function") throw new Error("this wasm build cannot query complete transaction history");
        post({ id: msg.id, json: w.historyQuery(msg.limit ?? 50, msg.status ?? "", msg.txid ?? "") });
        return;
      }
      case "history": {
        post({ id: msg.id, json: needWallet().history(msg.limit ?? 50) });
        return;
      }
      case "paymentInputs":
      case "inputsSpent": {
        const w = needWallet();
        if (typeof w.paymentInputs !== "function" || typeof w.inputsSpent !== "function") throw new Error("this wasm build cannot tell what a payment spends");
        post({ id: msg.id, json: msg.op === "inputsSpent" ? w.inputsSpent(msg.json ?? "[]") : w.paymentInputs(msg.txid ?? "") });
        return;
      }
      case "receivedAt": {
        const w = needWallet();
        if (typeof w.receivedAt !== "function") throw new Error("this wasm build cannot read received funds by address");
        post({ id: msg.id, json: w.receivedAt(String(msg.address ?? ""), Number(msg.minConfirmations ?? 0)) });
        return;
      }
      case "abandon": {
        const w = needWallet();
        // Hardware rollback still calls `abandon` for a pending send.
        if (typeof w.abandonExpired !== "function") throw new Error("this wasm build cannot remove an expired payment");
        post({ id: msg.id, removed: w.abandonExpired(msg.txid ?? "") });
        return;
      }
      case "meta": {
        const w = needWallet();
        post({
          id: msg.id,
          scanned: w.scannedHeight(),
          birthday: w.birthday(),
          nextHeight: w.nextHeight(),
          transparentCompact: typeof w.applyTransparentBlocks === "function",
          transparentPirCheckpoint: typeof w.privateTransparentSnapshot === "function",
          treesReady: !!w.treesReady?.(),
          sinsemillaLive: !!w.sinsemillaLive?.(),
          hasIncrementalRoots: typeof w.subtreeRootCount === "function",
          saplingRoots: w.subtreeRootCount?.("sapling") ?? 0,
          orchardRoots: w.subtreeRootCount?.("orchard") ?? 0,
          ironwoodRoots: w.subtreeRootCount?.("ironwood") ?? 0,
          hasRootsStart: typeof w.subtreeRootsStart === "function",
          saplingRootsStart: w.subtreeRootsStart?.("sapling") ?? 0,
          orchardRootsStart: w.subtreeRootsStart?.("orchard") ?? 0,
          ironwoodRootsStart: w.subtreeRootsStart?.("ironwood") ?? 0,
          transparentAddress: w.transparentAddress(),
          transparentScope: w.transparentScanScope?.(),
          unifiedAddress: w.unifiedAddress(),
        });
        return;
      }
      case "forget": {
        replaceWallet(null);
        post({ id: msg.id, ok: true });
        return;
      }
      default:
        throw new Error(`unknown scan op ${msg.op}`);
    }
  } catch (e) {
    post({
      id: msg.id,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

let handleChain: Promise<void> = Promise.resolve();
self.onmessage = (ev: MessageEvent<Req>) => {
  const msg = ev.data;
  handleChain = handleChain.then(() => handle(msg)).catch((e) => {
    (self.postMessage as typeof self.postMessage)({
      id: msg.id,
      error: e instanceof Error ? e.message : String(e),
    });
  });
};
