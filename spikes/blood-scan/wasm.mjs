// Compares the two WebAssembly builds on the fixtures that `parity dump` writes.
// Usage: node wasm.mjs BLOOD.wasm RUST.wasm FIXTURES
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { load, median, read } from "./module.mjs";

const [bloodPath, rustPath, fixtures] = process.argv.slice(2);

const sides = { rust: load(rustPath, "rust"), blood: load(bloodPath, "blood") };
const table = [];
// The list is kept by hand, so that no part of the comparison is lost unnoticed.
const names = readFileSync(join(import.meta.dirname, "fixtures.txt"), "utf8").trim().split("\n");
const other = [...new Set([...names, ...readdirSync(fixtures)])].filter((name) => !names.includes(name) || !existsSync(join(fixtures, name)));
if (other.length > 0) throw new Error(`fixtures.txt does not match: ${other.join(", ")}`);
for (const fixture of names.map((name) => read(name, readFileSync(join(fixtures, name))))) {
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
