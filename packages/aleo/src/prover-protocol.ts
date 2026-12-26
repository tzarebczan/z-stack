/** What the page and the prover's worker say to each other. */

/** The browser's cache that keeps the setup files. */
export const SETUP_CACHE = "aleo-setup-v1";

/** `manifest.json` in the prover's files. */
export interface ProverManifest {
  /** Pages of 64 KB each build with threads starts with. */
  readonly initialPages: Readonly<Record<"relaxed" | "simd", number>>;
  readonly setup: readonly SetupFile[];
  readonly files?: Readonly<Record<string, string>>;
}

export interface SetupFile {
  readonly name: string;
  readonly size: number;
  /** The smallest circuits that need it. */
  readonly exponent: number;
}

/** A function, which has its own circuit and keys. */
export interface AleoCircuit {
  readonly program: string;
  readonly function: string;
}

export interface AleoProgramSource {
  /** The program's source, as the network returns it. */
  readonly source: string;
  readonly edition: number;
}

/** A call to sign. */
export interface AleoCall extends AleoCircuit {
  readonly privateKey: string;
  /** With their types, such as `5u64`. */
  readonly inputs: readonly string[];
}

export interface AleoProofQuote {
  /** The execution a fee has to name. */
  readonly executionId: string;
  /** The least the network accepts as a fee. */
  readonly microcredits: bigint;
  /** Commitments of the spent records. Proving needs their state paths. */
  readonly commitments: readonly string[];
}

export interface AleoProofRequest {
  readonly authorization: string;
  /** A signed call of `credits.aleo/fee_public` that names the authorization's execution. */
  readonly fee: string;
  /** The current height, which decides the proof's version. */
  readonly height: number;
  /** Needed only when no record is spent; state paths name their own root. */
  readonly stateRoot?: string;
  readonly statePaths: readonly string[];
}

export type AleoProverStage = "downloading" | "preparing" | "proving";

export interface AleoProverProgress {
  readonly stage: AleoProverStage;
  /** Bytes of proving keys fetched so far, and all there are to fetch, while downloading. */
  readonly loadedBytes?: number;
  readonly totalBytes?: number;
  /** At the end of a proof: how many windows of its sums the GPU did. */
  readonly gpuWindows?: number;
}

/** Only the built-in browser worker reuses compiled code, never an instance or its memory. */
export interface CompiledProver {
  readonly url: string;
  readonly sha256: string;
  readonly module: WebAssembly.Module;
}

export interface ProverStart {
  readonly compiled?: CompiledProver;
  readonly assetsUrl: string;
  readonly setupUrl: string;
  /** See `AleoWarmUpOptions`. */
  readonly setupExponent: number;
  readonly threads: number;
  readonly gpu: AleoGpuUse;
}

/** How the prover runs on this device. */
export interface AleoProverSetup {
  readonly threads: number;
  /** Whether the GPU takes a share of the work. */
  readonly gpu: boolean;
  /** Browser worker selected the smaller working set. Absent on older and native provers. */
  readonly lowMemory?: boolean;
}

/** Whether the GPU takes a share of the work: `auto` if that is faster here, `always` for tests. */
export type AleoGpuUse = "auto" | "always" | "off";

export type ProverCall =
  | { readonly call: "start"; readonly options: ProverStart }
  /** Fetches the setup files that larger circuits need. */
  | { readonly call: "setup"; readonly setupExponent: number }
  | {
      readonly call: "load";
      /** Imports come before the programs that import them. */
      readonly programs: readonly AleoProgramSource[];
      readonly verifyingKeys: readonly string[];
    }
  | { readonly call: "authorize"; readonly request: AleoCall }
  | { readonly call: "quote"; readonly authorization: string; readonly height: number }
  | { readonly call: "prove"; readonly request: AleoProofRequest }
  | { readonly call: "prepare"; readonly circuit: AleoCircuit | "inclusion" };

export interface ProverResults {
  start: AleoProverSetup;
  setup: void;
  load: void;
  authorize: string;
  quote: AleoProofQuote;
  prove: string;
  prepare: void;
}

export type ProverMessage =
  | { readonly id: number; readonly progress: AleoProverProgress }
  | { readonly id: number; readonly result: unknown; readonly compiled?: CompiledProver }
  /** After a fatal error the worker cannot be used any more. */
  | { readonly id: number; readonly error: string; readonly fatal: boolean };
