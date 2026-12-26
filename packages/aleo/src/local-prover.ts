import { AleoError } from "./errors";
import {
  SETUP_CACHE,
  type AleoCall,
  type AleoCircuit,
  type AleoGpuUse,
  type AleoProgramSource,
  type AleoProofQuote,
  type AleoProofRequest,
  type AleoProverProgress,
  type AleoProverSetup,
  type CompiledProver,
  type ProverCall,
  type ProverManifest,
  type ProverMessage,
  type ProverResults,
} from "./prover-protocol";

/** Proves transactions on this device. */
export interface AleoLocalProver {
  /** Absent for browser and unknown implementations: use conservative batch sizes. */
  readonly native?: boolean;
  /** Loads the prover and the setup files it needs, so that a later proof starts at once. */
  warmUp(options?: AleoWarmUpOptions): Promise<AleoProverSetup>;
  /** Adds programs, imports first, and any verifying keys known for their functions. */
  load(
    programs: readonly AleoProgramSource[],
    verifyingKeys?: readonly string[],
    options?: AleoProverCallOptions,
  ): Promise<void>;
  /**
   * Signs a call without proving it, and returns the authorization as JSON. The program has to be loaded first. A call
   * that waits for its turn is not started once `signal` is aborted. The SDK signs instead where this is missing, which
   * blocks the page for seconds the first time.
   */
  authorize?(call: AleoCall, options?: AleoProverCallOptions): Promise<string>;
  quote(authorization: string, height: number, options?: AleoProverCallOptions): Promise<AleoProofQuote>;
  /** Proves a transaction and its fee, verifies both, and returns the transaction as JSON. */
  prove(request: AleoProofRequest, options?: AleoProverCallOptions): Promise<string>;
  /**
   * Builds the proving keys of a function and of those it calls, or of the proof that spent records exist
   * (`"inclusion"`). Proving does so too; doing it earlier makes the first proof faster.
   */
  prepare(circuit: AleoCircuit | "inclusion", call?: AleoProverCallOptions): Promise<void>;
  /** Keeps the prover's memory while it is idle, until the returned function is called. */
  keep(): () => void;
  /** Frees the prover's memory. The next call starts it again. */
  dispose(): void;
}

export interface AleoProverCallOptions {
  onProgress?: (progress: AleoProverProgress) => void;
  signal?: AbortSignal;
}

export interface AleoWarmUpOptions extends AleoProverCallOptions {
  /**
   * The size of the largest circuit to be proven, as in the `setupExponent` of a program's pin. Smaller ones need fewer
   * files: 16 takes 3 MB, 17 takes 16 MB and 19, the default and the most there is, takes 91 MB.
   */
  setupExponent?: number;
  /** After a batch, allow an idle low-memory browser worker to release its heap before a larger proof. */
  reclaimMemory?: boolean;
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
  /** Replaces the worker, in tests and for provers outside the browser. It is not sent private keys. */
  createWorker?: () => Worker;
}

/** More threads than this gain little and cost memory. */
export const MAX_THREADS = 16;
const MAX_EXPONENT = 19;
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
 * How many threads a proof can use here: one per core, up to 16. Without cross-origin isolation (the COOP
 * and COEP headers) it is one, and a proof takes several times as long.
 */
export function aleoProvingThreads(scope: BrowserScope = globalThis as never): number {
  if (!scope.crossOriginIsolated || typeof scope.SharedArrayBuffer === "undefined") return 1;
  return Math.max(1, Math.min(scope.navigator?.hardwareConcurrency || 4, MAX_THREADS));
}

