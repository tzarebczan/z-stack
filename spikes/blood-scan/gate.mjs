// The parity gate: builds both sides, compares every result, times them, and says for each target
// whether Blood may take over. Needs Blood 0.0.22, clang, wasm-ld and the repository's Rust toolchain.
// Usage: node gate.mjs [--seeds N] [--native-only]
// Exits with 1 when results differ or a side fails, and 0 otherwise, whatever the verdict on speed.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Slower than Rust by no more than what two runs of the same build differ by. A larger module gets no such margin. */
const NOISE = 1.03;

/** The cases in rust/src/bin/parity/native.rs. */
const CASES = ["tx-2", "tx-16", "batch-100", "batch-1024", "ours-2"];

const root = dirname(fileURLToPath(import.meta.url));
const build = join(root, "build");
const args = process.argv.slice(2);
const seeds = args.includes("--seeds") ? Number(args[args.indexOf("--seeds") + 1]) : 24;
if (!Number.isSafeInteger(seeds) || seeds < 1) throw new Error("--seeds needs a number from 1");
const native = args.includes("--native-only");

function run(command, commandArgs, { cwd = root, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let all = "";
    child.stdout.on("data", (data) => ((out += data), (all += data)));
    child.stderr.on("data", (data) => (all += data));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} ${commandArgs.join(" ")} failed (${code})\n${all}`))));
  });
}

const rust = join(root, "rust");
const library = join(build, process.platform === "darwin" ? "libzscan.dylib" : "libzscan.so");
const cargo = (extra, target, env) => run("cargo", ["build", "--release", "--locked", "--target-dir", join(build, target), ...extra], { cwd: rust, env });
const parity = (target) => join(build, target, "release", "parity");

/** Rows of a benchmark table as { name, rust, blood, ratio }. */
const rows = (table) =>
  [...table.matchAll(/^(\S+) +([\d.]+) +([\d.]+) +([\d.]+)$/gm)].map(([, name, rust, blood, ratio]) => ({ name, rust, blood, ratio: Number(ratio) }));

/** The compiler flags in scripts/build-wasm.mjs. */
function shippedFlags() {
  const list = /^const rustflags = wasmRustFlags\(root, (\[[^\]]+\])\);$/m.exec(readFileSync(join(root, "../../scripts/build-wasm.mjs"), "utf8"))?.[1];
  // JSON, but for the last comma. Anything else that is written there stops the gate.
  const flags = JSON.parse(list.replace(/,\s*\]$/, "]"));
  // Without this one, field multiplications take twice as long.
  if (!flags.includes("no-vectorize-slp")) throw new Error("scripts/build-wasm.mjs has other flags than the gate expects");
  return flags;
}

/** Every setting for release builds in a Cargo.toml, those for single packages included. */
const profile = (path) =>
  readFileSync(path, "utf8")
    .split(/^(?=\[)/m)
    .filter((table) => table.startsWith("[profile.release"))
    .map((table) => table.replace(/#.*$/gm, "").replace(/\s*\n\s*/g, "\n").trim())
    .join("\n");
if (profile(join(rust, "Cargo.toml")) !== profile(join(root, "../../Cargo.toml"))) throw new Error("rust/Cargo.toml has other release settings than z-engine");

rmSync(join(build, "fixtures"), { recursive: true, force: true });
mkdirSync(build, { recursive: true });

console.log("Building and testing...");
// Blood targets x86-64-v3 unless told otherwise, so the fastest Rust gets the same processor. The assembly
// field also needs ADX there, which that level leaves out and some of its processors lack. On ARM the
// assembly field ships, and there is no faster build to compare with.
const x64 = process.arch === "x64";
const assembly = x64 && process.platform === "linux" && /\badx\b/.test(readFileSync("/proc/cpuinfo", "utf8"));
const builds = [["native, Rust as shipped", "rust"]];
if (x64) builds.push([`native, Rust for x86-64-v3${assembly ? " with assembly" : ""}`, "rust-fastest"]);
await run("blood", ["test"], { cwd: join(root, "blood") });
await run("blood", ["build", ".", "--emit", "cdylib", "-o", library], { cwd: join(root, "blood") });
await cargo([], "rust");
if (x64) await cargo(assembly ? ["--features", "asm"] : [], "rust-fastest", { RUSTFLAGS: "-C target-cpu=x86-64-v3" });
if (!native) {
  await run("blood", ["build", ".", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", join(build, "blood.wasm")], { cwd: join(root, "blood") });
  // Without names, of which the Blood module has none, so that the sizes compare.
  await cargo(["--lib", "--target", "wasm32-unknown-unknown"], "rust-wasm", { RUSTFLAGS: [...shippedFlags(), "-C", "strip=symbols"].join(" ") });
}

console.log("Comparing results...");
const workers = Math.min(availableParallelism(), seeds);
const share = (i) => String(Math.floor((seeds * i) / workers));
for (const [, target] of builds) {
  const checks = await Promise.all(Array.from({ length: workers }, (_, i) => run(parity(target), ["check", library, share(i), share(i + 1)])));
  process.stdout.write(checks.join(""));
}

console.log("Timing...");
const targets = [];
const single = { env: { RAYON_NUM_THREADS: "1" } };
for (const [name, target] of builds) targets.push([name, rows(await run(parity(target), ["bench", library], single))]);
if (!native) {
  const wasm = join(build, "rust-wasm", "wasm32-unknown-unknown", "release", "scan_parity.wasm");
  await run(parity("rust"), ["dump", join(build, "fixtures")]);
  targets.push(["WebAssembly", rows(await run("node", ["wasm.mjs", join(build, "blood.wasm"), wasm, join(build, "fixtures")]))]);
}

const lines = [`### Blood and Rust on ${process.platform} ${process.arch}`, "", "| Target | Case | Rust | Blood | Blood / Rust |", "|---|---|--:|--:|--:|"];
for (const [target, cases] of targets) {
  for (const name of CASES) if (!cases.some((row) => row.name === name)) throw new Error(`no ${name} for ${target}`);
  for (const { name, rust, blood, ratio } of cases) lines.push(`| ${target} | ${name} | ${rust} | ${blood} | ${ratio.toFixed(2)} |`);
}
lines.push("", "Microseconds for each output with two keys on one core; `bytes` is the size of the module.", "");
for (const [target, cases] of targets) {
  const behind = cases.filter(({ name, ratio }) => ratio > (name === "bytes" ? 1 : NOISE)).map(({ name, ratio }) => `${name} ${ratio.toFixed(4)}`);
  lines.push(`- ${target}: ${behind.length === 0 ? "at parity or better" : `not at parity (${behind.join(", ")})`}`);
}
const versions = (path) => [...readFileSync(path, "utf8").matchAll(/^name = "(.+)"\nversion = "(.+)"$/gm)].map(([, name, version]) => ({ name, version }));
const engine = versions(join(root, "../../Cargo.lock"));
const other = versions(join(rust, "Cargo.lock")).filter(
  ({ name, version }) => engine.some((entry) => entry.name === name) && !engine.some((entry) => entry.name === name && entry.version === version),
);
if (other.length > 0) lines.push(`- Rust crates in another version than z-engine has: ${other.map(({ name, version }) => `${name} ${version}`).join(", ")}`);
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
