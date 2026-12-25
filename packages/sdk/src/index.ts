/**
 * Browser wallet: local Rust/WASM keys, scanning and proofs. No registration,
 * custody, Cloudflare or fiat provider is selected. Configure the network once,
 * own the local storage namespace, and supply an optional unlocker.
 *
 * @module @z-stack/sdk
 * @example
 * ```ts
 * const wallet = await createWallet({ network: "testnet", server: "https://zcash-testnet.chainsafe.dev" });
 * if (!(await wallet.load())) {
 *   const { recoveryPhrase, wallet: state } = await wallet.create();
 *   // Show recoveryPhrase for backup before any fallible UI work. Do not log it.
 * }
 * await wallet.sync();
 * // From a separate user action, after review:
 * // await wallet.unlock(words);
 * // await wallet.send(recipient, "0.25");
 * // await wallet.close();
 * ```
 * Native engine: `@z-stack/sdk/native`. Hardware signers: `/hardware`.
 * Optional accounts/vaults: `/services`. Diagnostic raw clients: `/engine`.
 */

export { indexedDbWalletStorage, memoryWalletStorage, type WalletStorage, type WalletStorageTransaction } from "./storage";
export { decryptWalletStore, encryptWalletStore, eraseWalletStore, inspectWalletStore, type WalletStoreKey, type WalletStoreStatus } from "./store-encryption";

export { createWallet, forgetWallet, lightServer, type Wallet, type WalletOptions, type WalletImportOptions, type WalletCreation, type WalletCreationPreparation, type WalletCreateOptions, type WalletUnlocker, type WalletUnlockRequest } from "./create-wallet";
export type { SeedHome } from "./worker-seed";
export type { EngineLoadProgress } from "./engine-progress";

export {
  SDK_VERSION,
  wasmRuntime,
  deriveAccount,
  seedFingerprint,
  parseAddress,
  isValidAddress,
  inspectAddress,
  unifiedAddressForSet,
  unifiedAddressAt,
  defaultLightServer,
  MAINNET_PUBLIC_LWD,
  TESTNET_PUBLIC_LWD,
  type Account,
  type AddressKind,
  type Network,
  type ParsedAddress,
  type SdkInitOptions,
  type UnifiedAddressAtIndex,
  type UnifiedAddressAtOptions,
  type WasmRuntime,
} from "./runtime";

export type { WasmProgress } from "./wasm-client";
export type {
  BalanceEvent, BirthdayInput, ChainTip, ConfirmationOptions, FeeEstimate, MaxSend, SpendResult,
  InputsSpent, ReceivedAt, ReceivedAtOptions, SendOptions, ShieldOptions, SyncEvent, WaitOpts,
  WalletEventHandler, WalletEventMap, WalletEventName,
} from "./engine";

export {
  grpcWebTransport,
  httpLwdTransport,
  SDK_TRANSPORT_CAPABILITIES,
  // A custom transport's `submit` throws this for the node's explicit refusal.
  BroadcastRejection,
  type BlockTransport,
  type SubmissionPolicy,
  type SubmissionContext,
  type GrpcWebTransportOpts,
  type TransparentUtxo,
} from "./lwd";

// Composable privacy transport hops, PIR backend routing, and memo/cover-bucket policies.
export {
  HopError,
  DEFAULT_HOP_RETRY,
  NO_HOP_RETRY,
  directHop,
  nymHop,
  ohttpHop,
  createSplitHopRouter,
  type HopKind,
  type HopRole,
  type HopRequest,
  type HopResponse,
  type MixFetchFn,
  type NetworkHop,
  type OhttpExchangeContext,
  type OhttpSealer,
  type RetryPolicy,
  type SplitHopRouter,
} from "./hops";
export {
  createHopEnhancePirTransport,
  createHopTransparentPirTransport,
  type EnhancePirProtocol,
  type PirBackends,
  type TransparentPirProtocol,
} from "./pir-backends";
export {
  alignedCoverBucket,
  resolveMemoPolicy,
  type MemoPolicy,
} from "./privacy-policy";

// Pure helpers: amounts, ZIP-321, history, addresses, errors.
export {
  ZATOSHI_PER_ZEC,
  SHIELD_THRESHOLD_ZAT,
  BLOCK_SECONDS,
  validateBirthdayInput,
  canSend,
  canSendReason,
  canShield,
  classifyHistory,
  classifyHistoryList,
  filterHistory,
  historyStatusOf,
  historyActionLabel,
  inferTransactionType,
  computeDisplayValue,
  formatHistoryTime,
  formatZatoshis,
  parseZecToZatoshis,
  zecToZatoshis,
  parseZip321,
  zip321Uri,
  zip321UriMany,
  blockSpacingSeconds,
  type BirthdayNetwork,
  parseBirthdayInput,
  dateFromHeight,
  heightFromDate,
  catchUpPercent,
  displayCatchUpPercent,
  syncEta,
  shieldedAvailableZat,
  isWalletDataFinalStage,
  WALLET_ERROR_MESSAGES,
  WalletError,
  classifyWalletError,
  isWalletError,
  walletErrorMessage,
  DEFAULT_UA_RECEIVER_SET,
  UA_RECEIVERS,
  classifyUaReceiverSet,
  inspectAddressSummary,
  isUaReceiverSet,
  parseUaReceiverSet,
  uaIncludesTransparent,
  uaReceiverSetLabel,
  uaReceivers,
  type ClassifiedHistory,
  type HistoryEntry,
  type HistoryQuery,
  type HistoryStatus,
  type InspectedAddress,
  type SendBlockCode,
  type SendCheck,
  type SyncStage,
  type TxAction,
  type UaReceiver,
  type UaReceiverSet,
  type UnlockPolicy,
  type WalletErrorCode,
  type WalletSnapshot,
  type Zip321Extras,
  type Zip321Payment,
  type Zip321Request,
} from "@z-stack/core";

export type { PrivateEnhanceTransport, PrivateEnhanceRequest } from "./private-enhance";

export type { PrivateTransparentTransport, TransparentScanMode } from "./private-transparent";