/** Whether the browser still has all setup files for circuits up to a size, so that a preparation downloads none. */
export async function aleoSetupCached(
  { assetsUrl, setupUrl }: Pick<AleoLocalProverOptions, "assetsUrl" | "setupUrl">,
  setupExponent = MAX_EXPONENT,
): Promise<boolean> {
  try {
    // Opening it would create it.
    if (!(await caches.has(SETUP_CACHE))) return false;
    const [cache, manifest] = await Promise.all([caches.open(SETUP_CACHE), fetch(`${assetsUrl}/manifest.json`)]);
    if (!manifest.ok) return false;
    const { setup } = (await manifest.json()) as ProverManifest;
    const files = setup.filter(({ exponent }) => exponent <= setupExponent);
    const found = await Promise.all(files.map(({ name }) => cache.match(`${setupUrl}/${name}`)));
    return found.length > 0 && found.every(Boolean);
  } catch {
    // Some private windows have no cache.
    return false;
  }
}

/** How long a start may go without news: it compiles, tests the GPU and downloads, and only the last reports progress. */
const START_SILENCE_MS = 120_000;
/** Longer than any device takes for a call that will still finish. */
const CALL_MS = 30 * 60_000;

interface Job {
  message: ProverCall;
  /** Changes if its worker is replaced. */
  session: Session;
  /** Runs before `resolve`. */
  done?: (session: Session) => void;
  resolve(value: never): void;
  reject(error: AleoError): void;
  onProgress?: (progress: AleoProverProgress) => void;
}

interface Session {
  worker: Worker;
  lowMemory?: boolean;
  compiled?: CompiledProver;
  /** Calls run one at a time, and wait here, so that one that is cancelled never starts. */
  queue: Job[];
  running?: { id: number; job: Job };
  watchdog?: ReturnType<typeof setTimeout>;
  started: Promise<AleoProverSetup>;
  /** Of its start, for those who wait for it. */
  progress?: AleoProverProgress;
  waiting: Set<AleoProverCallOptions>;
  /** The program editions it has, or will have before its next call, by name. */
  programs: Map<string, AleoProgramSource>;
  verifyingKeys: Set<string>;
  /** The largest circuits it has setup files for. */
  setupExponent: number;
  /** Why it ended. */
  closed?: AleoError;
  /** Whether it only ended to stop a proof, so that other calls go on with the next one. */
  replaced?: boolean;
}

