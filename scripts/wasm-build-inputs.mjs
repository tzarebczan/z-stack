// Fingerprint compiler inputs, not Git state, so clean checkouts and source archives
// have the same provenance. Excludes build products, coordination files and secrets.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export function engineSourceHash() {
  const walk = dir => readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return entry.name === "target" ? [] : walk(path);
    return /\.(rs|S)$/.test(entry.name) || entry.name === "Cargo.toml" ? [path] : [];
  });
  const inputs = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", ".cargo/config.toml",
    "scripts/build-wasm.mjs", "scripts/build-wasm-mt.mjs", "scripts/wasm-build-inputs.mjs", "scripts/wasm-build-variant.mjs",
    ...walk("crates/z-engine"), ...walk("crates/z-wasm"), ...walk("crates/z-enhance-pir"), ...walk("crates/z-transparent-pir-v2"), ...walk("crates/z-transport"), ...walk("vendor/pir"), ...walk("vendor/zakura")].sort();
  const hash = createHash("sha256");
  for (const path of inputs) hash.update(path).update("\0").update(readFileSync(join(root, path))).update("\0");
  return hash.digest("hex");
}

export function encodeWasmRustFlags({ checkout, cargoHome, sysroot, flags, env = process.env }) {
  const inherited = env.CARGO_ENCODED_RUSTFLAGS !== undefined
    ? env.CARGO_ENCODED_RUSTFLAGS.split("\x1f")
    : (env.RUSTFLAGS ?? "").trim().split(/\s+/);
  const prefixes = [[checkout, "/z-stack"], [cargoHome, "/cargo"], [sysroot, "/rust"]]
    .flatMap(([path, replacement]) => {
      // Cargo and rustc can use either spelling when Cargo home is a symlink.
      const original = resolve(path);
      const canonical = existsSync(original) ? realpathSync(original) : original;
      return [...new Set([original, canonical])].map(prefix => `--remap-path-prefix=${prefix}=${replacement}`);
    });
  return [...inherited.filter(Boolean), ...flags, ...prefixes].join("\x1f");
}

export function wasmRustFlags(checkout, flags, toolchain) {
  const rustc = toolchain ? "rustup" : "rustc";
  const args = toolchain ? ["run", toolchain, "rustc"] : [];
  const sysroot = execFileSync(rustc, [...args, "--print", "sysroot"], { cwd: checkout, encoding: "utf8" }).trim();
  return encodeWasmRustFlags({
    checkout,
    cargoHome: resolve(checkout, process.env.CARGO_HOME || join(homedir(), ".cargo")),
    sysroot,
    flags,
  });
}
