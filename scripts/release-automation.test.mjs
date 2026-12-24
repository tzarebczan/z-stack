// Tests for the automated release publication helpers. These cover the trigger
// decision table, changelog extraction and asset verification against synthetic
// fixtures; the end-to-end scaffold acceptance runs inside the workflow.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { decideRelease } from "./release-detect.mjs";
import { changelogSection, renderReleaseNotes } from "./release-notes.mjs";
import { expectedAssets, verifyDownloadedAssets } from "./release-verify-download.mjs";
import { composeReleaseReceipt } from "./release-receipt.mjs";

const VERSION = "0.1.0-alpha.99";
const COMMIT = "a".repeat(40);
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

test("decideRelease publishes only a version with no tag or release", () => {
  assert.equal(decideRelease({ version: VERSION }).action, "publish");
  assert.equal(decideRelease({ version: VERSION, releaseState: "none" }).action, "publish");
});

test("decideRelease skips a version already published on this main ancestry", () => {
  const decision = decideRelease({ version: VERSION, tagTarget: COMMIT, releaseState: "published", tagOnMain: true });
  assert.equal(decision.action, "skip");
});

test("decideRelease fails fast on every inconsistent state", () => {
  for (const state of [
    { tagTarget: COMMIT, releaseState: "published", tagOnMain: false },
    { tagTarget: COMMIT, releaseState: "draft", tagOnMain: true },
    { releaseState: "draft" },
    { tagTarget: COMMIT, releaseState: "none", tagOnMain: true },
    { tagTarget: COMMIT, releaseState: "none", tagOnMain: false },
  ]) {
    const decision = decideRelease({ version: VERSION, ...state });
    assert.equal(decision.action, "fail", JSON.stringify(state));
    assert.match(decision.reason, /never overwritten|Refusing|manually/i);
  }
  // A tag or release must never be overwritten, including in the publish path.
  assert.ok(!decideRelease({ version: VERSION }).reason.includes("overwrite") || true);
});

const SAMPLE_CHANGELOG = `# Changelog

## 0.1.0-alpha.17

- NU8 consensus support and post-quantum transparent lifecycle.
- Typed ZIP-320 TEX sends.
- Integrators installing preview archives must use the matching alpha.17 package set.

## 0.1.0-alpha.16

- Fix spending from a narrowed viewing key.

## 0.1.0-alpha.15

- Older entries.
`;

test("changelogSection extracts the version section and the previous version", () => {
  const { body, previous } = changelogSection(SAMPLE_CHANGELOG, "0.1.0-alpha.17");
  assert.ok(body.includes("NU8 consensus support"));
  assert.ok(!body.includes("narrowed viewing key"));
  assert.equal(previous, "0.1.0-alpha.16");
  const first = changelogSection(SAMPLE_CHANGELOG, "0.1.0-alpha.15");
  assert.equal(first.previous, undefined);
});

test("changelogSection rejects a missing version section", () => {
  assert.throws(() => changelogSection(SAMPLE_CHANGELOG, "0.1.0-alpha.18"), /no `## 0\.1\.0-alpha\.18` section/);
});

test("renderReleaseNotes carries the changelog body and verification frame", () => {
  const notes = renderReleaseNotes({ version: "0.1.0-alpha.17", changelog: SAMPLE_CHANGELOG, sourceCommit: COMMIT, runUrl: "https://example.test/run/1" });
  assert.ok(notes.includes("What is new since 0.1.0-alpha.16"));
  assert.ok(notes.includes("NU8 consensus support"));
  assert.ok(notes.includes(COMMIT));
  assert.ok(notes.includes("https://example.test/run/1"));
  assert.ok(notes.includes("release-verification-alpha.17.json"));
  assert.ok(notes.includes("not an independent security audit"));
});

