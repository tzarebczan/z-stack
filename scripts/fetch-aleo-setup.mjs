#!/usr/bin/env node
/**
 * Fetches the setup files that proving a USDCx transfer needs (about 91 MB), for the native test and local servers.
 *
 *   node scripts/fetch-aleo-setup.mjs [directory]
 *
 * The prover checks every file against the hash built into snarkVM; this only checks that downloads are complete.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIRROR = "https://s3.us-west-1.amazonaws.com/mainnet.parameters";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = JSON.parse(readFileSync(join(root, "crates", "aleo-prover", "setup-files.json"), "utf8"));
const directory = process.argv[2] ? resolve(process.argv[2]) : join(root, "crates", "aleo-prover", "setup");
mkdirSync(directory, { recursive: true });
for (const { name, size } of files) {
  const path = join(directory, name);
  if (existsSync(path)) continue;
  const response = await fetch(`${MIRROR}/${name}`);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== size) throw new Error(`${name}: incomplete`);
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  console.log(`${name}: ${bytes.length} bytes`);
}
