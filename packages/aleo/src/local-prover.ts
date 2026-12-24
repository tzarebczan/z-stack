import { AleoError } from "./errors";
import type {
  AleoGpuUse,
  AleoProgramSource,
  AleoProofQuote,
  AleoProofRequest,
  AleoProverProgress,
  AleoProverSetup,
  ProverCall,
  ProverMessage,
  ProverResults,
} from "./prover-protocol";

/** Proves transactions on this device. */
export interface AleoLocalProver {
  /** Loads the prover and its keys, so that a later proof starts at once. */
  warmUp(onProgress?: (progress: AleoProverProgress) => void, signal?: AbortSignal): Promise<AleoProverSetup>;
  /** Adds programs, imports first, and any verifying keys known for their functions. */
  load(
    programs: readonly AleoProgramSource[],
    verifyingKeys?: readonly string[],
    options?: AleoProverCallOptions,
  ): Promise<void>;
  quote(authorization: string, height: number, options?: AleoProverCallOptions): Promise<AleoProofQuote>;
  /** Proves a transaction and its fee, verifies both, and returns the transaction as JSON. */
  prove(request: AleoProofRequest, options?: AleoProverCallOptions): Promise<string>;
  /** The verifying key of a function that has been proven with, to pass to {@link load} next time. */
  verifyingKey(program: string, functionName: string): Promise<string>;
  /** Frees the prover's memory. The next call starts it again. */
  dispose(): void;
}

export interface AleoProverCallOptions {
  onProgress?: (progress: AleoProverProgress) => void;
  signal?: AbortSignal;
}

export interface AleoLocalProverOptions {
  /** Where the output of `pnpm build:aleo-prover` is served. It has to be the page's own origin. */
  assetsUrl: string;
  /** Where Aleo's setup files are served. Their hashes are built in, so any mirror will do. */
  setupUrl: string;
  /** Threads to prove with. Defaults to {@link aleoProvingThreads}. */
  threads?: number;
  /** Whether a GPU takes a share of the work. By default it does where that is faster, which takes several threads. */
  gpu?: AleoGpuUse;
  /** How long to keep the prover's memory after its last call, in milliseconds. Defaults to 30 seconds. */
  idleMs?: number;
  /** Replaces the worker in tests. */
  createWorker?: () => Worker;
}

/** More threads than this gain little and cost memory. */
export const MAX_THREADS = 16;
const DEFAULT_IDLE_MS = 30_000;

interface BrowserScope {
  crossOriginIsolated?: boolean;
  SharedArrayBuffer?: unknown;
  navigator?: { hardwareConcurrency?: number; deviceMemory?: number };
}

/**
 * Why this browser cannot prove, or `null` if it can.
 *
 * - `unsupported_browser`: it lacks WebAssembly SIMD.
 * - `low_memory`: a proof takes about 1.2 GB.
 */
export function aleoLocalProvingObstacle(
  scope: BrowserScope = globalThis as never,
): "unsupported_browser" | "low_memory" | null {
  if (typeof WebAssembly === "undefined" || typeof Worker === "undefined") return "unsupported_browser";
  // A module with one `i8x16.splat`.
  const simd = new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
  ]);
  if (!WebAssembly.validate(simd)) return "unsupported_browser";
  const memory = scope.navigator?.deviceMemory;
  return memory !== undefined && memory < 3 ? "low_memory" : null;
}

/**
 * How many threads a proof can use here: one per core, up to {@link MAX_THREADS}. Without cross-origin isolation (the COOP
 * and COEP headers) it is one, and a proof takes several times as long.
 */
export function aleoProvingThreads(scope: BrowserScope = globalThis as never): number {
  if (!scope.crossOriginIsolated || typeof scope.SharedArrayBuffer === "undefined") return 1;
  return Math.max(1, Math.min(scope.navigator?.hardwareConcurrency || 4, MAX_THREADS));
}

interface Pending {
  resolve(value: never): void;
  reject(error: unknown): void;
  onProgress?: (progress: AleoProverProgress) => void;
}