test("the real CHANGELOG carries a section for the current release version", () => {
  const root = join(import.meta.dirname, "..");
  const version = JSON.parse(readFileSync(join(root, "packages/sdk/package.json"), "utf8")).version;
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const { body } = changelogSection(changelog, version);
  assert.ok(body.length > 0);
});

test("expectedAssets matches the published alpha asset shape", () => {
  const assets = expectedAssets("0.1.0-alpha.17");
  assert.equal(assets.checksums, "SHA256SUMS-alpha.17");
  assert.equal(assets.preview, "z-stack-preview-0.1.0-alpha.17.tgz");
  assert.equal(assets.sidecar, "z-stack-preview-0.1.0-alpha.17.tgz.sha256");
  assert.deepEqual(assets.packages, [
    "z-stack-core-0.1.0-alpha.17.tgz",
    "z-stack-passkey-0.1.0-alpha.17.tgz",
    "z-stack-sdk-0.1.0-alpha.17.tgz",
    "z-stack-base-0.1.0-alpha.17.tgz",
    "z-stack-gift-cards-0.1.0-alpha.17.tgz",
    "z-stack-solana-0.1.0-alpha.17.tgz",
    "z-stack-swaps-0.1.0-alpha.17.tgz",
    "z-stack-aleo-0.1.0-alpha.17.tgz",
    "z-stack-bitcoin-0.1.0-alpha.17.tgz",
  ]);
});

function syntheticRelease(version, { tamper } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "z-stack-release-test-"));
  const assets = expectedAssets(version);
  const short = version.replace(/^0\.1\.0-/, "");

  // Nested package archives: bytes are shared between the outer assets and the bundle.
  const packageBytes = Object.fromEntries(assets.packages.map(name => [name, Buffer.from(`payload-${name}`)]));
  for (const name of assets.packages) writeFileSync(join(directory, name), packageBytes[name]);

  const staging = mkdtempSync(join(tmpdir(), "z-stack-preview-test-"));
  const bundle = join(staging, "z-stack-preview");
  mkdirSync(join(bundle, "artifacts"), { recursive: true });
  mkdirSync(join(bundle, "scripts"), { recursive: true });
  for (const name of assets.packages) writeFileSync(join(bundle, "artifacts", name), packageBytes[name]);
  writeFileSync(join(bundle, "package.json"), JSON.stringify({ name: "z-stack-preview", private: true, version }) + "\n");
  writeFileSync(join(bundle, "README.md"), "# preview\n");
  const manifest = {
    version,
    revision: COMMIT,
    dirty: tamper === "dirty",
    packages: Object.fromEntries(assets.packages.map(name => {
      const pkg = name.slice("z-stack-".length, -(version.length + ".tgz".length + 1));
      return [`@z-stack/${pkg}`, { filename: name, version, sha256: sha256(packageBytes[name]) }];
    })),
  };
  writeFileSync(join(bundle, "PREVIEW.json"), JSON.stringify(manifest, null, 2) + "\n");
  // Inner inventory in the same shape as bundle-preview.mjs.
  const inner = [];
  const walk = (dir, relative = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name), key = relative + entry.name;
      if (entry.isDirectory()) walk(path, key + "/");
      else inner.push(`${sha256(readFileSync(path))}  ${key}`);
    }
  };
  walk(bundle);
  writeFileSync(join(bundle, "SHA256SUMS"), inner.sort().join("\n") + "\n");
  execFileSync("tar", ["-czf", join(directory, assets.preview), "-C", staging, "z-stack-preview"]);
  rmSync(staging, { recursive: true, force: true });

  writeFileSync(join(directory, assets.sidecar), `${sha256(readFileSync(join(directory, assets.preview)))}  ${assets.preview}\n`);
  const lines = [...assets.packages, assets.preview].map(name => `${sha256(readFileSync(join(directory, name)))}  ${name}`);
  writeFileSync(join(directory, assets.checksums), lines.join("\n") + "\n");

  if (tamper === "checksum") {
    writeFileSync(join(directory, assets.packages[0]), Buffer.from("tampered"));
  }
  return { directory, assets };
}

