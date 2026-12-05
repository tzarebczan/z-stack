import assert from "node:assert/strict";
import { test } from "node:test";
import { peekSnapshotBytes } from "../src/wasm-client-preview.ts";

const queued = {
  magic: "zstk1",
  network: "mainnet",
  ufvk: "uview1queued",
  unifiedAddress: "u1queued",
  birthday: 100,
  scannedHeight: 200,
  saplingAvailable: 0,
  orchardAvailable: 30_000,
  ironwoodAvailable: 0,
  transparentAvailable: 0,
  totalAvailable: 30_000,
  totalPending: 15_000,
  verificationPending: true,
  notes: [
    { pool: "orchard", valueZat: 30_000, spent: false },
    { pool: "orchard", valueZat: 15_000, spent: false },
  ],
};

test("peekSnapshotBytes does not recount a note whose transaction is still queued", () => {
  const w = peekSnapshotBytes(new TextEncoder().encode(JSON.stringify(queued)));
  assert.ok(w);
  assert.equal(w.balance.orchardAvailable, 30_000);
  assert.equal(w.balance.totalAvailable, 30_000);
  assert.equal(w.balance.totalPending, 15_000);
  assert.equal(w.balance.verificationPending, true);
});

test("peekSnapshotBytes paints UA and balance without wasm", () => {
  const bytes = new TextEncoder().encode(JSON.stringify({
    magic: "zstk1",
    network: "mainnet",
    unifiedAddress: "u1peek",
    transparentAddress: "t1peek",
    birthday: 100,
    scannedHeight: 200,
    treesReady: true,
    notes: [
      { pool: "orchard", valueZat: 50_000, spent: false },
      { pool: "orchard", valueZat: 10_000, spent: true },
    ],
    utxos: [{ valueZat: 1_000, spent: false }],
  }));
  const w = peekSnapshotBytes(bytes);
  assert.ok(w);
  assert.equal(w.unifiedAddress, "u1peek");
  assert.equal(w.balance.orchardAvailable, 50_000);
  assert.equal(w.balance.transparentAvailable, 1_000);
  assert.equal(w.balance.totalAvailable, 51_000);
  assert.equal(w.balance.verificationPending, undefined);
});

test("peekSnapshotBytes counts notes in a large zstk1 header", () => {
  const head = JSON.stringify({
    magic: "zstk1",
    network: "mainnet",
    unifiedAddress: "u1peek",
    birthday: 3_368_308,
    scannedHeight: 3_472_882,
    orchardAvailable: 701_929,
    totalAvailable: 701_929,
    notes: [
      { pool: "orchard", valueZat: 200_000, spent: false },
      { pool: "orchard", valueZat: 200_000, spent: false },
      { pool: "orchard", valueZat: 200_000, spent: false },
      { pool: "orchard", valueZat: 101_929, spent: false },
    ],
  }).slice(0, -1);
  const bytes = new TextEncoder().encode(`${head},"pad":"${"x".repeat(5 * 1024 * 1024)}"}`);
  assert.ok(bytes.byteLength > 4 * 1024 * 1024);
  const w = peekSnapshotBytes(bytes);
  assert.ok(w);
  assert.equal(w.balance.orchardAvailable, 701_929);
  assert.equal(w.balance.totalAvailable, 701_929);
});

test("peekSnapshotBytes uses header totals when notes sit past 512KB", () => {
  const head = '{"magic":"zstk1","network":"mainnet","unifiedAddress":"u1peek","birthday":1,"scannedHeight":2,"orchardAvailable":701929,"totalAvailable":701929,"pad":"';
  const bytes = new TextEncoder().encode(
    `${head}${"x".repeat(5 * 1024 * 1024)}","notes":[{"pool":"orchard","valueZat":1,"spent":false}]}`,
  );
  const w = peekSnapshotBytes(bytes);
  assert.ok(w);
  assert.equal(w.balance.orchardAvailable, 701_929);
  assert.equal(w.balance.totalAvailable, 701_929);
});

test("peekSnapshotBytes keeps verificationPending in a binary preview", () => {
  const json = new TextEncoder().encode(JSON.stringify({
    ...queued,
    notes: undefined,
  }));
  const frame = new Uint8Array(12 + json.length + 1);
  frame.set(new TextEncoder().encode("ZSTKCBR1"), 0);
  new DataView(frame.buffer).setUint32(8, json.length, true);
  frame.set(json, 12);
  const w = peekSnapshotBytes(frame);
  assert.ok(w);
  assert.equal(w.balance.orchardAvailable, 30_000);
  assert.equal(w.balance.totalPending, 15_000);
  assert.equal(w.balance.verificationPending, true);
});
