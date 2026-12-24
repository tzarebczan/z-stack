#!/usr/bin/env node
/**
 * Fetches the setup files that proving a USDCx transfer needs (about 141 MB), for the native test and local servers.
 *
 *   node scripts/fetch-aleo-setup.mjs [directory]
 *
 * The prover checks every file against the hash built into snarkVM; this only checks that downloads are complete.
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MIRROR = "https://s3.us-west-1.amazonaws.com/mainnet.parameters";
const FILES = [
  "powers-of-beta-16.usrs.84631bc",
  "powers-of-beta-17.usrs.7c27308",
  "powers-of-beta-18.usrs.7a12bcb",
  "powers-of-beta-19.usrs.e535d44",
  "powers-of-beta-20.usrs.3daad5e",
  "shifted-powers-of-beta-17.usrs.2025178",
  "shifted-powers-of-beta-18.usrs.9a1859e",
  "shifted-powers-of-beta-19.usrs.662e343",
];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = process.argv[2] ? resolve(process.argv[2]) : join(root, "crates", "aleo-prover", "setup");
mkdirSync(directory, { recursive: true });
for (const name of FILES) {
  const path = join(directory, name);
  if (existsSync(path)) continue;
  const response = await fetch(`${MIRROR}/${name}`);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== Number(response.headers.get("content-length"))) throw new Error(`${name}: incomplete`);
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  console.log(`${name}: ${bytes.length} bytes`);
}