/** Creates a prover that runs in a worker. Nothing is loaded before the first call. */
export function createAleoLocalProver(options: AleoLocalProverOptions): AleoLocalProver {
  const createWorker =
    options.createWorker ??
    (() => new Worker(new URL("./prover.worker.ts", import.meta.url), { type: "module", name: "aleo-prover" }));
  /** Only this package's own worker gets private keys. */
  const signs = !options.createWorker;
  const threads = Math.max(1, Math.min(options.threads ?? aleoProvingThreads(), MAX_THREADS));
  const gpu = options.gpu ?? "auto";
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;

  let session: Session | null = null;
  let nextId = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let keepers = 0;
  /** The largest circuits prepared for so far. */
  let setupExponent = 0;
  /** The session that the next one takes over from. */
  let predecessor: Session | null = null;

  const end = (which: Session, error: AleoError) => {
    if (which.closed) return;
    which.closed = error;
    clearTimeout(which.watchdog);
    which.worker.terminate();
    if (session === which) session = null;
    const jobs = [...(which.running ? [which.running.job] : []), ...which.queue];
    which.running = undefined;
    which.queue = [];
    for (const job of jobs) job.reject(error);
  };

  /** Fails the running call if there is no news from the worker in time. */
  const watch = (which: Session) => {
    clearTimeout(which.watchdog);
    const starting = which.running?.job.message.call === "start";
    which.watchdog = setTimeout(
      () => end(which, new AleoError("local_proving_failed", undefined, "The prover stopped responding")),
      starting ? START_SILENCE_MS : CALL_MS,
    );
  };

  /** Runs the next call. Without one, the memory is freed after a while. */
  const next = (which: Session) => {
    if (which.closed || which.running) return;
    clearTimeout(idle);
    clearTimeout(which.watchdog);
    const job = which.queue.shift();
    if (!job) {
      if (keepers === 0 && Number.isFinite(idleMs)) {
        idle = setTimeout(() => end(which, new AleoError("cancelled")), idleMs);
      }
      return;
    }
    const id = nextId++;
    which.running = { id, job };
    watch(which);
    try {
      which.worker.postMessage({ id, ...job.message });
    } catch (error) {
      which.running = undefined;
      job.reject(new AleoError("local_proving_failed", error));
      next(which);
    }
  };

  const post = <C extends ProverCall>(
    to: Session,
    message: C,
    { onProgress, signal }: AleoProverCallOptions = {},
    done?: Job["done"],
  ): Promise<ProverResults[C["call"]]> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new AleoError("cancelled"));
      if (to.replaced) to = open();
      if (to.closed) return reject(to.closed);
      const abort = () => {
        settled();
        reject(new AleoError("cancelled"));
        const { session: current } = job;
        if (current.running?.job !== job) current.queue = current.queue.filter((queued) => queued !== job);
        // A proof cannot be interrupted, only ended with its worker. Other calls are short.
        else if (message.call === "prove") replace(current);
      };
      const settled = () => signal?.removeEventListener("abort", abort);
      const job: Job = {
        message,
        session: to,
        done,
        resolve: (value) => (settled(), resolve(value)),
        reject: (error) => (settled(), reject(error)),
        onProgress,
      };
      signal?.addEventListener("abort", abort, { once: true });
      to.queue.push(job);
      next(to);
    });

  /** Ends the running call with its worker. Calls that wait, or are yet to come, go to a new one that knows as much. */
  const replace = (old: Session) => {
    const { queue } = old;
    old.queue = [];
    old.replaced = true;
    end(old, new AleoError("cancelled"));
    predecessor = old;
    if (queue.length === 0) return;
    try {
      const fresh = open();
      for (const job of queue) job.session = fresh;
      fresh.queue.push(...queue);
      // They want it to start, whoever else gives up on it.
      fresh.waiting.add({});
    } catch (error) {
      for (const job of queue) job.reject(error as AleoError);
    }
  };

  const open = (exponent = setupExponent || MAX_EXPONENT): Session => {
    if (session) return session;
    const old = predecessor;
    predecessor = null;
    let worker: Worker;
    try {
      worker = createWorker();
    } catch (error) {
      throw new AleoError("local_proving_unavailable", error);
    }
    const created: Session = {
      worker,
      queue: [],
      started: Promise.resolve({ threads, gpu: false }),
      waiting: new Set(),
      programs: new Map(old?.programs),
      verifyingKeys: new Set(old?.verifyingKeys),
      setupExponent: Math.max(exponent, old?.setupExponent ?? 0),
    };
    worker.onmessage = ({ data }: MessageEvent<ProverMessage>) => {
      if (created.running?.id !== data.id) return;
      const { job } = created.running;
      if ("progress" in data) {
        watch(created);
        return job.onProgress?.(data.progress);
      }
      if ("error" in data) {
        const failure = new AleoError("local_proving_failed", undefined, data.error);
        // A module that trapped may hold anything in its memory.
        if (data.fatal) return end(created, failure);
        job.reject(failure);
      } else {
        if (job.message.call === "start") {
          created.lowMemory = (data.result as AleoProverSetup | null)?.lowMemory;
          if (signs && created.lowMemory) created.compiled = data.compiled;
        }
        job.done?.(created);
        job.resolve(data.result as never);
      }
      created.running = undefined;
      next(created);
    };
    // A worker that runs out of memory, or whose thread does, ends here.
    worker.onerror = (event) => end(created, new AleoError("local_proving_failed", undefined, event.message));
    session = created;
    created.started = post(
      created,
      {
        call: "start",
        options: {
          assetsUrl: options.assetsUrl,
          setupUrl: options.setupUrl,
          setupExponent: created.setupExponent,
          ...(old?.compiled && { compiled: old.compiled }),
          threads,
          gpu,
        },
      },
      {
        onProgress(progress) {
          created.progress = progress;
          for (const { onProgress } of created.waiting) onProgress?.(progress);
        },
      },
    ).catch((error: AleoError) => {
      end(created, error);
      throw error.code === "cancelled" ? error : new AleoError("local_proving_unavailable", error, error.detail);
    });
    created.started.catch(() => undefined);
    if (created.programs.size > 0 || created.verifyingKeys.size > 0) {
      const programs = [...created.programs.values()];
      post(created, { call: "load", programs, verifyingKeys: [...created.verifyingKeys] }).catch(() => {
        // The calls that need them load them again, or say what is wrong.
        created.programs.clear();
        created.verifyingKeys.clear();
      });
    }
    return created;
  };

  /** Waits for the start, which goes on as long as anyone does. */
  const start = async (call: AleoProverCallOptions = {}, exponent?: number): Promise<Session> => {
    const { signal } = call;
    if (signal?.aborted) throw new AleoError("cancelled");
    const current = open(exponent);
    const waiting = { ...call };
    current.waiting.add(waiting);
    let abort = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(new AleoError("cancelled"));
      signal?.addEventListener("abort", abort, { once: true });
    });
    try {
      if (current.progress) call.onProgress?.(current.progress);
      await Promise.race([current.started, cancelled]);
      return current;
    } finally {
      signal?.removeEventListener("abort", abort);
      current.waiting.delete(waiting);
      const starting = current.running?.job.message.call === "start";
      if (starting && current.waiting.size === 0 && keepers === 0) end(current, new AleoError("cancelled"));
    }
  };

  const request = async <C extends ProverCall>(message: C, call: AleoProverCallOptions = {}) =>
    post(await start(call), message, call);

  return {
    async warmUp(call = {}) {
      const wanted = Math.min(call.setupExponent ?? MAX_EXPONENT, MAX_EXPONENT);
      // WASM memory never shrinks. Preserve programs and verifying keys using the same replay as
      // cancellation, but never interrupt a proof, queued load or another caller waiting for startup.
      if (
        call.reclaimMemory && !call.signal?.aborted && session?.lowMemory &&
        !session.running && !session.queue.length && !session.waiting.size
      ) {
        replace(session);
      }
      const current = await start(call, wanted);
      if (current.setupExponent < wanted) {
        await post(current, { call: "setup", setupExponent: wanted }, call, (session) => {
          session.setupExponent = Math.max(session.setupExponent, wanted);
        }).catch((error: AleoError) => {
          throw error.code === "cancelled" ? error : new AleoError("local_proving_unavailable", error, error.detail);
        });
      }
      setupExponent = Math.max(setupExponent, wanted);
      return current.started;
    },
    async load(programs, verifyingKeys = [], call = {}) {
      const current = await start(call);
      const nameOf = ({ source, edition }: AleoProgramSource) => `${edition}\n${source}`;
      const newPrograms = programs.filter((program) => !current.programs.has(nameOf(program)));
      const newKeys = verifyingKeys.filter((key) => !current.verifyingKeys.has(key));
      if (newPrograms.length === 0 && newKeys.length === 0) return;
      call.onProgress?.({ stage: "preparing" });
      await post(current, { call: "load", programs: newPrograms, verifyingKeys: newKeys }, call, (session) => {
        for (const program of newPrograms) session.programs.set(nameOf(program), program);
        for (const key of newKeys) session.verifyingKeys.add(key);
      });
    },
    ...(signs && {
      authorize: (call: AleoCall, options?: AleoProverCallOptions) =>
        request({ call: "authorize", request: call }, options),
    }),
    quote: (authorization, height, call) => request({ call: "quote", authorization, height }, call),
    prove: (proof, call) => request({ call: "prove", request: proof }, call),
    prepare: (circuit, call) => request({ call: "prepare", circuit }, call),
    keep() {
      keepers++;
      clearTimeout(idle);
      let kept = true;
      return () => {
        if (!kept) return;
        kept = false;
        keepers--;
        if (session) next(session);
      };
    },
    dispose() {
      clearTimeout(idle);
      predecessor = null;
      if (session) end(session, new AleoError("cancelled"));
    },
  };
}
