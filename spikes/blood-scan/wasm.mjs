// Compares the two WebAssembly builds on the fixtures that `parity dump` writes.
// Usage: node wasm.mjs BLOOD.wasm RUST.wasm FIXTURES [--json]
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const [bloodPath, rustPath, fixtures, format] = process.argv.slice(2);

function load(path, prefix) {
  const module = new WebAssembly.Module(readFileSync(path));
  // Neither side needs its host. The Rust crates still name one, for random numbers.
  const imports = {};
  for (const { module: from, name } of WebAssembly.Module.imports(module)) {
    (imports[from] ??= {})[name] = () => {
      throw new Error(`called ${from}.${name}`);
    };
  }
  const { exports } = new WebAssembly.Instance(module, imports);
  exports.__wasm_call_ctors?.();
  const alloc = (length) => (prefix === "blood" ? exports.blood_alloc(length || 1, 16) : exports.rust_alloc(length)) >>> 0;
  return {
    /** Copies a fixture in once, and returns a function that scans it. */
    prepare({ pool, keys, outputs, expected }) {
      const [k, o, r] = [keys, outputs, expected].map((bytes) => alloc(bytes.length));
      const memory = () => new Uint8Array(exports.memory.buffer);
      memory().set(keys, k);
      memory().set(outputs, o);
      // Not zeros, so that a result which is never written does not pass for "nothing found".
      memory().fill(0xaa, r, r + expected.length);
      const run = () => exports[`${prefix}_scan`](pool, k, keys.length, o, outputs.length, r, expected.length) >>> 0;
      return { run, results: () => memory().slice(r, r + expected.length) };
    },
  };
}

function read(name) {
  const file = readFileSync(join(fixtures, name));
  const [pool, keysLength, outputsLength, found] = [0, 4, 8, 12].map((at) => file.readUInt32LE(at));
  const keys = file.subarray(16, 16 + keysLength);
  const outputs = file.subarray(16 + keysLength, 16 + keysLength + outputsLength);
  return { name, pool, keys, outputs, found, expected: file.subarray(16 + keysLength + outputsLength), count: outputsLength / 148 };
}

function time(run, rounds) {
  const start = performance.now();
  for (let i = 0; i < rounds; i++) run();
  return (performance.now() - start) / rounds;
}

const median = (times) => times.sort((a, b) => a - b)[times.length >> 1];
const sides = { rust: load(rustPath, "rust"), blood: load(bloodPath, "blood") };
const cases = [];
for (const fixture of readdirSync(fixtures).sort().map(read)) {
  const [rust, blood] = [sides.rust, sides.blood].map((side) => {
    const { run, results } = side.prepare(fixture);
    const which = side === sides.rust ? "Rust" : "Blood";
    const found = run();
    if (found !== fixture.found) {
      throw new Error(`${fixture.name}: ${which} returned ${found}, native Rust ${fixture.found}`);
    }
    if (Buffer.compare(results(), fixture.expected) !== 0) {
      throw new Error(`${fixture.name}: ${which} differs from native Rust`);
    }
    return run;
  });
  if (fixture.name.startsWith("check-")) continue;
  // Long enough for V8 to have replaced its baseline code, then interleaved.
  for (const run of [rust, blood]) time(run, Math.ceil(1000 / time(run, 1)));
  const rounds = Math.ceil(100 / time(rust, 3));
  const times = { rust: [], blood: [] };
  for (let i = 0; i < 11; i++) {
    times.rust.push(time(rust, rounds));
    times.blood.push(time(blood, rounds));
  }
  const [a, b] = [times.rust, times.blood].map((t) => (median(t) * 1000) / fixture.count);
  cases.push({ name: fixture.name, rust: a, blood: b, ratio: b / a });
}

const size = { rust: statSync(rustPath).size, blood: statSync(bloodPath).size };
if (format === "--json") {
  console.log(JSON.stringify({ cases, size }));
} else {
  console.log("identical on every fixture");
  console.log("case          Rust us/out Blood us/out    ratio");
  for (const { name, rust, blood, ratio } of cases) {
    console.log(`${name.padEnd(12)} ${rust.toFixed(2).padStart(12)} ${blood.toFixed(2).padStart(12)} ${ratio.toFixed(4).padStart(8)}`);
  }
  console.log(`bytes        ${String(size.rust).padStart(12)} ${String(size.blood).padStart(12)} ${(size.blood / size.rust).toFixed(4).padStart(8)}`);
}
