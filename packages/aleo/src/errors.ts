const messages = {
  rpc_unavailable: "The Aleo network is unavailable. Try checking again.",
  cancelled: "The Aleo action was cancelled.",
  invalid_configuration:
    "Choose an explicit HTTPS Aleo endpoint, or HTTP on loopback for development.",
  invalid_evm_address: "Enter a nonzero 20-byte EVM address. Check the spelling and capitalization.",
  invalid_withdrawal_destination: "Choose Ethereum or Arc for this USDC withdrawal.",
  withdrawal_paused: "USDCx withdrawals are paused.",
  withdrawal_out_of_range: "The amount is outside the current USDCx withdrawal limits.",
  invalid_address: "Enter a valid Aleo address (starts with aleo1).",
  invalid_amount: "Enter a valid USDCx amount.",
  invalid_mnemonic: "Invalid recovery phrase.",
  invalid_derivation: "Invalid Aleo derivation path or account index.",
  invalid_response: "The Aleo network returned an unexpected response.",
  insufficient_funds: "There is not enough USDCx balance for this transfer.",
  record_fragmented:
    "Private USDCx is split across multiple records. Consolidate or send a smaller amount.",
  frozen_address:
    "This Aleo address appears on the USDCx freeze list and cannot send private USDCx.",
  proving_failed: "Delegated proving failed. Please try again.",
  submission_unknown:
    "The transfer may already have been submitted. Check your balance and explorer before retrying.",
  scanner_failed: "Could not scan private USDCx records from the scanner service.",
  not_submitted: "Nothing was sent. Check your connection and try again.",
  record_pending:
    "Part of your private USDCx is still confirming from an earlier transfer. Try again in a minute.",
  sdk_unavailable: "The Aleo SDK runtime (@provablehq/sdk) could not be loaded.",
  broadcast_failed: "The Aleo transaction could not be submitted.",
  local_proving_unavailable:
    "This device could not load the prover. Check your connection, or prove with Provable instead.",
  unsupported_program:
    "USDCx on Aleo has changed since this version was made. Update it, or prove with Provable instead.",
  local_proving_failed: "Proving on this device failed. Nothing was sent.",
  insufficient_fee_balance: "There is not enough public ALEO to pay the network fee.",
  fee_exceeds_limit: "The network fee is higher than the approved maximum. Review the payment and try again.",
  fee_sponsor_unavailable:
    "The network fee could not be sponsored right now. Try again later, or pay it in ALEO.",
} as const;

export type AleoErrorCode = keyof typeof messages;

/**
 * Safe public error copy; underlying causes and technical details are excluded from
 * enumerable serialization and never appended to user-facing messages.
 */
export class AleoError extends Error {
  readonly transactionId?: string;
  /** What went wrong technically, such as an HTTP status or a sponsor's reason. Never meant for users. */
  declare readonly detail?: string;

  constructor(
    readonly code: AleoErrorCode,
    cause?: unknown,
    detail?: string,
    transactionId?: string,
  ) {
    super(messages[code]);
    this.name = "AleoError";
    if (cause !== undefined) {
      Object.defineProperty(this, "cause", { value: cause, enumerable: false });
    }
    if (detail !== undefined) {
      Object.defineProperty(this, "detail", { value: detail, enumerable: false });
    }
    if (transactionId !== undefined) {
      this.transactionId = transactionId;
    }
  }
}

export function aleoErrorMessage(error: unknown): string {
  return error instanceof AleoError ? error.message : "The Aleo action could not be completed.";
}

export async function aleoOperation<T>(
  run: () => Promise<T>,
  code: AleoErrorCode = "rpc_unavailable",
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof AleoError) throw error;
    throw new AleoError(
      error instanceof DOMException && error.name === "AbortError" ? "cancelled" : code,
      error,
    );
  }
}
