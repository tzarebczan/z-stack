import { AleoError } from "./errors";

/**
 * Minimal structural interface for `@provablehq/sdk` so `@z-stack/aleo` stays
 * runtime-agnostic, never eagerly loads Aleo WASM, and keeps `@provablehq/sdk`
 * strictly as an optional peer dependency.
 */
export interface ProvableAccountInstance {
  privateKey(): { to_string(): string; free?(): void };
  viewKey(): { to_string(): string; free?(): void };
  address(): { to_string(): string; free?(): void };
  destroy?(): void;
  free?(): void;
}

export interface ProvableAccountConstructor {
  new (options: { privateKey?: string; seed?: Uint8Array }): ProvableAccountInstance;
}

export interface ProvablePrivateKeyStatic {
  from_seed_unchecked(seed: Uint8Array): { to_string(): string };
  from_string(key: string): {
    to_view_key(): { to_string(): string };
    to_address(): { to_string(): string };
    to_string(): string;
  };
}

export interface ProvableViewKeyStatic {
  from_string(key: string): {
    to_address(): { to_string(): string };
    to_string(): string;
  };
}

export interface ProvableRecordCiphertextInstance {
  isOwner(viewKey: unknown): boolean;
  decrypt(viewKey: unknown): { toString(): string };
}

export interface ProvableRecordCiphertextStatic {
  fromString(ciphertext: string): ProvableRecordCiphertextInstance;
}

export interface ProvableProgramManagerInstance {
  readonly networkClient?: { headers?: Record<string, string>; ctx?: Record<string, string> };
  setAccount(account: ProvableAccountInstance): void;
  provingRequest(options: {
    programName: string;
    functionName: string;
    priorityFee: number;
    privateFee: boolean;
    inputs: string[];
    useFeeMaster?: boolean;
    broadcast?: boolean;
    feeRecord?: string;
    privateKey?: unknown;
  }): Promise<{ toString(): string } | string>;
  /** Signs a call without proving it. */
  buildAuthorization?(options: {
    programName: string;
    functionName: string;
    inputs: string[];
    programSource?: string;
    programImports?: Record<string, string>;
    edition?: number;
  }): Promise<{ toString(): string }>;
  /** Signs a call of `credits.aleo/fee_public`. */
  buildFeeAuthorization?(options: {
    deploymentOrExecutionId: string;
    baseFeeCredits: number;
    priorityFeeCredits?: number;
  }): Promise<{ toString(): string }>;
}

export interface ProvableNetworkClientInstance {
  submitProvingRequestSafe(options: {
    provingRequest: unknown;
    url?: string;
    dpsPrivacy?: boolean;
    broadcast?: boolean;
  }): Promise<
    | {
        ok: true;
        data: {
          transaction?: { id?: string; toString?(): string } | string;
          transaction_id?: string;
          broadcast_result?: { status?: string; message?: string };
        };
      }
    | { ok: false; status?: number; error?: { message?: string; status?: number } | string }
  >;
  submitTransaction?(transaction: string): Promise<string>;
}

export interface ProvableRecordScannerInstance {
  uuid?: string;
  registerEncrypted(viewKey: unknown, start?: number): Promise<
    | { ok: true; data?: { uuid?: string } }
    | { ok: false; status?: number; error?: { message?: string } }
  >;
  status?(): Promise<
    | { ok: true; data?: { synced?: boolean; percentage?: number } }
    | { ok: false; status?: number; error?: { message?: string } }
  >;
  revoke?(): Promise<
    | { ok: true; data?: unknown }
    | { ok: false; status?: number; error?: { message?: string } }
  >;
  owned(filter: {
    unspent?: boolean;
    filter?: {
      programs?: string[];
      records?: string[];
      start?: number;
      end?: number;
      results_per_page?: number;
      page?: number;
    };
  }): Promise<
    | { ok: true; data?: Array<Record<string, unknown>> }
    | { ok: false; status?: number; error?: { message?: string } }
  >;
}

export interface ProvableRecordScannerConstructor {
  new (options: {
    url: string;
    viewKeys?: unknown[];
    decryptEnabled?: boolean;
    autoReRegister?: boolean;
  }): ProvableRecordScannerInstance;
}

export interface ProvableSealanceMerkleTreeInstance {
  generateLeaves(addresses: string[], maxDepth?: number): bigint[];
  convertAddressToField(address: string): bigint;
  buildTree(leaves: bigint[]): bigint[];
  getLeafIndices(tree: bigint[], address: string): [number, number];
  getSiblingPath(
    tree: bigint[],
    leafIndex: number,
    maxDepth: number,
  ): { siblings: bigint[]; leaf_index: number };
  hashTwoElements(
    domain: string,
    left: string,
    right: string,
  ): { toString(): string; free(): void };
  formatMerkleProof(
    proofs: Array<{ siblings: bigint[]; leaf_index: number }>,
  ): string;
}

export interface ProvableSdkModule {
  Account: ProvableAccountConstructor;
  PrivateKey: ProvablePrivateKeyStatic;
  ViewKey: ProvableViewKeyStatic;
  RecordCiphertext?: ProvableRecordCiphertextStatic;
  ProgramManager: new (
    host?: string,
    keyProvider?: unknown,
    recordProvider?: unknown,
    networkClientOptions?: { transport?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> },
  ) => ProvableProgramManagerInstance;
  AleoNetworkClient: new (
    host: string,
    options?: { transport?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> },
  ) => ProvableNetworkClientInstance;
  RecordScanner?: ProvableRecordScannerConstructor;
  AleoKeyProvider?: new () => { useCache(enabled: boolean): void };
  SealanceMerkleTree?: new () => ProvableSealanceMerkleTreeInstance;
  initThreadPool?: (threads?: number) => Promise<void>;
}

export type ProvableSdkLoader = () => Promise<ProvableSdkModule>;

/**
 * Default lazy loader for `@provablehq/sdk`.
 * Uses `@provablehq/sdk/mainnet.js` for mainnet (the root `.` export of `@provablehq/sdk`
 * points to testnet binaries!) and `@provablehq/sdk/testnet.js` for testnet.
 */
export async function loadDefaultProvableSdk(
  network: "mainnet" | "testnet" = "mainnet",
): Promise<ProvableSdkModule> {
  try {
    const specifier =
      network === "testnet" ? "@provablehq/sdk/testnet.js" : "@provablehq/sdk/mainnet.js";
    const mod = (await import(/* @vite-ignore */ specifier)) as unknown as ProvableSdkModule;
    if (!mod || typeof mod.Account !== "function" || typeof mod.PrivateKey?.from_seed_unchecked !== "function") {
      throw new Error("Unexpected @provablehq/sdk exports");
    }
    return mod;
  } catch (error) {
    throw new AleoError("sdk_unavailable", error);
  }
}
