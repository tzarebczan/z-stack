/**
 * Runs the prover's WebAssembly, whose calls block for seconds. Its files are loaded by URL rather than bundled: they are
 * large, and most users never need them.
 */
import {
  SETUP_CACHE,
  type AleoProofQuote,
  type AleoProverProgress,
  type AleoProverSetup,
  type CompiledProver,
  type ProverCall,
  type ProverManifest,
  type ProverMessage,
  type ProverStart,
  type SetupFile,
} from "./prover-protocol";
import type { GpuReadyMessage, GpuScope, GpuStart } from "./gpu.worker";

interface WasmProver {
  missingSetupFiles(exponent: number): string;
  addSetupFile(name: string, bytes: Uint8Array): void;
  addVerifyingKey(key: string): void;
  addProgram(source: string, edition: number): void;
  prepare(program: string, functionName: string): void;
  prepareInclusion(): void;
  /** Only in the builds with threads. */
  tryGpu?(always: boolean): boolean;
  enableGpu?(share: number, always: boolean): void;
  gpuShare?(): number;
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
  default(options: { module_or_path: Promise<Response> | WebAssembly.Module; memory?: WebAssembly.Memory }): Promise<unknown>;
  /** Only in the builds with threads. */
  initThreadPool?(threads: number): Promise<void>;
  calibrate(): string;
  setLowMemory?(enabled: boolean): void;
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
/** Most we wait inside `start()` for a background GPU compile when `gpu !== "always"`. */
const GPU_START_WAIT_MS = 1_500;
const GPU_VERDICT_PREFIX = "https://aleo-gpu-verdict.local/v1/";
/** The most memory to reserve, in pages (64 KiB). Phones & iOS Safari refuse large shared reservations, so smaller ones follow down to 1 GiB. */
const MAXIMUM_PAGES = [65536, 49152, 32768, 24576, 16384];

interface GpuVerdict {
  readonly accepted: boolean;
  readonly share: number;
}

const scope = globalThis as unknown as {
  postMessage(message: ProverMessage): void;
  onmessage: ((event: MessageEvent<{ id: number } & ProverCall>) => void) | null;
};

let prover: WasmProver | undefined;
let compiled: CompiledProver | undefined;
/** Adds the files for larger circuits. */
let setUp: ((exponent: number, report: (progress: AleoProverProgress) => void) => Promise<void>) | undefined;
/** Runs the GPU's share, and holds its memory. */
let gpuWorker: Worker | undefined;
/** Background GPU still compiling after `start()`, attached lazily before the next `prove()`. */
let pendingGpu: { worker: Worker; ready: Promise<GpuReadyMessage>; always: boolean; settled?: GpuReadyMessage } | undefined;

async function readGpuVerdict(key: string): Promise<GpuVerdict | undefined> {
  try {
    const cache = await openCache();
    const hit = await cache?.match(`${GPU_VERDICT_PREFIX}${encodeURIComponent(key)}`);
    if (!hit) return undefined;
    const data = (await hit.json()) as Partial<GpuVerdict>;
    if (typeof data.accepted === "boolean" && typeof data.share === "number") {
      return { accepted: data.accepted, share: data.share };
    }
  } catch {
    // Ignore cache read failures.
  }
  return undefined;
}

async function writeGpuVerdict(key: string, verdict: GpuVerdict): Promise<void> {
  try {
    const cache = await openCache();
    await cache?.put(
      `${GPU_VERDICT_PREFIX}${encodeURIComponent(key)}`,
      new Response(JSON.stringify(verdict), { headers: { "Content-Type": "application/json" } }),
    );
  } catch {
    // Ignore cache write failures.
  }
}

async function attachGpu(
  target: WasmProver,
  worker: Worker,
  info: GpuReadyMessage,
  always: boolean,
): Promise<boolean> {
  if (!info.ready) {
    worker.terminate();
    return false;
  }
  const cacheKey = info.adapterKey ? `${info.shaderVersion}:${info.adapterKey}` : undefined;
  if (cacheKey && !always && target.enableGpu) {
    const cached = await readGpuVerdict(cacheKey);
    if (cached) {
      if (cached.accepted && cached.share >= 0.1) {
        target.enableGpu(cached.share, false);
        gpuWorker = worker;
        return true;
      }
      worker.terminate();
      return false;
    }
  }
  const useGpu = target.tryGpu!(always);
  if (cacheKey && !always) {
    const share = useGpu ? (target.gpuShare?.() ?? 0.35) : 0;
    void writeGpuVerdict(cacheKey, { accepted: useGpu, share });
  }
  if (useGpu) gpuWorker = worker;
  else worker.terminate();
  return useGpu;
}

/** Whether this engine has the relaxed SIMD instructions: a module with one `f64x2.relaxed_madd`. */
function hasRelaxedSimd(): boolean {
  return WebAssembly.validate(
    new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 8, 1, 96, 3, 123, 123, 123, 1, 123, 3, 2, 1, 0, 10, 13, 1, 11, 0, 32, 0, 32,
      1, 32, 2, 253, 135, 2, 11,
    ]),
  );
}

