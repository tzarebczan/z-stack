#!/usr/bin/env node
/**
 * Writes packages/aleo/src/usdcx-programs.ts: the deployed USDCx programs that proving on the device accepts.
 *
 *   node scripts/update-usdcx-pins.mjs [--check] [--save=directory]
 *
 * `--check` only compares. `--save` also writes the source of each program, to review before a change is committed: a
 * program can reveal what USDCx keeps private, and the pins are all that keeps a node from passing off such a one.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = process.env.ALEO_API || "https://api.provable.com/v2/mainnet";
const USDCX = "usdcx_stablecoin.aleo";
const AUTOJOIN = "aj_usdcx_stablecoin_2_10.aleo";
const SHIELDED = "shielded_usdcx_wrapper.aleo";
const BRIDGE = "usdcx_bridge_v2.aleo";
const PINNED_FUNCTIONS = {
  [SHIELDED]: ["private_burn"],
  [BRIDGE]: ["burn_public"],
  [USDCX]: ["transfer_public", "transfer_public_to_private", "transfer_private", "transfer_private_to_public", "join", "burn_public"],
  // Browser default stops at 5 (exponent 18). Native supports up to 9 (19); 10 needs 20.
  [AUTOJOIN]: ["join_3", "join_4", "join_5", "join_6", "join_7", "join_8", "join_9"],
};
/** Built into the prover. */
const BUILT_IN = "credits.aleo";

const check = process.argv.includes("--check");
const save = process.argv.find((arg) => arg.startsWith("--save="))?.slice("--save=".length);
const output = join(dirname(fileURLToPath(import.meta.url)), "..", "packages", "aleo", "src", "usdcx-programs.ts");

async function get(path) {
  const response = await fetch(`${API}${path}`);
  assert.ok(response.ok, `${path}: HTTP ${response.status}`);
  return response.json();
}

/** The numbers a verifying key starts with: public inputs, variables, constraints and the non-zero entries of A, B, C. */
function circuitInfo(key) {
  const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  let [bits, count] = [0n, 0];
  for (const character of key.slice("verifier1".length, "verifier1".length + 80)) {
    bits = (bits << 5n) | BigInt(alphabet.indexOf(character));
    count += 5;
  }
  const byte = (index) => (bits >> BigInt(count - 8 * (index + 1))) & 0xffn;
  // After a version byte.
  return Array.from({ length: 6 }, (_, i) => {
    let value = 0n;
    for (let j = 7; j >= 0; j--) value = (value << 8n) | byte(1 + 8 * i + j);
    return Number(value);
  });
}

/** `Prover::setup_exponent` in crates/aleo-prover, whose tests compare the two. */
function setupExponent(key) {
  const [, variables, constraints, ...nonZero] = circuitInfo(key);
  const domain = (n) => 2 ** Math.ceil(Math.log2(n));
  const hiding = 2 * 2 + 2;
  const degree = Math.max(Math.max(domain(variables), domain(constraints)) + hiding, domain(Math.max(...nonZero)) - 1);
  return Math.ceil(Math.log2(degree + 1));
}

const pins = {};
async function add(id) {
  if (id === BUILT_IN || pins[id]) return;
  const [source, edition] = await Promise.all([get(`/program/${id}`), get(`/program/${id}/latest_edition`)]);
  assert.equal(typeof source, "string");
  assert.ok(Number.isInteger(edition));
  if (save) {
    mkdirSync(resolve(save), { recursive: true });
    writeFileSync(join(resolve(save), id), source);
  }
  for (const [, imported] of source.matchAll(/^\s*import\s+([a-z][a-z0-9_]*\.aleo)\s*;/gm)) await add(imported);
  const functions = {};
  // An amendment replaces verifying keys, and leaves the source and the edition as they are.
  const { amendment_count: amendments } = await get(`/program/${id}/amendment_count`);
  assert.ok(Number.isInteger(amendments));
  if (Object.hasOwn(PINNED_FUNCTIONS, id)) {
    if (id === USDCX) {
      // A call into another program would be proven too, and need its key as well.
      assert.ok(!/^\s*call\s/m.test(source), `${id} calls other functions now`);
    } else if (id === AUTOJOIN) {
      // Autojoin may only call `usdcx_stablecoin.aleo/join`.
      for (const [, target] of source.matchAll(/^\s*call\s+([^\s]+)/gm)) {
        assert.equal(target, `${USDCX}/join`, `${id} calls unexpected target ${target}`);
      }
    } else {
      const fn = id === SHIELDED ? "private_burn" : "burn_public";
      const body = source.split(`function ${fn}:`)[1]?.split(`finalize ${fn}:`)[0];
      assert.ok(body, `${id}/${fn} missing`);
      const calls = [...body.matchAll(/^\s*call\s+([^\s]+)/gm)].map(([, target]) => target);
      assert.deepEqual(calls, id === SHIELDED
        ? [`${USDCX}/transfer_private_to_public`, `${BRIDGE}/burn_public`]
        : [`${USDCX}/burn_public`]);
    }
    const latest = amendments > 0 ? `${id}/${edition}/${amendments - 1}` : id;
    const deployment = await get(`/transaction/${await get(`/find/transactionID/deployment/${latest}`)}`);
    const keys = new Map(deployment.deployment.verifying_keys.map(([name, [key]]) => [name, key]));
    for (const name of PINNED_FUNCTIONS[id]) {
      const verifyingKey = keys.get(name);
      assert.match(verifyingKey ?? "", /^verifier1[a-z0-9]+$/, `${id}/${name} has no verifying key`);
      functions[name] = { verifyingKey, setupExponent: setupExponent(verifyingKey) };
    }
  }
  // An upgrade in the meantime would mix two versions.
  assert.equal(await get(`/program/${id}/latest_edition`), edition, `${id} is being upgraded`);
  pins[id] = { edition, sha256: createHash("sha256").update(source).digest("hex"), functions };
}
await add(USDCX);
await add(AUTOJOIN);
await add(SHIELDED);

const sorted = Object.fromEntries(Object.entries(pins).sort(([a], [b]) => (a < b ? -1 : 1)));
const text = `/** Written by \`node scripts/update-usdcx-pins.mjs\`. */
import type { AleoProgramPin } from "./local";

/** The deployments of USDCx and of the programs it imports that this version was reviewed with. */
export const USDCX_PROGRAMS: Readonly<Record<string, AleoProgramPin>> = ${JSON.stringify(sorted, null, 2)};
`;
if (check) {
  assert.equal(text, readFileSync(output, "utf8"), "USDCx has changed on the network");
  console.log("The pins match the network");
} else {
  writeFileSync(output, text);
  console.log(`Wrote ${Object.keys(sorted).length} programs`);
}
