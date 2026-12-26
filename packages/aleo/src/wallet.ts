import {
  deriveAleoAccountWithSdk,
  type AleoDerivedAccount,
  type AleoDeriveOptions,
} from "./account";
import type { ConsolidateUsdcxResult, UsdcxJoinStepHooks, UsdcxJoinStrategy } from "./consolidate";
import type { AleoLocalProving } from "./local";
import { ALEO_MAINNET, freezeAleoNetwork, type AleoNetworkConfig } from "./network";
import { AleoRpcClient, type AleoTransactionStatus, type FetchLike } from "./rpc";
import { AleoRecordScanner, type AleoScanProgress, type AleoUsdcxTokenRecord } from "./scanner";
import { loadDefaultProvableSdk, type ProvableSdkLoader, type ProvableSdkModule } from "./sdk";
import {
  consolidateUsdcxRecords,
  executeUsdcxTransfer,
  joinUsdcxRecords,
  withdrawUsdcx,
  type UsdcxWithdrawalOptions,
  type UsdcxWithdrawalResult,
  type UsdcxBalance,
  type UsdcxBeforeSubmit,
  type UsdcxTransferMode,
  type UsdcxTransferProgress,
  type UsdcxTransferResult,
} from "./usdcx";

export interface AleoWalletOptions {
  /** Aleo network preset or custom overrides (defaults to `ALEO_MAINNET`). */
  network?: Partial<AleoNetworkConfig>;
  /** Optional custom `fetch` implementation (for tests or proxies). */
  fetch?: FetchLike;
  /** Optional lazy loader for `@provablehq/sdk`. */
  loadSdk?: ProvableSdkLoader;
  /**
   * Transient mnemonic provider invoked only when signing/deriving keys or
   * scanning private records. Allows callers (like Coffer) to gate sensitive
   * actions behind session unlock / re-auth.
   */
  getMnemonic: () => Promise<string>;
  /** Optional BIP-44 / SLIP-0010 derivation parameters (defaults to `m/44'/683'/0'/0'`). */
  derivation?: Omit<AleoDeriveOptions, "loadSdk">;
  /** Optional cached address so public balance lookups need no mnemonic or WASM load. */
  cachedAddress?: string;
}

