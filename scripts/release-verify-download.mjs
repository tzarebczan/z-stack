#!/usr/bin/env node
// Post-publish (or rehearsal) verification of the exact release assets.
//
// Downloads the published assets back into a fresh directory — or, with
// `--source-dir`, uses a local staging directory for a rehearsal — verifies the
// full-set checksums, the preview sidecar and the extracted preview's internal
// SHA256SUMS inventory, then scaffolds a browser-wallet app from the downloaded
// bundle through the documented user flow and builds it. Writes the
// download-verification receipt. Failure at any step is a hard error: the
// workflow must not publish a release whose assets do not round-trip.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildConsumer } from "./build-consumer.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = path => createHash("sha256").update(readFileSync(path)).digest("hex");

const PACKAGE_NAMES = ["core", "passkey", "sdk", "base", "gift-cards", "solana", "swaps", "aleo", "bitcoin"];

export function shortVersion(version) {
  return version.replace(/^0\.1\.0-/, "");
}

export function expectedAssets(version) {
  const short = shortVersion(version);
  return {
    checksums: `SHA256SUMS-${short}`,
    sidecar: `z-stack-preview-${version}.tgz.sha256`,
    preview: `z-stack-preview-${version}.tgz`,
    packages: PACKAGE_NAMES.map(name => `z-stack-${name}-${version}.tgz`),
    receipt: `download-verification-${short}.json`,
  };
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  assert.equal(result.status, 0, `${command} ${args.join(" ")} failed`);
}

function verifyChecksumsFile(directory, file) {
  const result = spawnSync("sha256sum", ["--quiet", "--check", file], { cwd: directory, stdio: "inherit" });
  assert.equal(result.status, 0, `${file} verification failed in ${directory}`);
}

function sha256Lines(text) {
  return text.trim().split("\n").filter(Boolean).map(line => {
    const [hash, name] = line.trim().split(/\s+/);
    return { sha256: hash, filename: name.replace(/^\*/, "") };
  });
}

/**
 * Verify the release assets in `directory`. Returns the download-verification
 * receipt object (without `collectedAt`, which the caller stamps at write time).
 */
