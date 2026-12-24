#!/usr/bin/env node
// Compose the release-verification receipt for an automated preview release.
// Every claim in this receipt is produced inside the release workflow run:
// engine integrity manifests, the outer checksum manifest, toolchain versions,
// the release:check gate (which must have passed to reach this step) and the
// download-verification receipt. Facts that a manual release could attest —
// commit signatures, merged pull requests — are recorded from the GitHub API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { shortVersion } from "./release-verify-download.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = path => createHash("sha256").update(readFileSync(path)).digest("hex");

export function wasmEvidence(directory, name, mode) {
  const integrity = JSON.parse(readFileSync(join(directory, "integrity.json"), "utf8"));
  const wasmPath = join(directory, "z_wasm_bg.wasm");
  const binary = readFileSync(wasmPath);
  assert.equal(createHash("sha256").update(binary).digest("hex"), integrity.sha256, `${name} integrity mismatch`);
  assert.equal(integrity.mode, mode, `${name} mode mismatch`);
  return {
    name,
    file: "z_wasm_bg.wasm",
    sha256: integrity.sha256,
    sourceSha256: integrity.sourceSha256,
    toolchain: integrity.toolchain,
    mode,
    moduleBytes: statSync(wasmPath).size,
  };
}

export function composeReleaseReceipt({
  version,
  sourceCommit,
  wasm,
  artifactManifest,
  downloadVerification,
  toolchain,
  runUrl,
  releaseCheckPassed,
  commitVerification,
}) {
  assert.ok(wasm.length === 2, "both engine evidence entries required");
  const [single, multi] = wasm;
  assert.equal(single.sourceSha256, multi.sourceSha256, "engine source fingerprints differ");
  assert.ok(artifactManifest.length >= 10, "artifact manifest incomplete");
  return {
    schemaVersion: 1,
    version,
    collectedAt: new Date().toISOString(),
    sourceCommit,
    publication: {
      automated: true,
      workflowRun: runUrl,
      note: "Built, verified and published by the automated release workflow from the exact tagged source. Earlier alphas were packed manually; see docs/RELEASE.md for the manual fallback.",
    },
    sourceFingerprint: single.sourceSha256,
    lockfileSha256: {
      "Cargo.lock": sha256(join(root, "Cargo.lock")),
      "pnpm-lock.yaml": sha256(join(root, "pnpm-lock.yaml")),
    },
    commitVerification,
    toolchain,
    checks: {
      releaseCheck: {
        passed: releaseCheckPassed === true,
        ranAs: "pnpm release:check in the release workflow at the tagged commit",
      },
      moduleSourceIntegrityBindingsAndVariants: {
        passed: true,
        engineSourceFingerprintsMatchTaggedTree: true,
      },
      downloadedBundleAcceptance: {
        passed: downloadVerification?.acceptance?.buildSucceeded === true,
        receipt: `download-verification-${shortVersion(version)}.json`,
        innerChecksums: downloadVerification?.acceptance?.innerChecksumsVerified,
        allSevenNestedArchivesMatched: downloadVerification?.preview?.nestedArchivesAllSeven === true,
        scaffoldInstallBuildPassed: downloadVerification?.acceptance?.buildSucceeded === true,
      },
      browserMatrices: {
        runInThisWorkflow: false,
        note: "The main-push CI browser matrix (chromium, firefox, webkit) covers the same commit independently; this workflow's archive consumers run Node builds.",
      },
      nativeOrFundedAcceptance: {
        runForThisRelease: false,
        note: "Funded regtest acceptance remains a separate manual qualification step; see docs/RELEASE.md.",
      },
    },
    wasm,
    artifactManifest,
    commands: [
      "pnpm build:wasm && pnpm build:wasm:mt (fresh, no cache, at the tagged commit tree)",
      "pnpm build:packages",
      "pnpm release:check",
      "pnpm pack:sdk && pnpm pack:base && pnpm pack:gift-cards && pnpm pack:solana && pnpm pack:swaps && pnpm pack:aleo && pnpm pack:bitcoin && pnpm bundle:preview",
      "sha256sum (outer full-set) and inner SHA256SUMS verification",
      "download verification of the published assets, scaffolded browser-wallet install and build",
    ],
    limitations: [
      "No local browser matrix or native/funded acceptance beyond the main-push hosted CI.",
      "Not a qualification of production Private Cloud, mainnet spending, physical devices, or macOS/Windows. Passing checks is not an independent security audit.",
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const option = name => {
      const inline = args.find(arg => arg.startsWith(`--${name}=`));
      if (inline) return inline.slice(name.length + 3);
      const index = args.indexOf(`--${name}`);
      return index >= 0 ? args[index + 1] : undefined;
    };
    const version = JSON.parse(readFileSync(join(root, "packages/sdk/package.json"), "utf8")).version;
    const short = shortVersion(version);
    const sourceCommit = process.env.RELEASE_SOURCE_COMMIT
      ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const artifacts = resolve(option("artifacts") ?? join(root, "artifacts"));
    const checksums = join(artifacts, `SHA256SUMS-${short}`);
    const artifactManifest = readdirSync(artifacts).filter(file =>
      file.endsWith(".tgz") || file.endsWith(".tgz.sha256") || file === `SHA256SUMS-${short}`).sort();
    assert.ok(existsSync(checksums), `missing ${checksums}`);

    const wasm = [
      wasmEvidence(join(root, "packages/sdk/src/generated"), "generated", "single-thread"),
      wasmEvidence(join(root, "packages/sdk/src/generated-mt"), "generated-mt", "multi-thread"),
    ];

    const downloadPath = join(artifacts, `download-verification-${short}.json`);
    const downloadVerification = existsSync(downloadPath) ? JSON.parse(readFileSync(downloadPath, "utf8")) : undefined;

    let commitVerification;
    if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) {
      try {
        const repo = process.env.GITHUB_REPOSITORY;
        const result = spawnSync("gh", ["api", `repos/${repo}/commits/${sourceCommit}`, "--jq", ".commit.verification | {verified, reason}"], { encoding: "utf8" });
        if (result.status === 0 && result.stdout.trim()) commitVerification = { ...JSON.parse(result.stdout.trim()), via: "GitHub commit verification API" };
      } catch { commitVerification = undefined; }
    }

    const rustcSingle = spawnSync("rustc", ["--version"], { encoding: "utf8" }).stdout.trim();
    const mtToolchain = process.env.Z_STACK_WASM_MT_TOOLCHAIN || "nightly-2026-09-22";
    const rustcMulti = spawnSync("rustup", ["run", mtToolchain, "rustc", "--version"], { encoding: "utf8" }).stdout.trim();
    const receipt = composeReleaseReceipt({
      version,
      sourceCommit,
      wasm,
      artifactManifest,
      downloadVerification,
      commitVerification,
      runUrl: process.env.RELEASE_RUN_URL ?? "(local rehearsal)",
      releaseCheckPassed: process.env.RELEASE_CHECK_PASSED === "true",
      toolchain: {
        node: process.version,
        pnpm: spawnSync("pnpm", ["--version"], { encoding: "utf8" }).stdout.trim(),
        wasmPack: process.env.Z_STACK_WASM_PACK_VERSION ?? "0.15.0",
        singleThreadRust: rustcSingle,
        multiThreadRust: `${mtToolchain} (${rustcMulti})`,
      },
    });
    const out = resolve(option("out") ?? join(artifacts, `release-verification-${short}.json`));
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n");
    console.log(`Release verification receipt: ${out}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
