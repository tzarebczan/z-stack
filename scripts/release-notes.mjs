#!/usr/bin/env node
// Release notes for an automated preview publication: the changelog section of
// the published version plus a fixed verification-and-limits frame. The human
// written release notes of earlier alphas were curated by hand; this template
// keeps every automated statement true at publish time, and the verification
// receipts uploaded next to the assets carry the exact evidence.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Extract one `## <version>` section from CHANGELOG.md. */
export function changelogSection(changelog, version) {
  const lines = changelog.split("\n");
  const start = lines.findIndex(line => line.trim() === `## ${version}`);
  assert.ok(start >= 0, `CHANGELOG.md has no \`## ${version}\` section; the release version bump must add its changelog entries first`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## \S/.test(lines[i])) { end = i; break; }
  }
  const body = lines.slice(start + 1, end).join("\n").trim();
  const versions = lines.filter(line => /^## \d+\.\d+\.\d+/.test(line)).map(line => line.slice(3).trim());
  const index = versions.indexOf(version);
  const previous = index >= 0 && index + 1 < versions.length ? versions[index + 1] : undefined;
  return { body, previous };
}

export function renderReleaseNotes({ version, changelog, sourceCommit, runUrl }) {
  const { body, previous } = changelogSection(changelog, version);
  const heading = previous ? `What is new since ${previous}` : `What is new in ${version}`;
  return `Research preview ${version}. Pin the matching ${version} package archives together. Native consumers keep the workspace crypto patch boundary documented in UPSTREAM.md. Nothing is published to npm or Cargo.

## ${heading}

${body}

## Verification

This release was built and published by the automated release workflow. Both production WASM engines (single-thread and multi-thread) were compiled fresh from the exact tagged source revision ${sourceCommit}, their source fingerprints verified against it, then the full \`pnpm release:check\` gate passed: type checks, license inventories, documentation links, patch provenance, the SDK/core/passkey/Base/gift-card/Solana/swaps test suites, and every installed archive consumer. The preview bundle's internal checksums were verified after packing, and all published assets were downloaded back and re-verified — including scaffolding and building a browser-wallet app from the downloaded bundle — before publication. The receipts record the exact evidence:

- \`release-verification-${version.replace(/^0\.1\.0-/, "")}.json\` — build provenance, toolchain and executed checks
- \`download-verification-${version.replace(/^0\.1\.0-/, "")}.json\` — post-publish download, checksum and scaffold acceptance
- \`SHA256SUMS-verification-${version.replace(/^0\.1\.0-/, "")}\` — checksums of the two receipts

Workflow run: ${runUrl}

Assets: all nine package archives (core, passkey, sdk, base, gift-cards, solana, swaps, aleo, bitcoin) and the preview bundle. Verify with the full-set checksums file, the preview \`.sha256\` sidecar and the extracted preview's internal \`SHA256SUMS\`.

This preview does not qualify production Private Cloud, mainnet spending, funded consensus-upgrade acceptance, physical devices, or macOS/Windows. Passing checks is not an independent security audit.
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const out = args[args.indexOf("--out") + 1] || join(root, "artifacts", "release-notes.md");
    const version = JSON.parse(readFileSync(join(root, "packages/sdk/package.json"), "utf8")).version;
    const sourceCommit = process.env.RELEASE_SOURCE_COMMIT
      ?? (await import("node:child_process")).execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const runUrl = process.env.RELEASE_RUN_URL ?? "(local rehearsal)";
    const notes = renderReleaseNotes({ version, changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"), sourceCommit, runUrl });
    writeFileSync(out, notes);
    console.log(`Release notes for ${version}: ${out}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