function reserveMemory(initial: number): { memory: WebAssembly.Memory; maxPages: number } {
  let failure: unknown;
  for (const maximum of MAXIMUM_PAGES) {
    try {
      return { memory: new WebAssembly.Memory({ initial, maximum, shared: true }), maxPages: maximum };
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

/**
 * Picks high-RAM fast mode on desktop browsers with comfortable headroom, and enables `< 1 GiB` low-memory
 * mode on mobile browsers (iOS/Android — where sequential large jobs & 1-slot base cache both save ~450 MiB
 * and avoid big.LITTLE cache thrashing), `<= 4 GB` devices, or whenever `WebAssembly.Memory` only granted `<= 1.5 GiB`.
 */
function shouldUseLowMemory(maxPages: number | undefined): boolean {
  const nav = navigator as GpuScope;
  const ua = nav.userAgent ?? "";
  const mobile = nav.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
  const lowDeviceMem = typeof nav.deviceMemory === "number" && nav.deviceMemory <= 4;
  const tightHeap = maxPages !== undefined && maxPages <= 24576;
  return mobile || lowDeviceMem || tightHeap;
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
  const single = options.threads === 1;
  // Spawn the GPU worker before fetching/compiling WASM so WebGPU shader compilation overlaps with startup.
  const gpu = !single && options.gpu !== "off" ? spawnGpu() : undefined;
  const manifestResponse = await fetch(`${assetsUrl}/manifest.json`, { redirect: "error" });
  if (!manifestResponse.ok) {
    gpu?.worker.terminate();
    throw new Error(`The prover's files are missing (HTTP ${manifestResponse.status})`);
  }
  const manifest = (await manifestResponse.json()) as ProverManifest;
  const smaller = manifest.setup.filter((file) => file.exponent <= options.setupExponent);
  const addSetup = fetchSetup(smaller, options.setupUrl, report);
  const build = hasRelaxedSimd() ? "relaxed" : "simd";
  const directory = `${assetsUrl}/${build}${single ? "-single" : ""}`;
  const wasm = (await import(/* @vite-ignore */ /* webpackIgnore: true */ `${directory}/aleo_prover.js`)) as WasmModule;
  const reserved = single ? undefined : reserveMemory(manifest.initialPages[build]);
  const memory = reserved?.memory;
  const lowMemory = shouldUseLowMemory(reserved?.maxPages);
  const url = `${directory}/aleo_prover_bg.wasm`;
  const sha256 = manifest.files?.[build + "/aleo_prover_bg.wasm"];
  if (lowMemory && !single && sha256 && /^[0-9a-f]{64}$/.test(sha256)) {
    // A fresh manifest must still select exactly the same code. Bind the first
    // compile to its advertised digest, then share only the immutable module
    // with the next worker. Each instance still gets a new heap and Rayon pool.
    const previous = options.compiled;
    if (previous?.url === url && previous.sha256 === sha256) {
      compiled = previous;
    } else {
      const digest = btoa(sha256.replace(/../g, (byte) => String.fromCharCode(parseInt(byte, 16))));
      const response = await fetch(url, { redirect: "error", integrity: "sha256-" + digest });
      if (!response.ok) throw new Error("The prover's binary is unavailable");
      const module = response.headers.get("Content-Type") === "application/wasm" && WebAssembly.compileStreaming
        ? await WebAssembly.compileStreaming(response)
        : await WebAssembly.compile(await response.arrayBuffer());
      compiled = { url, sha256, module };
    }
    await wasm.default({ module_or_path: compiled.module, memory });
  } else {
    await wasm.default({ module_or_path: fetch(url, { redirect: "error" }), memory });
  }
  wasm.setLowMemory?.(lowMemory);
  // Overlap spawning the Rayon worker pool with creating the prover and loading/verifying the 91 MB setup files.
  const poolReady = single
    ? undefined
    : within(THREADS_MS, wasm.initThreadPool!(options.threads), "The prover's threads did not start");
  if (gpu && memory) gpu.worker.postMessage({ memory, control: wasm.gpuControl!() } satisfies GpuStart);
  const created = new wasm.AleoProver();
  await addSetup(created, options.setupExponent);
  if (poolReady) await poolReady;
  wasm.calibrate();
  let useGpu = false;
  if (gpu && memory) {
    const always = options.gpu === "always";
    const waitMs = always ? GPU_MS : GPU_START_WAIT_MS;
    const info = await within(waitMs, gpu.ready, "").catch(() => undefined);
    if (info) {
      useGpu = await attachGpu(created, gpu.worker, info, always);
    } else if (always) {
      gpu.worker.terminate();
    } else {
      // Still compiling in the background; let prepare() run immediately and attach before prove() if ready.
      const pending = { worker: gpu.worker, ready: gpu.ready, always, settled: undefined as GpuReadyMessage | undefined };
      void gpu.ready.then((settled) => {
        pending.settled = settled;
      });
      pendingGpu = pending;
    }
  }
  setUp = async (exponent, report) => {
    // Not those of an earlier call that failed halfway.
    const missing = JSON.parse(created.missingSetupFiles(exponent)) as { name: string }[];
    const files = manifest.setup.filter(({ name }) => missing.some((file) => file.name === name));
    await fetchSetup(files, options.setupUrl, report)(created, exponent);
  };
  prover = created;
  return { threads: options.threads, gpu: useGpu, lowMemory };
}

/** Spawns the GPU worker early so it compiles its shader while WASM and setup load. */
function spawnGpu(): { worker: Worker; ready: Promise<GpuReadyMessage> } | undefined {
  if (!(navigator as GpuScope).gpu) return undefined;
  let worker: Worker | undefined;
  try {
    const started = new Worker(new URL("./gpu.worker.ts", import.meta.url), { type: "module", name: "aleo-gpu" });
    worker = started;
    const ready = new Promise<GpuReadyMessage>((resolve) => {
      started.onmessage = ({ data }: MessageEvent<GpuReadyMessage | boolean>) =>
        resolve(typeof data === "boolean" ? { ready: data, shaderVersion: "" } : data);
      started.onerror = () => resolve({ ready: false, shaderVersion: "" });
    });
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
      if (pendingGpu?.settled) {
        const { worker, settled, always } = pendingGpu;
        pendingGpu = undefined;
        await attachGpu(prover, worker, settled, always);
      }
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
      const result = await run(data, report);
      if (data.call === "start" && compiled) {
        try {
          scope.postMessage({ id: data.id, result, compiled });
        } catch {
          // A browser that can't clone modules can still start the next worker from its URL.
          scope.postMessage({ id: data.id, result });
        }
      } else {
        scope.postMessage({ id: data.id, result });
      }
    } catch (error) {
      // A call that Rust refuses throws a plain error. A trap, or memory that ran out, does not.
      const fatal = error instanceof WebAssembly.RuntimeError || error instanceof RangeError;
      scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error), fatal });
    }
    releaseUnusedGpu();
  });
};
