const messages = {
  rpc_unavailable: "The Aleo network is unavailable. Try checking again.",
  cancelled: "The Aleo action was cancelled.",
  invalid_configuration:
    "Choose an explicit HTTPS Aleo endpoint, or HTTP on loopback for development.",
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
} as const;

export type AleoErrorCode = keyof typeof messages;

/**
 * Safe public error copy; underlying causes and technical details are excluded from
 * enumerable serialization and never appended to user-facing messages.
 */
export class AleoError extends Error {
  readonly transactionId?: string;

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
