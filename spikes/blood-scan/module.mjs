// Runs a WebAssembly build of either side on records that rust/src/bin/parity/native.rs wrote.
import { readFileSync } from "node:fs";

/** What a scan returns for arguments that it refuses. */
const MALFORMED = 0xffffffff;

export function load(path, prefix) {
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
      /** Scans that many times and returns the milliseconds for one. Comparing the results adds next to nothing. */
      return (rounds) => {
        const start = performance.now();
        for (let i = 0; i < rounds; i++) {
          memory().set(before, r);
          if (exports[`${prefix}_scan`](pool, k, keys.length, o, outputs.length, r, results.length) >>> 0 !== found) {
            throw new Error(`${name}: ${prefix} in WebAssembly does not return ${found}`);
          }
          if (Buffer.compare(memory().subarray(r, r + results.length), results) !== 0) {
            throw new Error(`${name}: ${prefix} in WebAssembly differs from native Rust`);
          }
        }
        return (performance.now() - start) / rounds;
      };
    },
  };
}

/** Reads what `record` in rust/src/bin/parity/native.rs wrote. */
export function read(name, file) {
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

export const median = (values) => values.sort((a, b) => a - b)[values.length >> 1];
