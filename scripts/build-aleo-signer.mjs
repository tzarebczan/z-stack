#!/usr/bin/env node
/**
 * Builds the Aleo signer for browsers into crates/aleo-signer/dist, with the licences of what is in it.
 *
 *   node scripts/build-aleo-signer.mjs [--check-licences]
 *
 * With `--check-licences` it builds nothing, and fails if crates/aleo-signer/THIRD_PARTY_LICENSES.md is out of date or a
 * crate has a licence that nobody has looked at.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { wasmRustFlags } from "./wasm-build-inputs.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(root, "crates", "aleo-signer");
const inventory = join(crate, "THIRD_PARTY_LICENSES.md");
const TARGET = ["--target", "wasm32-unknown-unknown"];

/** One of these has to be enough for each crate. Weak copyleft such as MPL-2.0 is left out on purpose. */
const ACCEPTED = new Set(["0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT", "MIT-0", "Unicode-3.0", "Unlicense", "Zlib"]);
/** Whether an SPDX expression can be met with accepted licences alone. */
function accepted(expression) {
  const tokens = expression.replaceAll("/", " OR ").match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const one = () => {
    if (tokens[at] === "(") {
      at++;
      const value = either();
      if (tokens[at++] !== ")") throw new Error(`Cannot read the licence ${expression}`);
      return value;
    }
    const id = tokens[at++];
    if (tokens[at] === "WITH") at += 2;
    return ACCEPTED.has(id);
  };
  const both = () => {
    let value = one();
    while (tokens[at] === "AND") value = (at++, one()) && value;
    return value;
  };
  const either = () => {
    let value = both();
    while (tokens[at] === "OR") value = (at++, both()) || value;
    return value;
  };
  const value = either();
  if (at !== tokens.length) throw new Error(`Cannot read the licence ${expression}`);
  return value;
}

/** Third-party crates: those in the browser build, or with `compiling` also those that only run while compiling. */
function crates(compiling = false) {
  const cargo = (...args) => execFileSync("cargo", args, { cwd: crate, encoding: "utf8", maxBuffer: 1 << 28 });
  const tree = cargo("tree", "--locked", ...TARGET, "--edges", compiling ? "normal,build" : "normal,no-proc-macro", "--prefix", "none", "--format", "{p}");
  const used = new Set(tree.split("\n").filter(Boolean).map((line) => line.split(" ").slice(0, 2).join("@").replace("@v", "@")));
  const { packages } = JSON.parse(cargo("metadata", "--locked", "--format-version", "1", "--filter-platform", "wasm32-unknown-unknown"));
  const found = packages.filter(({ name, version }) => used.has(`${name}@${version}`));
  if (found.length !== used.size) throw new Error("Some crates have no metadata");
  // Not third parties.
  return found
    .filter(({ source }) => source !== null)
    .map(({ name, version, license, repository, manifest_path: manifest, authors }) => ({ name, version, license, repository, manifest, authors }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
}

const list = crates();
const compiling = crates(true).filter(({ name, version }) => !list.some((used) => used.name === name && used.version === version));
const refused = [...list, ...compiling].filter(({ license }) => !license || !accepted(license));
if (refused.length > 0) {
  console.error(`Not accepted: ${refused.map(({ name, version, license }) => `${name} ${version} (${license})`).join(", ")}`);
  process.exit(1);
}
const table = (rows) =>
  ["| Crate | Version | Licence |", "| --- | --- | --- |", ...rows.map(({ name, version, license }) => `| ${name} | ${version} | ${license} |`)].join("\n");
const text = `# Third-party crates

Made by \`node scripts/build-aleo-signer.mjs\` from \`Cargo.lock\`; continuous integration fails if it is out of date, or if a
crate has a licence that the script does not accept. The build puts the full licence texts of what is in the module next
to it, as \`THIRD_PARTY_LICENSES.txt\`. The TypeScript client has no dependencies.

## Left out: MPL-2.0

snarkVM 5.1.0 depends on these two. \`stubs/\` stands in for \`colored\` and \`dirs\` with a few lines of our own, so neither
MPL-2.0 crate is compiled or shipped here. \`crates/aleo-prover\` and its fee signer still use the originals.

| Crate | Version | Licence | Why snarkVM has it |
| --- | --- | --- | --- |
| colored | 3.1.1 | MPL-2.0 | colours in messages |
| option-ext | 0.2.0 | MPL-2.0 | through \`dirs\`, to find a home directory for files |

## In the module

${table(list)}

## Used only while compiling

${table(compiling)}
`;
if (process.argv.includes("--check-licences")) {
  if (readFileSync(inventory, "utf8") !== text) {
    console.error("crates/aleo-signer/THIRD_PARTY_LICENSES.md is out of date: run node scripts/build-aleo-signer.mjs");
    process.exit(1);
  }
  console.log(`${list.length} crates, all with accepted licences`);
  process.exit(0);
}
writeFileSync(inventory, text);

const wanted = /name = "wasm-bindgen"\r?\nversion = "([^"]+)"/.exec(readFileSync(join(crate, "Cargo.lock"), "utf8"))[1];
const bindgen = process.env.WASM_BINDGEN || "wasm-bindgen";
if (!spawnSync(bindgen, ["--version"], { encoding: "utf8" }).stdout?.trim().endsWith(` ${wanted}`)) {
  console.error(`wasm-bindgen ${wanted} is required: cargo install wasm-bindgen-cli --version ${wanted} --locked`);
  process.exit(1);
}
const targets = join(resolve(root, process.env.CARGO_TARGET_DIR || "target"), "aleo-signer");
const run = (command, args, env = {}) => {
  const { status, error } = spawnSync(command, args, { cwd: crate, stdio: "inherit", env: { ...process.env, ...env } });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
};
run("cargo", ["build", "--lib", "--release", "--locked", ...TARGET], {
  CARGO_ENCODED_RUSTFLAGS: wasmRustFlags(root, ["--cfg", 'getrandom_backend="wasm_js"']),
  CARGO_TARGET_DIR: targets,
});
const out = join(crate, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
// Names of functions are more than half of the module.
const wasm = join(targets, "wasm32-unknown-unknown", "release", "aleo_signer.wasm");
run(bindgen, [wasm, "--out-dir", out, "--target", "web", "--out-name", "aleo_signer", "--remove-name-section", "--remove-producers-section"]);

const texts = new Map();
for (const { name, version, license, repository, manifest, authors } of list) {
  const files = readdirSync(dirname(manifest)).filter((file) => /^(licen[cs]e|copying|copyright|notice|unlicense)/i.test(file)).sort();
  const own = files.map((file) => readFileSync(join(dirname(manifest), file), "utf8").trim()).join("\n\n");
  const key = own || `${authors.length ? `Authors: ${authors.join(", ")}\n` : ""}Distributed under ${license}, without a licence file.`;
  texts.set(key, [...(texts.get(key) ?? []), `${name}@${version} (${license}) ${repository ?? ""}`.trim()]);
}
const rule = "=".repeat(80);
writeFileSync(
  join(out, "THIRD_PARTY_LICENSES.txt"),
  Array.from(texts, ([body, names]) => `${rule}\n${names.join("\n")}\n${rule}\n\n${body}\n`).join("\n"),
);
const bytes = readFileSync(join(out, "aleo_signer_bg.wasm"));
console.log(`${list.length} crates; module ${bytes.length} bytes, ${gzipSync(bytes, { level: 9 }).length} with gzip`);
