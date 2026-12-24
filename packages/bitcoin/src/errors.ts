const messages = {
  network_unavailable: "The Bitcoin network is unavailable. Try again.",
  invalid_response: "The Bitcoin server returned invalid data.",
  history_too_long: "This Bitcoin wallet has too much history to load here.",
  cancelled: "The Bitcoin request was cancelled.",
  invalid_address: "Enter a valid Bitcoin address.",
  invalid_amount: "Enter a valid Bitcoin amount.",
  invalid_uri: "This Bitcoin payment link is not supported.",
  invalid_fee_rate: "Choose a valid Bitcoin network fee.",
  invalid_account: "This Bitcoin account key is invalid.",
  below_dust: "This amount is too small for the Bitcoin network.",
  insufficient_funds: "There is not enough bitcoin for this amount and the network fee.",
  not_replaceable: "The fee of this Bitcoin payment can no longer be raised.",
  replacement_funds: "There is not enough spare bitcoin to raise the fee of this payment.",
  wrong_wallet: "The recovery phrase does not belong to this Bitcoin wallet.",
  previous_transaction_mismatch: "The coins in this Bitcoin payment could not be verified. Nothing was sent.",
  signing_failed: "The Bitcoin payment could not be signed.",
  rejected: "The Bitcoin network refused this payment. Nothing was sent.",
  submission_unknown: "The Bitcoin payment may have been sent. Its status is still being checked.",
} as const;
export type BitcoinErrorCode = keyof typeof messages;

/** Safe public copy. Causes are kept out of ordinary JSON and event serialization. */
export class BitcoinError extends Error {
  constructor(
    readonly code: BitcoinErrorCode,
    cause?: unknown,
  ) {
    super(messages[code]);
    this.name = "BitcoinError";
    if (cause !== undefined) Object.defineProperty(this, "cause", { value: cause, enumerable: false });
  }
}
