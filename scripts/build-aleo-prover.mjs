#!/usr/bin/env node
/**
 * Builds the Aleo prover for browsers and the fee signer for servers.
 *
 *   node scripts/build-aleo-prover.mjs [relaxed|simd|relaxed-single|simd-single|signer ...]
 *
 * packages/aleo/prover-assets: static files to serve from the page's own origin, of which `prover.worker.ts` picks one
 * build. `relaxed` is faster and needs relaxed SIMD (Chrome 114, Firefox 146, Safari 27.3); `simd` runs in every browser
 * from 2023 on. The `single` builds are for pages without cross-origin isolation, where there are no threads.
 * packages/aleo/fee-signer: a module for a sponsor's server, with neither threads nor proving.
 */
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { wasmRustFlags } from "./wasm-build-inputs.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(root, "crates", "aleo-prover");
const assets = join(root, "packages", "aleo", "prover-assets");
const signer = join(root, "packages", "aleo", "fee-signer");
const nightly = process.env.Z_STACK_WASM_MT_TOOLCHAIN || "nightly-2026-09-22";
const targets = resolve(root, process.env.CARGO_TARGET_DIR || "target");

const RANDOMNESS = ["--cfg", 'getrandom_backend="wasm_js"'];
const link = (...args) => args.flatMap((arg) => ["-C", `link-arg=${arg}`]);
const vectorized = (features) => [
  ...RANDOMNESS,
  "-C",
  `target-feature=+bulk-memory,+mutable-globals,+simd128${features}`,
  // See scripts/build-wasm-mt.mjs.
  "-C",
  "no-vectorize-slp",
];
const threaded = (features) => [
  ...vectorized(`,+atomics${features}`),
  ...link(
    "--shared-memory",
    "--max-memory=4294967296",
    "--import-memory",
    "--export=__wasm_init_tls",
    "--export=__tls_size",
    "--export=__tls_align",
    "--export=__tls_base",
  ),
];
const prover = (flags, directory, args) => ({
  flags,
  args: ["--package", "aleo-prover", ...args],
  toolchain: nightly,
  name: "aleo_prover",
  out: join(assets, directory),
});
const THREADS = ["--features", "multicore", "-Z", "build-std=panic_abort,std"];
const RELAXED = ",+relaxed-simd";
const builds = {
  relaxed: prover(threaded(RELAXED), "relaxed", THREADS),
  simd: prover(threaded(""), "simd", THREADS),
  "relaxed-single": prover(vectorized(RELAXED), "relaxed-single", []),
  "simd-single": prover(vectorized(""), "simd-single", []),
  signer: {
    flags: RANDOMNESS,
    args: ["--package", "aleo-fee-signer"],
    name: "aleo_fee_signer",
    out: signer,
    env: { CARGO_PROFILE_RELEASE_OPT_LEVEL: "s" },
  },
};

const chosen = process.argv.slice(2);
for (const name of chosen) {
  if (!Object.hasOwn(builds, name)) {
    console.error("usage: node scripts/build-aleo-prover.mjs [relaxed|simd|relaxed-single|simd-single|signer ...]");
    process.exit(2);
  }
}

function run(command, args, env = {}) {
  const { status, error } = spawnSync(command, args, { cwd: crate, stdio: "inherit", env: { ...process.env, ...env } });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

const wanted = /name = "wasm-bindgen"\r?\nversion = "([^"]+)"/.exec(readFileSync(join(crate, "Cargo.lock"), "utf8"))[1];
const bindgen = process.env.WASM_BINDGEN || "wasm-bindgen";
if (!spawnSync(bindgen, ["--version"], { encoding: "utf8" }).stdout?.trim().endsWith(` ${wanted}`)) {
  console.error(`wasm-bindgen ${wanted} is required: cargo install wasm-bindgen-cli --version ${wanted} --locked`);
  process.exit(1);
}

const built = Object.keys(builds).filter((name) => chosen.length === 0 || chosen.includes(name));
for (const name of built) {
  const { flags, args, toolchain, name: lib, out, env } = builds[name];
  const targetDirectory = join(targets, `aleo-${name}`);
  const cargo = ["build", "--lib", "--release", "--locked", "--target", "wasm32-unknown-unknown", ...args];
  const [command, commandArgs] = toolchain ? ["rustup", ["run", toolchain, "cargo", ...cargo]] : ["cargo", cargo];
  run(command, commandArgs, {
    ...env,
    ...(toolchain && { RUSTUP_TOOLCHAIN: toolchain }),
    CARGO_ENCODED_RUSTFLAGS: wasmRustFlags(root, flags, toolchain),
    CARGO_TARGET_DIR: targetDirectory,
  });
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const wasm = join(targetDirectory, "wasm32-unknown-unknown", "release", `${lib}.wasm`);
  run(bindgen, [wasm, "--out-dir", out, "--target", "web", "--out-name", lib]);
  // Outside a bundler, the thread pool's workers have to name the file they import.
  const snippets = join(out, "snippets");
  for (const snippet of existsSync(snippets) ? readdirSync(snippets) : []) {
    const helper = join(snippets, snippet, "src", "workerHelpers.js");
    if (!existsSync(helper)) continue;
    const source = readFileSync(helper, "utf8");
    const patched = source.replaceAll("import('../../..')", `import('../../../${lib}.js')`);
    if (patched === source) throw new Error(`${helper} no longer imports its package`);
    writeFileSync(helper, patched);
  }
}