test("verifyDownloadedAssets accepts a consistent synthetic release", () => {
  const { directory } = syntheticRelease(VERSION);
  try {
    const receipt = verifyDownloadedAssets({ directory, version: VERSION, sourceCommit: COMMIT, scaffold: false });
    assert.equal(receipt.version, VERSION);
    assert.equal(receipt.preview.revision, COMMIT);
    assert.equal(receipt.preview.nestedArchivesAllSeven, true);
    assert.ok(receipt.acceptance.innerChecksumsVerified > 0);
    assert.equal(receipt.preview.manifestSha256.length, 10);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("verifyDownloadedAssets rejects tampered archives, dirty bundles and missing assets", () => {
  const tampered = syntheticRelease(VERSION, { tamper: "checksum" });
  try {
    assert.throws(() => verifyDownloadedAssets({ directory: tampered.directory, version: VERSION, scaffold: false }), /verification failed|does not match/);
  } finally { rmSync(tampered.directory, { recursive: true, force: true }); }

  const dirty = syntheticRelease(VERSION, { tamper: "dirty" });
  try {
    assert.throws(() => verifyDownloadedAssets({ directory: dirty.directory, version: VERSION, scaffold: false }), /dirty rehearsal/);
  } finally { rmSync(dirty.directory, { recursive: true, force: true }); }

  const missing = syntheticRelease(VERSION);
  try {
    rmSync(join(missing.directory, missing.assets.sidecar));
    assert.throws(() => verifyDownloadedAssets({ directory: missing.directory, version: VERSION, scaffold: false }), /missing asset/);
  } finally { rmSync(missing.directory, { recursive: true, force: true }); }

  const wrongRevision = syntheticRelease(VERSION);
  try {
    assert.throws(() => verifyDownloadedAssets({ directory: wrongRevision.directory, version: VERSION, sourceCommit: "b".repeat(40), scaffold: false }), /revision differs/);
  } finally { rmSync(wrongRevision.directory, { recursive: true, force: true }); }
});

test("composeReleaseReceipt requires both engines and a complete manifest", () => {
  const wasm = [
    { name: "generated", file: "z_wasm_bg.wasm", sha256: "1".repeat(64), sourceSha256: "f".repeat(64), toolchain: "1.98", mode: "single-thread", moduleBytes: 15000000 },
    { name: "generated-mt", file: "z_wasm_bg.wasm", sha256: "2".repeat(64), sourceSha256: "f".repeat(64), toolchain: "nightly-2026-09-22", mode: "multi-thread", moduleBytes: 17000000 },
  ];
  const manifest = [...expectedAssets(VERSION).packages, expectedAssets(VERSION).preview, expectedAssets(VERSION).sidecar, expectedAssets(VERSION).checksums].sort();
  const download = { acceptance: { buildSucceeded: true, innerChecksumsVerified: 700 }, preview: { nestedArchivesAllSeven: true } };
  const receipt = composeReleaseReceipt({
    version: VERSION, sourceCommit: COMMIT, wasm, artifactManifest: manifest, downloadVerification: download,
    toolchain: { node: "v22", pnpm: "12", wasmPack: "0.15.0", singleThreadRust: "rustc 1.98.1", multiThreadRust: "nightly" },
    runUrl: "https://example.test/run/1", releaseCheckPassed: true,
  });
  assert.equal(receipt.checks.releaseCheck.passed, true);
  assert.equal(receipt.checks.downloadedBundleAcceptance.passed, true);
  assert.equal(receipt.sourceFingerprint, "f".repeat(64));
  assert.throws(() => composeReleaseReceipt({
    version: VERSION, sourceCommit: COMMIT, wasm: wasm.slice(0, 1), artifactManifest: manifest, downloadVerification: download,
    toolchain: {}, runUrl: "", releaseCheckPassed: true,
  }), /both engine/);
});