export interface AleoWallet {
  readonly network: AleoNetworkConfig;
  readonly rpc: AleoRpcClient;
  /** Returns the derived Aleo address (`aleo1...`). */
  getAddress(): Promise<string>;
  /** Reads only the public USDCx balance (no WASM or view-key required if address is known). */
  getPublicUsdcxBalance(address?: string, signal?: AbortSignal): Promise<bigint>;
  /**
   * Reads both public and private USDCx balances.
   * When `includePrivate` is false, skips the Record Scanner and returns `privateScanned: false`.
   */
  getUsdcxBalance(options?: {
    includePrivate?: boolean;
    waitForSync?: boolean;
    syncTimeoutMs?: number;
    onRegistered?: (uuid: string) => void;
    onScanProgress?: (progress: AleoScanProgress) => void;
    /** Receives the public balance as soon as it is read, even if the private scan later fails. */
    onPublicBalance?: (publicUsdcx: bigint) => void;
    signal?: AbortSignal;
  }): Promise<UsdcxBalance>;
  /** Executes a private, public, shield, or unshield USDCx transfer, proven by Provable or, with `local`, on this device. */
  transferUsdcx(params: {
    mode: UsdcxTransferMode;
    recipient: string;
    amount: bigint;
    useFeeMaster?: boolean;
    local?: AleoLocalProving;
    /** Opt-in: automatically consolidate multiple private records before sending (default `false`). */
    autoConsolidate?: boolean;
    maxJoinRecords?: number;
    maxBatchSize?: number;
    joinStrategy?: UsdcxJoinStrategy;
    records?: readonly AleoUsdcxTokenRecord[];
    excludeRecordKeys?: readonly string[];
    onRecordSelected?: (recordKey: string) => void;
    onJoinStep?: UsdcxJoinStepHooks;
    signal?: AbortSignal;
    beforeSubmit?: UsdcxBeforeSubmit;
    /** See {@link executeUsdcxTransfer}. */
    maySubmit?: () => boolean;
    onScannerRegistered?: (uuid: string) => void;
    onProgress?: (progress: UsdcxTransferProgress) => void;
    confirmPollIntervalMs?: number;
    confirmTimeoutMs?: number;
    statePathAttempts?: number;
    statePathBackoffMs?: number;
  }): Promise<UsdcxTransferResult>;
  /** Submit a private Circle withdrawal on mainnet. The result tracks the Aleo burn, not destination settlement. */
  withdrawUsdcx(params: Omit<UsdcxWithdrawalOptions, "sdk" | "account" | "rpc" | "scanner">): Promise<UsdcxWithdrawalResult>;
  /** Convenience helper: shields public USDCx to this wallet's own private Token record. */
  shieldOwnUsdcx(params: {
    amount: bigint;
    useFeeMaster?: boolean;
    local?: AleoLocalProving;
    signal?: AbortSignal;
    beforeSubmit?: UsdcxBeforeSubmit;
    /** See {@link executeUsdcxTransfer}. */
    maySubmit?: () => boolean;
    onProgress?: (progress: UsdcxTransferProgress) => void;
  }): Promise<UsdcxTransferResult>;
  /** Consolidates two private Token records into one via `usdcx_stablecoin.aleo/join`. */
  joinUsdcxRecords(params: {
    firstRecord: AleoUsdcxTokenRecord;
    secondRecord: AleoUsdcxTokenRecord;
    useFeeMaster?: boolean;
    local?: AleoLocalProving;
    signal?: AbortSignal;
    beforeSubmit?: UsdcxBeforeSubmit;
    /** See {@link executeUsdcxTransfer}. */
    maySubmit?: () => boolean;
    onProgress?: (progress: UsdcxTransferProgress) => void;
  }): Promise<{ transactionId: string; combinedAmount: bigint; explorerUrl: string }>;
  /** Consolidates multiple private Token records (up to `maxRecords`, default 16) down to a single record. */
  consolidateUsdcxRecords(params?: {
    records?: readonly AleoUsdcxTokenRecord[];
    excludeRecordKeys?: readonly string[];
    maxRecords?: number;
    maxBatchSize?: number;
    joinStrategy?: UsdcxJoinStrategy;
    useFeeMaster?: boolean;
    local?: AleoLocalProving;
    signal?: AbortSignal;
    maySubmit?: () => boolean;
    onScannerRegistered?: (uuid: string) => void;
    onJoinStep?: UsdcxJoinStepHooks;
    onProgress?: (progress: UsdcxTransferProgress) => void;
    confirmPollIntervalMs?: number;
    confirmTimeoutMs?: number;
    statePathAttempts?: number;
    statePathBackoffMs?: number;
  }): Promise<ConsolidateUsdcxResult>;
  /** Revokes any active remote scanner registration. */
  revokeScanner(): Promise<void>;
  /** Checks confirmation status of an Aleo transaction ID. */
  getTransactionStatus(
    transactionId: string,
    signal?: AbortSignal,
  ): Promise<AleoTransactionStatus>;
}

function reportPublicBalance(
  callback: ((publicUsdcx: bigint) => void) | undefined,
  value: bigint,
): void {
  try {
    callback?.(value);
  } catch {
    // A display callback must never fail a balance read.
  }
}

/**
 * Creates a lazy, opt-in Aleo USDCx wallet facade.
 *
 * Construction performs zero network calls and loads zero WASM binaries.
 * `@provablehq/sdk` is only loaded on the first operation that needs key
 * derivation, private record scanning, or delegated proving.
 */
