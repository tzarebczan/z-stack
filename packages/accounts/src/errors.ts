/** Every failure is an `AccountsError` with a stable `code`. */
export type AccountsErrorCode =
  | "invalid-secret"
  | "invalid-policy"
  | "invalid-shares"
  | "wrong-shares"
  | "invalid-words"
  | "unknown-word"
  | "checksum";

export class AccountsError extends Error {
  constructor(readonly code: AccountsErrorCode, message: string) {
    super(message);
    this.name = "AccountsError";
  }
}

export const isAccountsError = (error: unknown): error is AccountsError => error instanceof AccountsError;