export function verifyDownloadedAssets({ directory, version, sourceCommit, keepScratch = false, scaffold = true }) {
  const assets = expectedAssets(version);
  const names = [assets.checksums, assets.sidecar, assets.preview, ...assets.packages];
  for (const name of names) assert.ok(existsSync(join(directory, name)), `missing asset ${name} in ${directory}`);

  // 1. The full-set checksums cover exactly the seven archives and the preview.
  const manifest = sha256Lines(readFileSync(join(directory, assets.checksums), "utf8"));
  assert.deepEqual([...manifest.map(entry => entry.filename)].sort(), [...assets.packages, assets.preview].sort(),
    `${assets.checksums} must cover exactly the seven package archives and the preview bundle`);
  verifyChecksumsFile(directory, assets.checksums);
  const manifestSha256 = manifest.map(entry => ({ filename: entry.filename, sha256: entry.sha256 }));

  // 2. The preview sidecar matches the downloaded preview archive.
  const [sidecarEntry] = sha256Lines(readFileSync(join(directory, assets.sidecar), "utf8"));
  assert.equal(sidecarEntry.filename, assets.preview, "sidecar must name the preview archive");
  const previewHash = sha256(join(directory, assets.preview));
  assert.equal(previewHash, sidecarEntry.sha256, "downloaded preview does not match its .sha256 sidecar");

  // 3. Extract the preview; verify PREVIEW.json and the internal inventory.
  const scratch = mkdtempSync(join(tmpdir(), "z-stack-dl-verify-"));
  let receipt;
  try {
    const extract = join(scratch, "extract");
    mkdirSync(extract);
    run("tar", ["-xzf", join(directory, assets.preview), "-C", extract], scratch);
    const previewRoot = join(extract, "z-stack-preview");
    assert.ok(existsSync(previewRoot), "preview bundle must contain the z-stack-preview directory");
    const previewJson = JSON.parse(readFileSync(join(previewRoot, "PREVIEW.json"), "utf8"));
    assert.equal(previewJson.version, version, "PREVIEW.json version mismatch");
    assert.equal(previewJson.dirty, false, "release preview must not be a dirty rehearsal bundle");
    if (sourceCommit) assert.equal(previewJson.revision, sourceCommit, "PREVIEW.json revision differs from the tagged source commit");
    const innerLines = sha256Lines(readFileSync(join(previewRoot, "SHA256SUMS"), "utf8"));
    verifyChecksumsFile(previewRoot, "SHA256SUMS");

    // 4. The nested archives inside the bundle match PREVIEW.json and the outer assets.
    const nestedDir = join(previewRoot, "artifacts");
    const nested = readdirSync(nestedDir).filter(file => file.endsWith(".tgz")).sort();
    assert.deepEqual(nested, [...assets.packages].sort(), "preview bundle must nest exactly the seven package archives");
    for (const name of PACKAGE_NAMES) {
      const entry = previewJson.packages[`@z-stack/${name}`];
      assert.ok(entry, `PREVIEW.json missing package @z-stack/${name}`);
      assert.equal(entry.version, version, `PREVIEW.json ${name} version mismatch`);
      const nestedHash = sha256(join(nestedDir, entry.filename));
      assert.equal(nestedHash, entry.sha256, `nested ${entry.filename} does not match PREVIEW.json`);
      const outer = manifest.find(item => item.filename === entry.filename);
      assert.equal(nestedHash, outer.sha256, `nested ${entry.filename} differs from the published outer archive`);
    }

    // 5. Scaffold through the documented user flow, install and build.
    if (scaffold) {
      const app = join(scratch, "wallet-app");
      run(process.execPath, [join(previewRoot, "scripts/create-example.mjs"), "browser-wallet", app, "--install"], scratch);
      buildConsumer(app, { env: { NODE_OPTIONS: "" } });
    }

    const sdkVersion = JSON.parse(readFileSync(join(previewRoot, "package.json"), "utf8")).version;
    assert.equal(sdkVersion, version, "preview package.json version mismatch");
    receipt = {
      schemaVersion: 1,
      version,
      sourceCommit: sourceCommit ?? previewJson.revision,
      preview: {
        filename: assets.preview,
        version: previewJson.version,
        revision: previewJson.revision,
        sha256MatchesSidecar: true,
        downloadedMatchesPreviewJson: true,
        nestedArchivesAllPresent: true,
        nestedArchivesAllSeven: true,
        nestedArchivesMatchPreviewJsonSha256: true,
        sdkVersion,
        manifestSha256,
      },
      acceptance: {
        extracted: true,
        sidecarVerified: true,
        innerChecksumsVerified: innerLines.length,
        scaffoldedApp: scaffold ? "browser-wallet" : undefined,
        installSucceeded: scaffold,
        buildSucceeded: scaffold,
      },
      limitations: [
        "This verifies archive integrity and scaffold reproducibility, not wallet behavior on a chain.",
        "Not a qualification of production Private Cloud, mainnet spending, physical devices, or macOS/Windows.",
      ],
    };
  } finally {
    if (!keepScratch) rmSync(scratch, { recursive: true, force: true });
  }
  if (!keepScratch) receipt.acceptance.downloadScratchFullyRemoved = !existsSync(scratch);
  return receipt;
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
    const assets = expectedAssets(version);
    const tag = `v${version}`;
    const sourceDir = option("source-dir");
    const out = resolve(option("out") ?? join(root, "artifacts", assets.receipt));
    const sourceCommit = process.env.RELEASE_SOURCE_COMMIT
      ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

    const download = mkdtempSync(join(tmpdir(), "z-stack-release-download-"));
    try {
      let directory;
      if (sourceDir) {
        directory = resolve(sourceDir);
        console.log(`Rehearsal: verifying staged assets in ${directory}`);
      } else {
        directory = download;
        const patterns = [assets.checksums, assets.sidecar, assets.preview, ...assets.packages];
        run("gh", ["release", "download", tag, "--clobber", "--dir", download, ...patterns.flatMap(pattern => ["--pattern", pattern])], root);
        console.log(`Downloaded the published assets of ${tag} into a fresh directory`);
      }
      const receipt = verifyDownloadedAssets({ directory, version, sourceCommit });
      receipt.collectedAt = new Date().toISOString();
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(receipt, null, 2) + "\n");
      console.log(`Download verification passed (${receipt.acceptance.innerChecksumsVerified} inner checksums, scaffold built): ${out}`);
    } finally {
      rmSync(download, { recursive: true, force: true });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
