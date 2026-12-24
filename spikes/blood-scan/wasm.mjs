// Compares the two WebAssembly builds on the fixtures that `parity dump` writes.
// Usage: node wasm.mjs BLOOD.wasm RUST.wasm FIXTURES COUNT, with the count that `parity dump` printed
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const [bloodPath, rustPath, fixtures, count] = process.argv.slice(2);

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
    /** Copies a fixture in once, and returns functions that scan it, and that also compare the results. */
    prepare({ name, pool, keys, outputs, found, results }) {
      const [k, o, r] = [keys, outputs, results].map((bytes) => alloc(bytes.length));
      const memory = () => new Uint8Array(exports.memory.buffer);
      memory().set(keys, k);
      memory().set(outputs, o);
      const run = () => {
        if (exports[`${prefix}_scan`](pool, k, keys.length, o, outputs.length, r, results.length) >>> 0 !== found) {
          throw new Error(`${name}: ${prefix} in WebAssembly does not return ${found}`);
        }
      };
      const check = () => {
        // As rust/src/bin/parity/native.rs fills it, to notice results that are never written.
        memory().fill(0xaa, r, r + results.length);
        run();
        if (Buffer.compare(memory().slice(r, r + results.length), results) !== 0) {
          throw new Error(`${name}: ${prefix} in WebAssembly differs from native Rust`);
        }
      };
      return { run, check };
    },
  };
}

function read(name) {
  const file = readFileSync(join(fixtures, name));
  const [pool, keysLength, outputsLength, found] = [0, 4, 8, 12].map((at) => file.readUInt32LE(at));
  const outputsAt = 16 + keysLength;
  const resultsAt = outputsAt + outputsLength;
  return {
    name,
    pool,
    keys: file.subarray(16, outputsAt),
    outputs: file.subarray(outputsAt, resultsAt),
    found,
    results: file.subarray(resultsAt),
  };
}

function time(run, rounds) {
  const start = performance.now();
  for (let i = 0; i < rounds; i++) run();
  return (performance.now() - start) / rounds;
}

const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
const sides = { rust: load(rustPath, "rust"), blood: load(bloodPath, "blood") };
/** At least these must be there, whatever wrote the fixtures. */
const REQUIRED = ["pool 2 no key", "pool 3 one key", "pool 3 255 keys", "pool 2 count 300 Hostile", "pool 3 count 300 Hostile", "count 600", "unknown pool", "no results"];
const table = [];
const all = readdirSync(fixtures).sort().map(read);
if (all.length === 0 || all.length !== Number(count)) throw new Error(`${all.length} fixtures instead of ${count}`);
for (const part of REQUIRED) if (!all.some(({ name }) => name.includes(part))) throw new Error(`no fixture for ${part}`);
for (const fixture of all) {
  const both = ["rust", "blood"].map((side) => sides[side].prepare(fixture));
  for (const { check } of both) check();
  if (!fixture.name.startsWith("bench ")) continue;
  const [rust, blood] = both.map(({ run }) => run);
  // Long enough for V8 to have replaced its baseline code. Then as in rust/src/bin/parity/native.rs.
  for (const run of [rust, blood]) time(run, Math.ceil(1000 / time(run, 1)));
  const rounds = Math.ceil(50 / time(rust, 3));
  const turns = Array.from({ length: 25 }, () => {
    const first = time(rust, rounds);
    const port = time(blood, 2 * rounds);
    return { rust: (first + time(rust, rounds)) / 2, blood: port };
  });
  for (const { check } of both) check();
  const microseconds = (side) => ((median(turns.map((turn) => turn[side])) * 1000) / (fixture.outputs.length / 148)).toFixed(2);
  table.push([fixture.name.slice(6), microseconds("rust"), microseconds("blood"), median(turns.map((turn) => turn.blood / turn.rust))]);
}
const [rustSize, bloodSize] = [rustPath, bloodPath].map((path) => statSync(path).size);
table.push(["bytes", rustSize, bloodSize, bloodSize / rustSize]);

console.log(`identical on ${all.length} fixtures`);
for (const [name, rust, blood, ratio] of [["case", "Rust us/out", "Blood us/out", "ratio"], ...table]) {
  console.log(`${name.padEnd(12)} ${String(rust).padStart(12)} ${String(blood).padStart(12)} ${String(ratio).padStart(8)}`);
}
