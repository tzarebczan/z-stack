#!/usr/bin/env node
// Runs the checks in a wasm file built from this directory, then times both kernels on one thread.
//   node check.mjs <file.wasm> [--times]
import { readFileSync } from "node:fs";

const module = await WebAssembly.compile(readFileSync(process.argv[2]));
const imports = {};
for (const { module: from, name } of WebAssembly.Module.imports(module)) {
  (imports[from] ??= {})[name] = () => {
    throw new Error(`unexpected call of ${from}.${name}`);
  };
}
const kernels = ["integer", "floating-point"];
for (const [kernel, name] of kernels.entries()) {
  const { exports: wasm } = await WebAssembly.instantiate(module, imports);
  if (!wasm.choose(kernel)) {
    console.log(`${name}: not available here`);
    continue;
  }
  for (let log = 8; log <= 14; log++) wasm.check_transform(log);
  wasm.check_powers();
  wasm.check_fr_ops();
  for (const [count, kind] of [[256, 0], [257, 0], [1000, 0], [1000, 2], [5000, 1], [20000, 0]]) wasm.check_msm(count, kind);
  // Low-memory path: exact block, single-point tail, and multiple blocks with sparse terms.
  for (const [count, kind] of [[65536, 0], [65537, 0], [131333, 1]]) wasm.check_msm(count, kind);
  wasm.check_identity();
  console.log(`${name}: all checks passed`);
  if (!process.argv.includes("--times")) continue;
  wasm.prepare_times(16);
  for (const what of ["time_msm", "time_transform"]) {
    let best = Infinity;
    for (let i = 0; i < 4; i++) {
      const start = performance.now();
      wasm[what]();
      best = Math.min(best, performance.now() - start);
    }
    console.log(`${name}: ${what} of 2^16 took ${best.toFixed(0)} ms`);
  }
}
