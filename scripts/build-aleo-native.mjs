#!/usr/bin/env node
/**
 * Builds the Aleo prover for apps, into native/aleo.
 *
 *   node scripts/build-aleo-native.mjs android [--emulator]
 *   node scripts/build-aleo-native.mjs ios [--mac]
 *   node scripts/build-aleo-native.mjs test-page
 *
 * Android needs the NDK, in ANDROID_NDK_HOME or below ANDROID_HOME, and iOS needs a Mac with Xcode. Phones have arm64
 * processors. `--emulator` adds the library for x86-64 emulators, and `--mac` the one for `swift test`. The tests need
 * `test-page`: a transfer to prove, and the page's side of the bridge.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The oldest Android that the apps run on. */
const ANDROID_API = 28;
const IOS_VERSION = "16.0";
const MACOS_VERSION = "13.0";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const crate = join(root, "crates", "aleo-prover");
const targets = process.env.CARGO_TARGET_DIR ? resolve(crate, process.env.CARGO_TARGET_DIR) : join(crate, "target");

function run(command, args, env = {}) {
  const { status, error } = spawnSync(command, args, { cwd: crate, stdio: "inherit", env: { ...process.env, ...env } });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

/** Builds the crate for a target, and returns the path of one of its libraries. */
function build(target, library, env) {
  run("rustup", ["target", "add", target]);
  run("cargo", ["build", "--locked", "--profile", "native", "--package", "aleo-prover-native", "--target", target], env);
  return join(targets, target, "native", library);
}

function ndk() {
  if (process.env.ANDROID_NDK_HOME) return process.env.ANDROID_NDK_HOME;
  const sdks = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Android", "Sdk")];
  for (const sdk of sdks.filter(Boolean)) {
    const directory = join(sdk, "ndk");
    const versions = existsSync(directory) ? readdirSync(directory) : [];
    versions.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    if (versions.length > 0) return join(directory, versions.at(-1));
  }
  throw new Error("Install the Android NDK, or set ANDROID_NDK_HOME");
}

function android(emulator) {
  const prebuilt = join(ndk(), "toolchains", "llvm", "prebuilt");
  const bin = join(prebuilt, readdirSync(prebuilt)[0], "bin");
  const out = join(root, "native", "aleo", "android", "jniLibs");
  rmSync(out, { recursive: true, force: true });
  const abis = [["arm64-v8a", "aarch64-linux-android"], ...(emulator ? [["x86_64", "x86_64-linux-android"]] : [])];
  for (const [abi, target] of abis) {
    const name = target.toUpperCase().replaceAll("-", "_");
    const library = build(target, "libaleo_prover_native.so", {
      [`CARGO_TARGET_${name}_LINKER`]: join(bin, `${target}${ANDROID_API}-clang`),
      // Newer phones have pages of 16 KB.
      [`CARGO_TARGET_${name}_RUSTFLAGS`]: "-C link-arg=-Wl,-z,max-page-size=16384",
    });
    mkdirSync(join(out, abi), { recursive: true });
    cpSync(library, join(out, abi, "libaleo_prover_native.so"));
  }
  console.log(`Wrote ${out}`);
}

function ios(mac) {
  const env = { IPHONEOS_DEPLOYMENT_TARGET: IOS_VERSION, MACOSX_DEPLOYMENT_TARGET: MACOS_VERSION };
  const slices = ["aarch64-apple-ios", "aarch64-apple-ios-sim", ...(mac ? ["aarch64-apple-darwin"] : [])];
  const headers = join(crate, "native", "include");
  const libraries = slices.flatMap((target) => [
    "-library",
    build(target, "libaleo_prover_native.a", env),
    "-headers",
    headers,
  ]);
  const out = join(root, "native", "aleo", "ios", "build", "AleoProverFFI.xcframework");
  rmSync(out, { recursive: true, force: true });
  run("xcodebuild", ["-create-xcframework", ...libraries, "-output", out]);
}

function testPage() {
  const require = createRequire(import.meta.url);
  // It comes with tsx.
  const { buildSync } = require(require.resolve("esbuild", { paths: [require.resolve("tsx")] }));
  const page = join(root, "native", "aleo", "test-page");
  mkdirSync(page, { recursive: true });
  buildSync({
    entryPoints: [join(root, "packages", "aleo", "src", "native-prover.ts")],
    outfile: join(page, "prover.js"),
    bundle: true,
    format: "iife",
    globalName: "aleo",
    // Only the browser's own prover looks for its worker.
    define: { "import.meta.url": "location.href" },
  });
  cpSync(join(crate, "tests", "fixtures", "transfer.json"), join(page, "transfer.json"));
  // Swift packages take resources only from their own directory.
  cpSync(page, join(root, "native", "aleo", "ios", "Tests", "AleoProverTests", "Resources"), { recursive: true });
}

const [platform, ...options] = process.argv.slice(2);
if (platform === "test-page") {
  testPage();
  process.exit();
}
const extra = { android: "--emulator", ios: "--mac" }[platform];
if (!extra || options.some((option) => option !== extra)) {
  console.error("usage: node scripts/build-aleo-native.mjs android [--emulator] | ios [--mac] | test-page");
  process.exit(2);
}
({ android, ios })[platform](options.length > 0);
