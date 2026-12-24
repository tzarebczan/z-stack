/**
 * Runs the prover's WebAssembly, whose calls block for seconds. Its files are loaded by URL rather than bundled: they are
 * large, and most users never need them.
 */
import {
  SETUP_CACHE,
  type AleoProofQuote,
  type AleoProverProgress,
  type AleoProverSetup,
  type ProverCall,
  type ProverManifest,
  type ProverMessage,
  type ProverStart,
  type SetupFile,
} from "./prover-protocol";
import type { GpuScope, GpuStart } from "./gpu.worker";

interface WasmProver {
  missingSetupFiles(exponent: number): string;
  addSetupFile(name: string, bytes: Uint8Array): void;
  addVerifyingKey(key: string): void;
  addProgram(source: string, edition: number): void;
  prepare(program: string, functionName: string): void;
  prepareInclusion(): void;
  /** Only in the builds with threads. */
  tryGpu?(always: boolean): boolean;
  gpuEnabled?(): boolean;
  gpuWindows?(): number;
  authorize(privateKey: string, program: string, functionName: string, inputs: string[]): string;
  quote(authorization: string, height: number): string;
  prove(
    authorization: string,
    fee: string | undefined,
    height: number,
    stateRoot: string | undefined,
    paths: string[],
  ): string;
}

interface WasmModule {
  default(options: { module_or_path: Promise<Response>; memory?: WebAssembly.Memory }): Promise<unknown>;
  /** Only in the builds with threads. */
  initThreadPool?(threads: number): Promise<void>;
  calibrate(): string;
  gpuControl?(): number;
  AleoProver: new () => WasmProver;
}

/** Setup files fetched at a time, and the most bytes of them held in memory until their turn. */
const DOWNLOADS = 6;
const DOWNLOAD_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_ATTEMPTS = 4;
/** A download without news for this long is started again. */
const STALL_MS = 20_000;
const PROGRESS_MS = 100;
const THREADS_MS = 30_000;
/** Compiling the shader can take a while, but a GPU that takes longer is not worth waiting for. */
const GPU_MS = 30_000;
/** The most memory to reserve, in pages. Phones refuse large shared reservations, so smaller ones follow. */
const MAXIMUM_PAGES = [65536, 49152, 32768, 24576];

const scope = globalThis as unknown as {
  postMessage(message: ProverMessage): void;
  onmessage: ((event: MessageEvent<{ id: number } & ProverCall>) => void) | null;
};

let prover: WasmProver | undefined;
/** Adds the files for larger circuits. */
let setUp: ((exponent: number, report: (progress: AleoProverProgress) => void) => Promise<void>) | undefined;
/** Runs the GPU's share, and holds its memory. */
let gpuWorker: Worker | undefined;

/** Whether this engine has the relaxed SIMD instructions: a module with one `f64x2.relaxed_madd`. */
function hasRelaxedSimd(): boolean {
  return WebAssembly.validate(
    new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 8, 1, 96, 3, 123, 123, 123, 1, 123, 3, 2, 1, 0, 10, 13, 1, 11, 0, 32, 0, 32,
      1, 32, 2, 253, 135, 2, 11,
    ]),
  );
}

