/**
 * Runs the prover's WebAssembly, whose calls block for seconds. Its files are loaded by URL rather than bundled: they are
 * large, and most users never need them.
 */
import type {
  AleoProofQuote,
  AleoProverProgress,
  AleoProverSetup,
  ProverCall,
  ProverMessage,
  ProverStart,
} from "./prover-protocol";
import type { GpuScope, GpuStart } from "./gpu.worker";

interface WasmProver {
  missingSetupFiles(): string;
  addSetupFile(name: string, bytes: Uint8Array): void;
  addVerifyingKey(key: string): void;
  verifyingKey(program: string, functionName: string): string;
  addProgram(source: string, edition: number): void;
  /** Only in the builds with threads. */
  tryGpu?(always: boolean): boolean;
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
  default(options: { module_or_path: string; memory?: WebAssembly.Memory }): Promise<unknown>;
  /** Only in the builds with threads. */
  initThreadPool?(threads: number): Promise<void>;
  calibrate(): string;
  gpuControl?(): number;
  AleoProver: new () => WasmProver;
}

interface Manifest {
  /** Pages of 64 KB each build with threads starts with. */
  readonly initialPages: Readonly<Record<"relaxed" | "simd", number>>;
}

interface SetupFile {
  readonly name: string;
  readonly size: number;
}

const SETUP_CACHE = "aleo-setup-v1";
/** Setup files fetched at a time. Each is held in memory until its turn. */
const DOWNLOADS = 3;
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
  const manifestResponse = await fetch(`${options.assetsUrl}/manifest.json`);
  if (!manifestResponse.ok) throw new Error(`The prover's files are missing (HTTP ${manifestResponse.status})`);
  const manifest = (await manifestResponse.json()) as Manifest;
  const build = hasRelaxedSimd() ? "relaxed" : "simd";
  const single = options.threads === 1;
  const directory = `${options.assetsUrl}/${build}${single ? "-single" : ""}`;
  const wasm = (await import(/* @vite-ignore */ /* webpackIgnore: true */ `${directory}/aleo_prover.js`)) as WasmModule;
  const memory = single ? undefined : reserveMemory(manifest.initialPages[build]);
  await wasm.default({ module_or_path: `${directory}/aleo_prover_bg.wasm`, memory });
  if (!single) await within(THREADS_MS, wasm.initThreadPool!(options.threads), "The prover's threads did not start");
  wasm.calibrate();
  const gpu = memory && options.gpu !== "off" ? startGpu({ memory, control: wasm.gpuControl!() }) : false;
  const created = new wasm.AleoProver();
  await addSetup(created, options.setupUrl, report);
  const useGpu = (gpu && (await within(GPU_MS, gpu, "").catch(() => false))) && created.tryGpu!(options.gpu === "always");
  prover = created;
  return { threads: options.threads, gpu: useGpu };
}

/** Starts the worker that runs the GPU's share. Resolves to whether this device has a GPU it can use. */
function startGpu(options: GpuStart): Promise<boolean> | false {
  if (!(navigator as GpuScope).gpu) return false;
  return new Promise((resolve) => {
    const worker = new Worker(new URL("./gpu.worker.ts", import.meta.url), { type: "module", name: "aleo-gpu" });
    worker.onmessage = ({ data }: MessageEvent<boolean>) => {
      if (!data) worker.terminate();
      resolve(data);
    };
    worker.onerror = () => resolve(false);
    worker.postMessage(options);
  });
}

/** Fetches the setup files this device does not have, and checks and adds all of them. */
async function addSetup(
  created: WasmProver,
  setupUrl: string,
  report: (progress: AleoProverProgress) => void,
): Promise<void> {
  const files = JSON.parse(created.missingSetupFiles()) as SetupFile[];
  const cache = await openCache();
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  let loadedBytes = 0;
  const count = (bytes: number) => {
    loadedBytes += bytes;
    report({ stage: "downloading", loadedBytes, totalBytes });
  };

  const load = async (file: SetupFile): Promise<{ bytes: Uint8Array<ArrayBuffer>; cached: boolean }> => {
    const url = `${setupUrl}/${file.name}`;
    const hit = await cache?.match(url);
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      count(file.size);
      return { bytes, cached: true };
    }
    return { bytes: await download(url, file.size, count), cached: false };
  };

  const pending: Array<ReturnType<typeof load>> = [];
  for (const [index, file] of files.entries()) {
    while (pending.length < Math.min(index + DOWNLOADS, files.length)) {
      const next = load(files[pending.length]!);
      // Reported when its turn comes.
      next.catch(() => undefined);
      pending.push(next);
    }
    const { bytes, cached } = await pending[index]!;
    pending[index] = undefined as never;
    const url = `${setupUrl}/${file.name}`;
    try {
      created.addSetupFile(file.name, bytes);
    } catch (error) {
      if (cached) await cache?.delete(url);
      throw error;
    }
    // Only bytes that passed the check are kept. A full disk is no reason to stop.
    if (!cached) await cache?.put(url, new Response(bytes)).catch(() => undefined);
  }
}

async function download(
  url: string,
  size: number,
  count: (bytes: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok || !response.body) throw new Error(`Proving keys are unavailable (HTTP ${response.status})`);
  const bytes = new Uint8Array(size);
  let at = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > size) {
      await reader.cancel();
      throw new Error("A proving key file has the wrong size");
    }
    bytes.set(value, at);
    at += value.length;
    count(value.length);
  }
  if (at !== size) throw new Error("A proving key file is incomplete");
  return bytes;
}

async function run(message: ProverCall, report: (progress: AleoProverProgress) => void): Promise<unknown> {
  if (message.call === "start") return start(message.options, report);
  if (!prover) throw new Error("The prover has not started");
  switch (message.call) {
    case "load":
      for (const key of message.verifyingKeys) {
        try {
          prover.addVerifyingKey(key);
        } catch {
          // Without it the first proof takes longer, no more.
        }
      }
      for (const program of message.programs) prover.addProgram(program.source, program.edition);
      return undefined;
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
      return prover.prove(authorization, fee, height, stateRoot, [...statePaths]);
    }
    case "verifyingKey":
      return prover.verifyingKey(message.program, message.function);
  }
}

/** Calls run one after the other. */
let queue: Promise<unknown> = Promise.resolve();

scope.onmessage = ({ data }) => {
  const report = (progress: AleoProverProgress) => scope.postMessage({ id: data.id, progress });
  queue = queue.then(async () => {
    try {
      scope.postMessage({ id: data.id, result: await run(data, report) });
    } catch (error) {
      scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
    }
  });
};