/** Creates a prover that runs in a worker. Nothing is loaded before the first call. */
export function createAleoLocalProver(options: AleoLocalProverOptions): AleoLocalProver {
  const createWorker =
    options.createWorker ??
    (() => new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module", name: "aleo-prover" }));
  const threads = Math.max(1, Math.min(options.threads ?? aleoProvingThreads(), MAX_THREADS));
  const gpu = options.gpu ?? "auto";
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;

  interface Session {
    worker: Worker;
    pending: Map<number, Pending>;
    started: Promise<AleoProverSetup>;
    /** Program sources and verifying keys it has. */
    loaded: Set<string>;
  }
  let session: Session | null = null;
  let nextId = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;

  const end = (which: Session, error: AleoError) => {
    which.worker.terminate();
    if (session === which) session = null;
    for (const pending of which.pending.values()) pending.reject(error);
    which.pending.clear();
  };

  const post = <C extends ProverCall>(
    to: Session,
    message: C,
    { onProgress, signal }: AleoProverCallOptions = {},
  ): Promise<ProverResults[C["call"]]> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new AleoError("cancelled"));
      const id = nextId++;
      // A proof cannot be interrupted, so cancelling one ends the worker.
      const abort = () => end(to, new AleoError("cancelled"));
      signal?.addEventListener("abort", abort, { once: true });
      const settle = () => {
        signal?.removeEventListener("abort", abort);
        clearTimeout(idle);
        if (to.pending.size === 0 && Number.isFinite(idleMs)) {
          idle = setTimeout(() => {
            if (to.pending.size === 0) end(to, new AleoError("cancelled"));
          }, idleMs);
        }
      };
      clearTimeout(idle);
      to.pending.set(id, {
        resolve: (value) => (settle(), resolve(value)),
        reject: (error) => (settle(), reject(error)),
        onProgress,
      });
      to.worker.postMessage({ id, ...message });
    });

  const open = (call: AleoProverCallOptions): Session => {
    if (session) return session;
    let worker: Worker;
    try {
      worker = createWorker();
    } catch (error) {
      throw new AleoError("local_proving_unavailable", error);
    }
    const created: Session = {
      worker,
      pending: new Map(),
      started: Promise.resolve({ threads, gpu: false }),
      loaded: new Set(),
    };
    worker.onmessage = ({ data }: MessageEvent<ProverMessage>) => {
      const pending = created.pending.get(data.id);
      if (!pending) return;
      if ("progress" in data) return pending.onProgress?.(data.progress);
      created.pending.delete(data.id);
      if ("error" in data) pending.reject(new AleoError("local_proving_failed", undefined, data.error));
      else pending.resolve(data.result as never);
    };
    // A worker that runs out of memory, or whose thread does, ends here.
    worker.onerror = (event) => end(created, new AleoError("local_proving_failed", undefined, event.message));
    session = created;
    created.started = post(
      created,
      { call: "start", options: { assetsUrl: options.assetsUrl, setupUrl: options.setupUrl, threads, gpu } },
      call,
    ).catch((error: unknown) => {
      end(created, new AleoError("local_proving_unavailable", error));
      throw error instanceof AleoError && error.code === "cancelled"
        ? error
        : new AleoError("local_proving_unavailable", error, error instanceof AleoError ? error.detail : undefined);
    });
    created.started.catch(() => undefined);
    return created;
  };

  const request = async <C extends ProverCall>(message: C, call: AleoProverCallOptions = {}) => {
    const current = open(call);
    await current.started;
    return post(current, message, call);
  };

  return {
    warmUp: async (onProgress, signal) => open({ onProgress, signal }).started,
    async load(programs, verifyingKeys = [], call = {}) {
      const current = open(call);
      await current.started;
      const newPrograms = programs.filter((program) => !current.loaded.has(program.source));
      const newKeys = verifyingKeys.filter((key) => !current.loaded.has(key));
      if (newPrograms.length === 0 && newKeys.length === 0) return;
      call.onProgress?.({ stage: "preparing" });
      await post(current, { call: "load", programs: newPrograms, verifyingKeys: newKeys }, call);
      for (const loaded of [...newPrograms.map((program) => program.source), ...newKeys]) current.loaded.add(loaded);
    },
    quote: (authorization, height, call) => request({ call: "quote", authorization, height }, call),
    prove: (proof, call) => request({ call: "prove", request: proof }, call),
    verifyingKey: (program, functionName) => request({ call: "verifyingKey", program, function: functionName }),
    dispose() {
      clearTimeout(idle);
      if (session) end(session, new AleoError("cancelled"));
    },
  };
}
