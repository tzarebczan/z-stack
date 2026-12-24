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

rmSync(join(build, "fixtures"), { recursive: true, force: true });
mkdirSync(build, { recursive: true });

console.log("Building and testing...");
// Blood targets x86-64-v3 unless told otherwise, so the fastest Rust gets the same processor. The assembly
// field also needs ADX there, which that level leaves out and some of its processors lack.
const x64 = process.arch === "x64";
const assembly = !x64 || (process.platform === "linux" && /\badx\b/.test(readFileSync("/proc/cpuinfo", "utf8")));
await run("blood", ["test"], { cwd: join(root, "blood") });
await run("blood", ["build", ".", "--emit", "cdylib", "-o", library], { cwd: join(root, "blood") });
await cargo([], "rust");
await cargo(assembly ? ["--features", "asm"] : [], "rust-fastest", x64 ? { RUSTFLAGS: "-C target-cpu=x86-64-v3" } : {});
if (!native) {
  await run("blood", ["build", ".", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", join(build, "blood.wasm")], { cwd: join(root, "blood") });
  await cargo(["--lib", "--target", "wasm32-unknown-unknown"], "rust-wasm", {
    // The flags of scripts/build-wasm.mjs. Without the last one, field multiplications take twice as long.
    RUSTFLAGS: "-C target-feature=+bulk-memory,+mutable-globals,+simd128 -C no-vectorize-slp",
  });
}

console.log("Comparing results...");
const workers = Math.min(availableParallelism(), seeds);
const share = (i) => String(Math.floor((seeds * i) / workers));
for (const target of ["rust", "rust-fastest"]) {
  const checks = await Promise.all(Array.from({ length: workers }, (_, i) => run(parity(target), ["check", library, share(i), share(i + 1)])));
  process.stdout.write(checks.join(""));
}

console.log("Timing...");
const targets = [];
const single = { env: { RAYON_NUM_THREADS: "1" } };
targets.push(["native, Rust as shipped", rows(await run(parity("rust"), ["bench", library], single))]);
targets.push([`native, fastest Rust${assembly ? "" : " (no ADX, so no assembly)"}`, rows(await run(parity("rust-fastest"), ["bench", library], single))]);
if (!native) {
  const wasm = join(build, "rust-wasm", "wasm32-unknown-unknown", "release", "scan_parity.wasm");
  await run(parity("rust"), ["dump", join(build, "fixtures")]);
  targets.push(["WebAssembly", rows(await run("node", ["wasm.mjs", join(build, "blood.wasm"), wasm, join(build, "fixtures")]))]);
}

const lines = [`### Blood and Rust on ${process.platform} ${process.arch}`, "", "| Target | Case | Rust | Blood | Blood / Rust |", "|---|---|--:|--:|--:|"];
for (const [target, cases] of targets) {
  if (cases.length === 0) throw new Error(`no timings for ${target}`);
  for (const { name, rust, blood, ratio } of cases) lines.push(`| ${target} | ${name} | ${rust} | ${blood} | ${ratio.toFixed(2)} |`);
}
lines.push("", "Microseconds for each output with two keys on one core; `bytes` is the size of the module.", "");
for (const [target, cases] of targets) {
  const behind = cases.filter(({ name, ratio }) => ratio > (name === "bytes" ? 1 : NOISE)).map(({ name, ratio }) => `${name} ${ratio}`);
  lines.push(`- ${target}: ${behind.length === 0 ? "at parity or better" : `not at parity (${behind.join(", ")})`}`);
}
console.log(lines.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join("\n")}\n`);