function reserveMemory(initial: number): WebAssembly.Memory {
  let failure: unknown;
  for (const maximum of MAXIMUM_PAGES) {
    try {
      return new WebAssembly.Memory({ initial, maximum, shared: true });
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

async function openCache(): Promise<Cache | undefined> {
  try {
    return await caches.open(SETUP_CACHE);
  } catch {
    // Unavailable in some private windows. The files are then fetched every time.
    return undefined;
  }
}

/** Browsers do not say so when they refuse a thread, for example over its page's headers. */
function within<T>(ms: number, promise: Promise<T>, otherwise: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(otherwise)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function start(options: ProverStart, report: (progress: AleoProverProgress) => void): Promise<AleoProverSetup> {
  // This code gets private keys. The page's CSP keeps the module's import from being redirected elsewhere.
  const assets = new URL(options.assetsUrl, self.location.href);
  if (!/^https?:$/.test(assets.protocol) || assets.origin !== self.origin) {
    throw new Error("The prover's files have to come from the page's own origin");
  }
  const assetsUrl = assets.href.replace(/\/$/, "");
  const manifestResponse = await fetch(`${assetsUrl}/manifest.json`, { redirect: "error" });
  if (!manifestResponse.ok) throw new Error(`The prover's files are missing (HTTP ${manifestResponse.status})`);
  const manifest = (await manifestResponse.json()) as ProverManifest;
  const smaller = manifest.setup.filter((file) => file.exponent <= options.setupExponent);
  const addSetup = fetchSetup(smaller, options.setupUrl, report);
  const build = hasRelaxedSimd() ? "relaxed" : "simd";
  const single = options.threads === 1;
  const directory = `${assetsUrl}/${build}${single ? "-single" : ""}`;
  const wasm = (await import(/* @vite-ignore */ /* webpackIgnore: true */ `${directory}/aleo_prover.js`)) as WasmModule;
  const memory = single ? undefined : reserveMemory(manifest.initialPages[build]);
  const binary = fetch(`${directory}/aleo_prover_bg.wasm`, { redirect: "error" });
  await wasm.default({ module_or_path: binary, memory });
  if (!single) await within(THREADS_MS, wasm.initThreadPool!(options.threads), "The prover's threads did not start");
  wasm.calibrate();
  const gpu = memory && options.gpu !== "off" ? startGpu({ memory, control: wasm.gpuControl!() }) : undefined;
  const created = new wasm.AleoProver();
  await addSetup(created, options.setupExponent);
  const ready = gpu !== undefined && (await within(GPU_MS, gpu.ready, "").catch(() => false));
  const useGpu = ready && created.tryGpu!(options.gpu === "always");
  // It may still have work, and holds on to the GPU.
  if (useGpu) gpuWorker = gpu.worker;
  else gpu?.worker.terminate();
  setUp = async (exponent, report) => {
    // Not those of an earlier call that failed halfway.
    const missing = JSON.parse(created.missingSetupFiles(exponent)) as { name: string }[];
    const files = manifest.setup.filter(({ name }) => missing.some((file) => file.name === name));
    await fetchSetup(files, options.setupUrl, report)(created, exponent);
  };
  prover = created;
  return { threads: options.threads, gpu: useGpu };
}

/** Starts the worker that runs the GPU's share, and says whether this device has a GPU it can use. */
function startGpu(options: GpuStart): { worker: Worker; ready: Promise<boolean> } | undefined {
  if (!(navigator as GpuScope).gpu) return undefined;
  let worker: Worker | undefined;
  try {
    const started = new Worker(new URL("./gpu.worker.ts", import.meta.url), { type: "module", name: "aleo-gpu" });
    worker = started;
    const ready = new Promise<boolean>((resolve) => {
      started.onmessage = ({ data }: MessageEvent<boolean>) => resolve(data);
      started.onerror = () => resolve(false);
    });
    started.postMessage(options);
    return { worker, ready };
  } catch {
    // Proving works without it.
    worker?.terminate();
    return undefined;
  }
}

/** Fetches setup files, from the cache where possible, while the module that checks them is still being compiled. */
function fetchSetup(files: readonly SetupFile[], setupUrl: string, report: (progress: AleoProverProgress) => void) {
  const cache = openCache();
  /** Ends the other downloads once one has failed. */
  const failed = new AbortController();
  /** The files that the cache has. The others are reported as they arrive. */
  const cached = Promise.all(
    // One that cannot be read is fetched again.
    files.map(async ({ name }) => (await cache)?.match(`${setupUrl}/${name}`).catch(() => undefined)),
  );
  let totalBytes = 0;
  let loadedBytes = 0;
  let reported = 0;
  const count = (bytes: number) => {
    loadedBytes += bytes;
    if (performance.now() - reported < PROGRESS_MS && loadedBytes < totalBytes) return;
    reported = performance.now();
    report({ stage: "downloading", loadedBytes, totalBytes });
    // What is left takes a moment: checking them, and trying the GPU.
    if (loadedBytes === totalBytes) report({ stage: "preparing" });
  };
  const fetchFile = (file: SetupFile) => download(`${setupUrl}/${file.name}`, file.size, count, failed.signal);
  /** Removes a file that turned out to be useless from the cache, and fetches it. */
  const refetch = async (file: SetupFile) => {
    totalBytes += file.size;
    await (await cache)?.delete(`${setupUrl}/${file.name}`).catch(() => undefined);
    return fetchFile(file);
  };
  const load = async (index: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; cached: boolean }> => {
    const file = files[index]!;
    const hits = await cached;
    const hit = hits[index];
    if (!hit) return { bytes: await fetchFile(file), cached: false };
    try {
      return { bytes: new Uint8Array(await hit.arrayBuffer()), cached: true };
    } catch {
      return { bytes: await refetch(file), cached: false };
    }
  };

  void cached.then((hits) => {
    for (const [index, { size }] of files.entries()) if (!hits[index]) totalBytes += size;
    if (totalBytes === 0) report({ stage: "preparing" });
  });

  const pending: Array<ReturnType<typeof load>> = [];
  let running = 0;
  let heldBytes = 0;
  /** Starts as many downloads as there is room for. One is always allowed, however large. */
  const fill = () => {
    while (pending.length < files.length && !failed.signal.aborted) {
      const file = files[pending.length]!;
      const room = running < DOWNLOADS && heldBytes + file.size <= DOWNLOAD_BYTES;
      if (!room && heldBytes > 0) return;
      running++;
      heldBytes += file.size;
      const next = load(pending.length);
      pending.push(next);
      next.then(
        () => {
          running--;
          fill();
        },
        // The first of these is reported, as soon as its turn comes.
        (error: unknown) => failed.abort(error),
      );
    }
  };
  fill();

  /** Checks and adds all of them. */
  return async (created: WasmProver, exponent: number): Promise<void> => {
    const kept: Promise<unknown>[] = [];
    for (const [index, file] of files.entries()) {
      // It may wait for room, which the files before it take until the cache has them.
      if (!pending[index]) await Promise.all(kept);
      // Nothing starts after a failure.
      if (!pending[index]) throw failed.signal.reason;
      let { bytes, cached } = await pending[index];
      pending[index] = undefined as never;
      const url = `${setupUrl}/${file.name}`;
      try {
        try {
          created.addSetupFile(file.name, bytes);
        } catch (error) {
          if (!cached || error instanceof WebAssembly.RuntimeError) throw error;
          cached = false;
          bytes = await refetch(file);
          created.addSetupFile(file.name, bytes);
        }
      } catch (error) {
        failed.abort(error);
        throw error;
      }
      const release = () => {
        heldBytes -= file.size;
        fill();
      };
      // Only bytes that passed the check are kept. A full disk is no reason to stop.
      if (cached) release();
      else {
        const put = cache.then((opened) => opened?.put(url, new Response(bytes)));
        kept.push(put.catch(() => undefined).then(release));
      }
    }
    if (created.missingSetupFiles(exponent) !== "[]") throw new Error("The prover's files do not belong together");
    // The next call may block this worker for a while.
    await Promise.all(kept);
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fetches a file, again if the connection or the server fails. */
async function download(
  url: string,
  size: number,
  count: (bytes: number) => void,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  for (let attempt = 1; ; attempt++) {
    let counted = 0;
    try {
      return await downloadOnce(url, size, (bytes) => {
        counted += bytes;
        count(bytes);
      }, signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (attempt === DOWNLOAD_ATTEMPTS || (error instanceof DownloadError && !error.temporary)) throw error;
      count(-counted);
    }
    await wait(1000 * 2 ** attempt);
  }
}

class DownloadError extends Error {
  constructor(
    message: string,
    readonly temporary: boolean,
  ) {
    super(message);
  }
}

async function downloadOnce(
  url: string,
  size: number,
  count: (bytes: number) => void,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const stalled = new AbortController();
  const stop = () => stalled.abort();
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  let timer = setTimeout(stop, STALL_MS);
  try {
    const response = await fetch(url, { credentials: "omit", signal: stalled.signal });
    if (!response.ok || !response.body) {
      const temporary = response.status >= 500 || response.status === 429 || response.status === 408;
      throw new DownloadError(`Proving keys are unavailable (HTTP ${response.status})`, temporary);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      clearTimeout(timer);
      timer = setTimeout(stop, STALL_MS);
      if (at + value.length > size) {
        await reader.cancel();
        throw new DownloadError("A proving key file has the wrong size", false);
      }
      bytes.set(value, at);
      at += value.length;
      count(value.length);
    }
    if (at !== size) throw new DownloadError("A proving key file is incomplete", true);
    return bytes;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

async function run(message: ProverCall, report: (progress: AleoProverProgress) => void): Promise<unknown> {
  if (message.call === "start") return start(message.options, report);
  if (!prover) throw new Error("The prover has not started");
  switch (message.call) {
    case "setup":
      return setUp!(message.setupExponent, report);
    case "load":
      for (const key of message.verifyingKeys) prover.addVerifyingKey(key);
      for (const program of message.programs) prover.addProgram(program.source, program.edition);
      return undefined;
    case "authorize": {
      const { privateKey, program, function: name, inputs } = message.request;
      return prover.authorize(privateKey, program, name, [...inputs]);
    }
    case "quote": {
      const quote = JSON.parse(prover.quote(message.authorization, message.height)) as {
        executionId: string;
        microcredits: number;
        commitments: string[];
      };
      return { ...quote, microcredits: BigInt(quote.microcredits) } satisfies AleoProofQuote;
    }
    case "prove": {
      const { authorization, fee, height, stateRoot, statePaths } = message.request;
      report({ stage: "proving" });
      const before = prover.gpuWindows?.() ?? 0;
      const transaction = prover.prove(authorization, fee, height, stateRoot, [...statePaths]);
      report({ stage: "proving", gpuWindows: (prover.gpuWindows?.() ?? 0) - before });
      return transaction;
    }
    case "prepare":
      if (message.circuit === "inclusion") return prover.prepareInclusion();
      return prover.prepare(message.circuit.program, message.circuit.function);
  }
}

/** The prover gives up on a GPU that failed, which then need not hold its memory. */
function releaseUnusedGpu(): void {
  try {
    if (!gpuWorker || prover!.gpuEnabled!()) return;
  } catch {
    // Nothing works after a trap.
  }
  gpuWorker!.terminate();
  gpuWorker = undefined;
}

/** Calls run one after the other. */
let queue: Promise<unknown> = Promise.resolve();

scope.onmessage = ({ data }) => {
  const report = (progress: AleoProverProgress) => scope.postMessage({ id: data.id, progress });
  queue = queue.then(async () => {
    try {
      scope.postMessage({ id: data.id, result: await run(data, report) });
    } catch (error) {
      // A call that Rust refuses throws a plain error. A trap, or memory that ran out, does not.
      const fatal = error instanceof WebAssembly.RuntimeError || error instanceof RangeError;
      scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error), fatal });
    }
    releaseUnusedGpu();
  });
};
