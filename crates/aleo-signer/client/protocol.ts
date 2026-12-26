/** What the page and the signer's worker say to each other. The worker design is that of the prover in `@z-stack/aleo`. */

export interface AleoAccount {
  readonly privateKey: string;
  readonly viewKey: string;
  readonly address: string;
}

export interface AleoProgram {
  /** The program's source, as the network returns it. The caller has checked its hash. */
  readonly source: string;
  readonly edition: number;
}

export interface AleoCall {
  readonly privateKey: string;
  readonly program: string;
  readonly function: string;
  /** With their types, such as `5u64`. */
  readonly inputs: readonly string[];
}

export type SignerCall =
  | { readonly call: "start"; readonly assetsUrl: string }
  | { readonly call: "account"; readonly seed: Uint8Array }
  | { readonly call: "decrypt"; readonly viewKey: string; readonly records: readonly string[] }
  /** Imports come before the programs that import them. */
  | { readonly call: "load"; readonly programs: readonly AleoProgram[] }
  | { readonly call: "authorize"; readonly request: AleoCall }
  | { readonly call: "freezeListProof"; readonly address: string; readonly tree: readonly string[]; readonly root: string }
  | { readonly call: "seal"; readonly publicKey: Uint8Array; readonly message: Uint8Array }
  | { readonly call: "sealViewKey"; readonly publicKey: Uint8Array; readonly viewKey: string; readonly start: number };

export interface SignerResults {
  start: void;
  account: AleoAccount;
  /** Null for a record of someone else. */
  decrypt: ReadonlyArray<string | null>;
  load: void;
  /** `{ requests, transitions }` as JSON. */
  authorize: string;
  /** Null if the address is frozen. */
  freezeListProof: string | null;
  seal: Uint8Array;
  sealViewKey: Uint8Array;
}

export type SignerMessage =
  | { readonly id: number; readonly result: unknown }
  /** After a fatal error the worker cannot be used any more. */
  | { readonly id: number; readonly error: string; readonly fatal: boolean };
