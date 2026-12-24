// Compares the two WebAssembly builds on the fixtures that `parity dump` writes.
// Usage: node wasm.mjs BLOOD.wasm RUST.wasm FIXTURES
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const [bloodPath, rustPath, fixtures] = process.argv.slice(2);

/** What a scan returns for arguments that it refuses. */
const MALFORMED = 0xffffffff;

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
    prepare({ name, pool, keys, outputs, found, results }) {
      const [k, o, r] = [keys, outputs, results].map((bytes) => alloc(bytes.length));
      const memory = () => new Uint8Array(exports.memory.buffer);
      memory().set(keys, k);
      memory().set(outputs, o);
      // No byte of it is right, so that a scan which skips one shows. Refused arguments must leave the
      // results as rust/src/bin/parity/native.rs fills them.
      const before = found === MALFORMED ? results : results.map((byte) => ~byte);
      /** Scans that many times and returns the milliseconds for one, after comparing the results. */
      return (rounds) => {
        memory().set(before, r);
        const start = performance.now();
        for (let i = 0; i < rounds; i++) {
          if (exports[`${prefix}_scan`](pool, k, keys.length, o, outputs.length, r, results.length) >>> 0 !== found) {
            throw new Error(`${name}: ${prefix} in WebAssembly does not return ${found}`);
          }
        }
        const milliseconds = (performance.now() - start) / rounds;
        if (Buffer.compare(memory().slice(r, r + results.length), results) !== 0) {
          throw new Error(`${name}: ${prefix} in WebAssembly differs from native Rust`);
        }
        return milliseconds;
      };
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

const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
const sides = { rust: load(rustPath, "rust"), blood: load(bloodPath, "blood") };
const table = [];
// The list is kept by hand, so that no part of the comparison is lost unnoticed.
const names = readFileSync(join(import.meta.dirname, "fixtures.txt"), "utf8").trim().split("\n");
const other = [...new Set([...names, ...readdirSync(fixtures)])].filter((name) => !names.includes(name) || !existsSync(join(fixtures, name)));
if (other.length > 0) throw new Error(`fixtures.txt does not match: ${other.join(", ")}`);
for (const fixture of names.map(read)) {
  const [rust, blood] = ["rust", "blood"].map((side) => sides[side].prepare(fixture));
  for (const run of [rust, blood]) run(1);
  if (!fixture.name.startsWith("bench ")) continue;
  // Long enough for V8 to have replaced its baseline code. Then as in rust/src/bin/parity/native.rs.
  for (const run of [rust, blood]) run(Math.ceil(1000 / run(1)));
  const rounds = Math.ceil(50 / rust(3));
  const turns = Array.from({ length: 25 }, () => {
    const first = rust(rounds);
    const port = blood(2 * rounds);
    return { rust: (first + rust(rounds)) / 2, blood: port };
  });
  const microseconds = (side) => ((median(turns.map((turn) => turn[side])) * 1000) / (fixture.outputs.length / 148)).toFixed(2);
  table.push([fixture.name.slice(6), microseconds("rust"), microseconds("blood"), median(turns.map((turn) => turn.blood / turn.rust))]);
}
const [rustSize, bloodSize] = [rustPath, bloodPath].map((path) => statSync(path).size);
table.push(["bytes", rustSize, bloodSize, bloodSize / rustSize]);

console.log(`identical on ${names.length} fixtures`);
for (const [name, rust, blood, ratio] of [["case", "Rust us/out", "Blood us/out", "ratio"], ...table]) {
  console.log(`${name.padEnd(12)} ${String(rust).padStart(12)} ${String(blood).padStart(12)} ${String(ratio).padStart(8)}`);
}
