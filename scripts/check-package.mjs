#!/usr/bin/env node
// prepack gate: fail before creating an archive with stale/missing artifacts.
import { spawnSync } from "node:child_process";
import { basePackageInputs } from "./base-package-inputs.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertReleaseVersions } from "./release-versions.mjs";
import { engineSourceHash } from "./wasm-build-inputs.mjs";
import { assertWasmVariant } from "./wasm-build-variant.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
assertReleaseVersions(root);
const name = process.argv[2];
assert.ok(["core", "passkey", "sdk", "base", "gift-cards", "solana", "swaps", "aleo", "bitcoin"].includes(name), "expected core, passkey, sdk, base, gift-cards, solana, swaps, aleo or bitcoin");
const dir = join(root, "packages", name);
const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
for (const entry of Object.values(pkg.publishConfig.exports)) {
  for (const path of Object.values(entry)) assert.ok(existsSync(join(dir, path)), `missing ${path}; run pnpm build:packages`);
}
for (const file of ["README.md", "LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt", "THIRD_PARTY_DEPENDENCIES.json"]) assert.ok(existsSync(join(dir, file)), `missing ${file}`);
for (const [target, source] of [["LICENSE", "LICENSE"], ["NOTICE", "NOTICE"],
  ["THIRD_PARTY_LICENSES.txt", "LICENSES.txt"], ["THIRD_PARTY_DEPENDENCIES.json", "dependencies.json"]]) {
  const expected = ["base", "solana", "swaps", "aleo", "bitcoin"].includes(name) && target !== "LICENSE" ? join(root, "licenses", name, source) :
    target === "THIRD_PARTY_DEPENDENCIES.json" ? join(root, "licenses/WASM-dependencies.json") : join(root, target);
  assert.equal(readFileSync(join(dir, target), "utf8"), readFileSync(expected, "utf8"), `${target} is stale; rebuild packages`);
}
assert.equal(pkg.license, "Apache-2.0", "distribution license must match the approved project license");
assert.equal(pkg.private, true, "publication remains a separate, intentional release step");
if (name === "solana" || name === "swaps" || name === "aleo" || name === "bitcoin") {
  assert.equal(JSON.parse(readFileSync(join(dir, "dist/build-inputs.json"))).sha256, basePackageInputs(dir), "Optional package sources/config changed; rebuild before packing");
  const inventory = spawnSync(process.execPath, [join(root, 'scripts/optional-license-inventory.mjs'), name, '--check'], { stdio: 'inherit' });
  assert.equal(inventory.status, 0, 'Optional runtime dependency licenses must match the installed packages');
}
if (name === "gift-cards") {
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], "gift-cards root must have no runtime dependencies");
  assert.deepEqual(Object.keys(pkg.peerDependencies ?? {}), ["@z-stack/sdk"], "browser SDK must be the only peer");
  assert.equal(pkg.peerDependencies["@z-stack/sdk"], pkg.version, "SDK peer must match the gift-cards release");
  assert.equal(pkg.peerDependenciesMeta?.["@z-stack/sdk"]?.optional, true, "pure consumers must not install the SDK");
  assert.ok(existsSync(join(dir, "dist/browser.js")), "missing gift-cards browser adapter");
  const workers = readdirSync(join(dir, "dist")).filter(file => file.endsWith(".worker.js"));
  assert.ok(workers.length > 0, "missing isolated gift wallet worker");
  const browserFiles = readdirSync(join(dir, "dist")).filter(file => file.endsWith(".js")).map(file => readFileSync(join(dir, "dist", file), "utf8")).join("\n");
  for (const worker of workers) assert.ok(browserFiles.includes(`./${worker}`), `missing emitted URL for ${worker}`);
  assert.ok(!/new URL\(["'][^"']*\.worker\.ts["']/.test(browserFiles), "gift worker URL points to unpublished source");
}
if (name === "base") {
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], "Base must not ship its own viem");
  assert.deepEqual(pkg.peerDependencies, { viem: "2.58.10" }, "Base peers on viem 2.58.10 only");
  assert.equal(JSON.parse(readFileSync(join(dir, "dist/build-inputs.json"))).sha256, basePackageInputs(dir), "Base sources/config changed; rebuild before packing");
  const legal = spawnSync(process.execPath, [join(root, "scripts/base-license-inventory.mjs"), "--check"], { stdio: "inherit" });
  assert.equal(legal.status, 0, "Base dependency licenses must match the installed runtime");
}
if (name === "sdk") {
  for (const dep of ["core", "passkey"]) {
    const other = JSON.parse(readFileSync(join(root, "packages", dep, "package.json"), "utf8"));
    assert.equal(other.version, pkg.version, `${dep} version must match SDK`);
    assert.equal(pkg.dependencies[`@z-stack/${dep}`], "workspace:*");
  }
  const runtime = readFileSync(join(dir, "dist", "runtime.js"), "utf8");
  assert.ok(runtime.includes(`SDK_VERSION = "${pkg.version}"`), "SDK_VERSION differs from package version");
  for (const kind of ["generated", "generated-mt"]) {
    const generated = join(dir, "dist", kind);
    const wasm = readFileSync(join(generated, "z_wasm_bg.wasm"));
    assert.ok(wasm.byteLength > 1_000_000, "refusing a fixture/stub WASM artifact");
    const integrity = JSON.parse(readFileSync(join(generated, "integrity.json"), "utf8"));
    const mode = kind === "generated" ? "single-thread" : "multi-thread";
    assert.equal(integrity.mode, mode, `${kind} mode mismatch`);
    assertWasmVariant(wasm, mode);
    assert.equal(createHash("sha256").update(wasm).digest("hex"), integrity.sha256, `${kind} integrity mismatch`);
    assert.equal(integrity.sourceSha256, engineSourceHash(), `${kind} source fingerprint is stale; run pnpm build:sdk`);
  }
  for (const worker of ["setup", "scan", "prove"]) assert.ok(existsSync(join(dir, "dist", `${worker}.worker.js`)));
  assert.ok(readdirSync(join(dir, "dist", "generated-mt", "snippets")).length > 0, "missing Rayon worker helpers");
}
console.log(`${pkg.name}@${pkg.version}: distribution files verified`);