/** The licence texts of every crate compiled into a build, which have to accompany it. */
function licences(packageName, args) {
  const tree = execFileSync(
    "cargo",
    ["tree", "--locked", "--package", packageName, ...args, "--target", "wasm32-unknown-unknown", "--edges", "normal", "--prefix", "none", "--format", "{p}"],
    { cwd: crate, encoding: "utf8", maxBuffer: 1 << 26 },
  );
  const used = new Set(tree.split("\n").map((line) => line.split(" ").slice(0, 2).join("@").replace("@v", "@")));
  // With the features of every build, or their crates would be missing here.
  const metadata = JSON.parse(
    execFileSync(
      "cargo",
      ["metadata", "--locked", "--features", "multicore", "--format-version", "1", "--filter-platform", "wasm32-unknown-unknown"],
      { cwd: crate, encoding: "utf8", maxBuffer: 1 << 28 },
    ),
  );
  for (const name of used) {
    if (name && !metadata.packages.some((found) => name === `${found.name}@${found.version}`)) throw new Error(`No licence found for ${name}`);
  }
  const texts = new Map();
  for (const found of metadata.packages) {
    const name = `${found.name}@${found.version}`;
    if (!used.has(name)) continue;
    const directory = dirname(found.manifest_path);
    const files = readdirSync(directory).filter((file) => /^(licen[cs]e|copying|copyright|notice)/i.test(file)).sort();
    const text = files.map((file) => readFileSync(join(directory, file), "utf8").trim()).join("\n\n");
    const authors = found.authors.length ? `Authors: ${found.authors.join(", ")}\n` : "";
    const heading = `${name} (${found.license ?? "see below"}) ${found.repository ?? ""}`.trim();
    // Crates of one repository usually share their texts.
    const key = text || `${authors}Distributed under ${found.license}, without a licence file.`;
    texts.set(key, [...(texts.get(key) ?? []), heading]);
  }
  const rule = "=".repeat(80);
  return Array.from(texts, ([text, names]) => `${rule}\n${names.sort().join("\n")}\n${rule}\n\n${text}\n`).join("\n");
}

/** The files below a directory with their SHA-256, sorted. */
function hashes(directory, prefix = "") {
  return readdirSync(join(directory, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const path = prefix + entry.name;
      if (entry.isDirectory()) return hashes(directory, `${path}/`);
      if (path === "manifest.json") return [];
      return [[path, createHash("sha256").update(readFileSync(join(directory, path))).digest("hex")]];
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
}
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
/** What a build is made from, as Git object names. Consumers compare these with their checkout. */
const SOURCES = ["crates/aleo-prover", "vendor/snarkvm", "scripts/build-aleo-prover.mjs"];
const changed = git("status", "--porcelain", "--", ...SOURCES) !== "";
const sources = Object.fromEntries(
  SOURCES.map((path) => [path, changed ? "uncommitted" : git("rev-parse", `HEAD:${path}`)]),
);
const revision = git("rev-parse", "HEAD");
for (const directory of [assets, signer]) {
  const names = built.filter((name) => (name === "signer") === (directory === signer));
  if (names.length === 0) continue;
  writeFileSync(
    join(directory, "THIRD_PARTY_LICENSES.txt"),
    directory === assets ? licences("aleo-prover", ["--features", "multicore"]) : licences("aleo-fee-signer", []),
  );
  const path = join(directory, "manifest.json");
  const previous = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const builds = { ...previous.builds };
  for (const name of names) builds[name] = { revision, sources };
  const manifest = { builds, files: Object.fromEntries(hashes(directory)) };
  if (directory === assets) {
    // Lets the worker fetch these while it compiles.
    manifest.setup = JSON.parse(readFileSync(join(crate, "setup-files.json"), "utf8"));
    manifest.initialPages = {};
    for (const build of ["relaxed", "simd"]) {
      if (!existsSync(join(assets, build))) continue;
      const glue = readFileSync(join(assets, build, "aleo_prover.js"), "utf8");
      const pages = /new WebAssembly\.Memory\(\{\s*initial:\s*(\d+)/.exec(glue)?.[1];
      if (!pages) throw new Error(`The ${build} build imports no memory`);
      manifest.initialPages[build] = Number(pages);
    }
  }
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}
