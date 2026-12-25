// Bench-only facade over the original wasm-bindgen module. The package worker still chooses the
// kernel, loads and checks setup, runs the GPU trial and forwards proofs for local verification.
import init, * as engine from './engine.js';
export * from './engine.js';

const build = new URL('.', import.meta.url).pathname.split('/').at(-2);
const since = start => Math.round(performance.now() - start);
let memory;
let wasmMs, poolMs, kernel, calibrationMs, initMs, trialMs;
let setupMs = 0;

export default async function start(options) {
  const start = performance.now();
  memory = options.memory;
  const result = await init(options);
  wasmMs = since(start);
  return result;
}

export async function initThreadPool(threads) {
  const start = performance.now();
  await engine.initThreadPool(threads);
  poolMs = since(start);
}

export function calibrate() {
  const start = performance.now();
  kernel = engine.calibrate();
  calibrationMs = since(start);
  return kernel;
}

export class AleoProver extends engine.AleoProver {
  constructor() {
    const start = performance.now();
    super();
    initMs = since(start);
  }
  addSetupFile(...args) {
    const start = performance.now();
    super.addSetupFile(...args);
    setupMs += performance.now() - start;
  }
  tryGpu(always) {
    const start = performance.now();
    const accepted = super.tryGpu(always);
    trialMs = since(start);
    return accepted;
  }
  addProgram(...args) {
    super.addProgram(...args);
    // Fetch and compilation overlap one another and the setup downloads. Do not add them up.
    const resources = performance.getEntriesByType('resource');
    const wasm = resources.find(r => r.name.endsWith('.wasm'));
    const setup = resources.filter(r => new URL(r.name).pathname.startsWith('/setup/'));
    const downloadsMs = setup.length ? Math.round(Math.max(...setup.map(r => r.responseEnd)) - Math.min(...setup.map(r => r.startTime))) : null;
    postMessage({ bench: { build, kernel, wasmMs, wasmFetchMs: wasm && Math.round(wasm.duration), poolMs,
      calibrationMs, initMs, downloadsMs, setupMs: Math.round(setupMs), trialMs: trialMs ?? null } });
  }
  prove(...args) {
    const transaction = super.prove(...args);
    postMessage({ sample: { wasmMiB: Math.round(memory.buffer.byteLength / 1048576), gpuEnabled: this.gpuEnabled() } });
    return transaction;
  }
}