export function createAleoWallet(options: AleoWalletOptions): AleoWallet {
  const network = freezeAleoNetwork(options.network ?? ALEO_MAINNET);
  const rpc = new AleoRpcClient({ network, fetch: options.fetch });
  const loadSdk = options.loadSdk ?? (() => loadDefaultProvableSdk(network.name));

  let cachedSdk: Promise<ProvableSdkModule> | null = null;
  let cachedAddress: string | undefined = options.cachedAddress;
  let cachedScanner: {
    viewKey: string;
    instance: AleoRecordScanner;
    listeners: Set<(uuid: string) => void>;
  } | null = null;

  async function getSdk(): Promise<ProvableSdkModule> {
    if (!cachedSdk) {
      cachedSdk = loadSdk().catch((err) => {
        cachedSdk = null;
        throw err;
      });
    }
    return cachedSdk;
  }

  async function withDerivedAccount<T>(
    fn: (account: AleoDerivedAccount, sdk: ProvableSdkModule) => Promise<T>,
  ): Promise<T> {
    const [sdk, mnemonic] = await Promise.all([getSdk(), options.getMnemonic()]);
    const account = await deriveAleoAccountWithSdk(mnemonic, sdk, options.derivation);
    cachedAddress = account.address;
    return fn(account, sdk);
  }

  /** One for each view key, so that {@link AleoWallet.revokeScanner} covers every registration made here. */
  function scannerFor(
    account: AleoDerivedAccount,
    sdk: ProvableSdkModule,
    onRegistered?: (uuid: string) => void,
  ): AleoRecordScanner {
    if (!cachedScanner || cachedScanner.viewKey !== account.viewKey) {
      const listeners = new Set<(uuid: string) => void>();
      const instance = new AleoRecordScanner({
        sdk,
        network,
        viewKey: account.viewKey,
        onRegistered: (uuid) => listeners.forEach((listener) => listener(uuid)),
      });
      cachedScanner = { viewKey: account.viewKey, instance, listeners };
    }
    const { instance, listeners } = cachedScanner;
    if (onRegistered) {
      const uuid = instance.getUuid();
      if (uuid) onRegistered(uuid);
      listeners.add(onRegistered);
    }
    return instance;
  }

  return {
    network,
    rpc,

    async getAddress(): Promise<string> {
      if (cachedAddress) return cachedAddress;
      return withDerivedAccount(async (account) => account.address);
    },

    async getPublicUsdcxBalance(address?: string, signal?: AbortSignal): Promise<bigint> {
      const target = address ?? (await this.getAddress());
      return rpc.getPublicUsdcxBalance(target, signal);
    },

    async getUsdcxBalance(opts = {}): Promise<UsdcxBalance> {
      const includePrivate = opts.includePrivate ?? true;
      if (!includePrivate) {
        const address = await this.getAddress();
        const publicUsdcx = await rpc.getPublicUsdcxBalance(address, opts.signal);
        return {
          publicUsdcx,
          privateUsdcx: 0n,
          totalUsdcx: publicUsdcx,
          records: [],
          privateScanned: false,
        };
      }

      return withDerivedAccount(async (account, sdk) => {
        const publicPromise = rpc
          .getPublicUsdcxBalance(account.address, opts.signal)
          .then((value) => {
            reportPublicBalance(opts.onPublicBalance, value);
            return { ok: true as const, value };
          })
          .catch((error) => ({ ok: false as const, error }));

        const scanner = scannerFor(account, sdk, opts.onRegistered);
        const scanning = scanner.findUnspentUsdcxRecords(network.usdcxProgram, {
          waitForSync: opts.waitForSync ?? true,
          syncTimeoutMs: opts.syncTimeoutMs,
          signal: opts.signal,
          onScanProgress: opts.onScanProgress,
        });
        // Let the public read finish (and report) before a scan failure propagates.
        const records = await scanning.catch(async (error) => {
          await publicPromise;
          throw error;
        });
        const publicResult = await publicPromise;
        if (!publicResult.ok) throw publicResult.error;
        const publicUsdcx = publicResult.value;
        const privateUsdcx = records.reduce((sum, rec) => sum + rec.amount, 0n);

        return {
          publicUsdcx,
          privateUsdcx,
          totalUsdcx: publicUsdcx + privateUsdcx,
          records,
          privateScanned: true,
          scannerUuid: scanner.getUuid(),
        };
      });
    },

    async transferUsdcx(params): Promise<UsdcxTransferResult> {
      const spends = params.mode === "private" || params.mode === "unshield";
      return withDerivedAccount((account, sdk) =>
        executeUsdcxTransfer({
          sdk,
          rpc,
          account,
          mode: params.mode,
          recipient: params.recipient,
          amount: params.amount,
          useFeeMaster: params.useFeeMaster,
          local: params.local,
          autoConsolidate: params.autoConsolidate,
          maxJoinRecords: params.maxJoinRecords,
          maxBatchSize: params.maxBatchSize,
          joinStrategy: params.joinStrategy,
          records: params.records,
          scanner: spends && !params.records ? scannerFor(account, sdk, params.onScannerRegistered) : undefined,
          excludeRecordKeys: params.excludeRecordKeys,
          onRecordSelected: params.onRecordSelected,
          onJoinStep: params.onJoinStep,
          signal: params.signal,
          beforeSubmit: params.beforeSubmit,
          maySubmit: params.maySubmit,
          onScannerRegistered: params.onScannerRegistered,
          proverFetch: options.fetch,
          onProgress: params.onProgress,
          confirmPollIntervalMs: params.confirmPollIntervalMs,
          confirmTimeoutMs: params.confirmTimeoutMs,
          statePathAttempts: params.statePathAttempts,
          statePathBackoffMs: params.statePathBackoffMs,
        }),
      );
    },

    async withdrawUsdcx(params) {
      return withDerivedAccount((account, sdk) =>
        withdrawUsdcx({
          ...params, sdk, rpc, account,
          scanner: params.records ? undefined : scannerFor(account, sdk, params.onScannerRegistered),
        }),
      );
    },

    async shieldOwnUsdcx(params): Promise<UsdcxTransferResult> {
      return withDerivedAccount((account, sdk) =>
        executeUsdcxTransfer({
          sdk,
          rpc,
          account,
          mode: "shield",
          recipient: account.address,
          amount: params.amount,
          useFeeMaster: params.useFeeMaster,
          local: params.local,
          signal: params.signal,
          beforeSubmit: params.beforeSubmit,
          maySubmit: params.maySubmit,
          proverFetch: options.fetch,
          onProgress: params.onProgress,
        }),
      );
    },

    async joinUsdcxRecords(params) {
      return withDerivedAccount((account, sdk) =>
        joinUsdcxRecords({
          sdk,
          rpc,
          account,
          firstRecord: params.firstRecord,
          secondRecord: params.secondRecord,
          useFeeMaster: params.useFeeMaster,
          local: params.local,
          signal: params.signal,
          beforeSubmit: params.beforeSubmit,
          maySubmit: params.maySubmit,
          proverFetch: options.fetch,
          onProgress: params.onProgress,
        }),
      );
    },

    async consolidateUsdcxRecords(params = {}) {
      return withDerivedAccount((account, sdk) =>
        consolidateUsdcxRecords({
          sdk,
          rpc,
          account,
          records: params.records,
          scanner: !params.records ? scannerFor(account, sdk, params.onScannerRegistered) : undefined,
          excludeRecordKeys: params.excludeRecordKeys,
          maxRecords: params.maxRecords,
          maxBatchSize: params.maxBatchSize,
          joinStrategy: params.joinStrategy,
          useFeeMaster: params.useFeeMaster,
          local: params.local,
          signal: params.signal,
          maySubmit: params.maySubmit,
          onScannerRegistered: params.onScannerRegistered,
          proverFetch: options.fetch,
          onJoinStep: params.onJoinStep,
          onProgress: params.onProgress,
          confirmPollIntervalMs: params.confirmPollIntervalMs,
          confirmTimeoutMs: params.confirmTimeoutMs,
          statePathAttempts: params.statePathAttempts,
          statePathBackoffMs: params.statePathBackoffMs,
        }),
      );
    },

    async revokeScanner(): Promise<void> {
      if (cachedScanner) {
        await cachedScanner.instance.revoke();
        cachedScanner = null;
      }
    },

    async getTransactionStatus(transactionId: string, signal?: AbortSignal) {
      return rpc.getTransactionStatus(transactionId, signal);
    },
  };
}

