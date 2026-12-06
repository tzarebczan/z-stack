/** @module @z-stack/accounts */
export { AccountsError, isAccountsError, type AccountsErrorCode } from "./errors";
export { combineShares, extendShares, MAX_SHARES, secretTag, shareX, splitSecret, type SplitOptions } from "./shares";
export { decodeShareWords, encodeShareWords } from "./share-words";
export {
  analyze,
  checkPolicy,
  holders,
  independence,
  presets,
  type Analysis,
  type Holder,
  type HolderKind,
  type IndependenceError,
  type Loss,
  type Policy,
  type SpendingKey,
  type Warning,
  type WarningCode,
} from "./policy";
