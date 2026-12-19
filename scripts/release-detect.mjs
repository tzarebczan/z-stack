#!/usr/bin/env node
// Release trigger decision for the automated preview publication workflow.
//
// A main push publishes when the synchronized package version has no matching
// git tag or GitHub release yet. A version already published on main skips
// quietly so later feature pushes do not retrigger or overwrite. Every
// inconsistent state (existing draft, tag without release, release tagged on a
// commit outside this main ancestry) fails fast: publication is immutable and
// must never overwrite an existing release or tag.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertReleaseVersions } from "./release-versions.mjs";
import { changelogSection } from "./release-notes.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function decideRelease({ version, tagTarget, releaseState, tagOnMain }) {
  assert.ok(typeof version === "string" && version.length > 0, "version required");
  assert.ok([undefined, "none", "draft", "published"].includes(releaseState), `unexpected release state ${releaseState}`);
  const state = releaseState ?? "none";
  if (state === "draft") {
    return { action: "fail", reason: `A draft release for v${version} already exists. Publication is immutable and never overwritten: inspect and remove the leftover draft manually, then re-run.` };
  }
  if (state === "published") {
    if (tagOnMain) return { action: "skip", reason: `Version ${version} is already published as v${version} on this main ancestry; nothing to release.` };
    return { action: "fail", reason: `A published release v${version} exists but its tag is not on this main ancestry. Refusing to guess; inspect manually.` };
  }
  if (tagTarget) {
    return { action: "fail", reason: `Git tag v${version} already exists (${tagTarget}) without a release. Refusing to reuse or move an existing tag; inspect manually.` };
  }
  return { action: "publish", reason: `Version ${version} has no tag or release; publishing v${version}.` };
}

function gh(args) {
  const result = execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return result.trim();
}

function ghQuiet(args) {
  try {
    return gh(args);
  } catch (error) {
    if (/release not found|not found/i.test(String(error.stderr ?? error.message))) return undefined;
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const rehearsal = process.argv.includes("--rehearsal");
    const version = assertReleaseVersions(root);
    assert.match(version, /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/, `Refusing to publish non-prerelease version ${version}; this workflow automates alpha previews only`);
    const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
    const section = changelogSection(changelog, version);
    assert.ok(section.body.length > 0, `CHANGELOG.md has no entries under ## ${version}`);

    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    let tagTarget;
    if (!rehearsal) {
      execFileSync("git", ["fetch", "--tags", "--force", "origin"], { cwd: root, stdio: "inherit" });
      try {
        tagTarget = execFileSync("git", ["rev-parse", `refs/tags/v${version}^{commit}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      } catch { tagTarget = undefined; }
    }
    let releaseState = "none";
    if (!rehearsal) {
      const view = ghQuiet(["release", "view", `v${version}`, "--json", "isDraft,tagName"]);
      if (view) releaseState = JSON.parse(view).isDraft ? "draft" : "published";
    }
    let tagOnMain = false;
    if (tagTarget) {
      const check = spawnSync("git", ["merge-base", "--is-ancestor", tagTarget, head], { cwd: root, encoding: "utf8" });
      assert.notEqual(check.status, null, "git merge-base did not run");
      assert.ok([0, 1].includes(check.status), `git merge-base failed: ${check.stderr}`);
      tagOnMain = check.status === 0;
    }
    const decision = rehearsal
      ? { action: "rehearse", reason: "Manual dry-run rehearsal: running the full pipeline without creating a tag or release." }
      : decideRelease({ version, tagTarget, releaseState, tagOnMain });
    if (decision.action === "fail") throw new Error(decision.reason);

    const tag = `v${version}`;
    const outputs = { action: decision.action, version, tag, head, notes: decision.reason };
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
    }
    console.log(JSON.stringify(outputs, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