/**
 * Scans public + private USDCx balances using only the read-only Aleo address
 * and viewing key (no mnemonic or spending key required). Ideal for periodic
 * background balance refreshes after the user has turned on Aleo.
 */
export async function scanUsdcxBalanceWithViewKey(options: {
  sdk: ProvableSdkModule;
  network?: Partial<AleoNetworkConfig>;
  address: string;
  viewKey: string;
  fetch?: FetchLike;
  waitForSync?: boolean;
  syncTimeoutMs?: number;
  onRegistered?: (uuid: string) => void;
  onScanProgress?: (progress: AleoScanProgress) => void;
  /** Receives the public balance as soon as it is read, even if the private scan later fails. */
  onPublicBalance?: (publicUsdcx: bigint) => void;
  signal?: AbortSignal;
}): Promise<UsdcxBalance> {
  const network = freezeAleoNetwork(options.network ?? ALEO_MAINNET);
  const rpc = new AleoRpcClient({ network, fetch: options.fetch });
  const publicPromise = rpc
    .getPublicUsdcxBalance(options.address, options.signal)
    .then((value) => {
      reportPublicBalance(options.onPublicBalance, value);
      return { ok: true as const, value };
    })
    .catch((error) => ({ ok: false as const, error }));

  const scanner = new AleoRecordScanner({
    sdk: options.sdk,
    network,
    viewKey: options.viewKey,
    onRegistered: options.onRegistered,
  });
  // Let the public read finish (and report) before a scan failure propagates.
  const records = await scanner
    .findUnspentUsdcxRecords(network.usdcxProgram, {
      waitForSync: options.waitForSync ?? true,
      syncTimeoutMs: options.syncTimeoutMs,
      signal: options.signal,
      onScanProgress: options.onScanProgress,
    })
    .catch(async (error) => {
      await publicPromise;
      throw error;
    });

  const publicResult = await publicPromise;
  if (!publicResult.ok) throw publicResult.error;
  const publicUsdcx = publicResult.value;
  const privateUsdcx = records.reduce((sum, rec) => sum + rec.amount, 0n);

  return {
    publicUsdcx,
    privateUsdcx,
    totalUsdcx: publicUsdcx + privateUsdcx,
    records,
    privateScanned: true,
    scannerUuid: scanner.getUuid(),
  };
}
