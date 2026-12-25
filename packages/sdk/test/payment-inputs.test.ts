import assert from "node:assert/strict";
import { test } from "node:test";
import { createEngineClient } from "../src/engine.ts";
import { expiryBlocks, parseInputsSpent, parsePaymentInputs, parseReceivedAt, receivedAtConfirmations } from "../src/payment-inputs.ts";
import { proveOnWallet } from "../src/worker-seed.ts";

const input = `ironwood:${"ab".repeat(32)}`;

test("an expiry is a whole number of 20 to 120 blocks, or the default", () => {
  assert.equal(expiryBlocks(undefined), undefined);
  assert.deepEqual([20, 40, 120].map(expiryBlocks), [20, 40, 120]);
  for (const bad of [0, 19, 121, 40.5, NaN, "40", null]) assert.throws(() => expiryBlocks(bad), /20 to 120/);
});

test("unclear engine answers are errors that quote nothing", () => {
  const good = { feeZat: 15_000, expiryHeight: 1_040, inputs: [input] };
  assert.deepEqual(parsePaymentInputs(JSON.stringify(good)), { ...good, feeZat: "15000" });
  for (const change of [{ feeZat: -1 }, { expiryHeight: "1" }, { inputs: [] }, { inputs: [1, input] }])
    assert.throws(() => parsePaymentInputs(JSON.stringify({ ...good, ...change })),
      (error: Error) => /invalid payment inputs/.test(error.message) && !error.message.includes("abab"));
  const by = { txid: "ef".repeat(32), height: 6 };
  // An engine that does not name the spender leaves it unknown.
  assert.deepEqual(parseInputsSpent({ height: 7, spent: [true, null] }, 2), { height: 7, spent: [true, null], spentBy: [null, null] });
  assert.deepEqual(parseInputsSpent({ height: 7, spent: [true, true], spentBy: [by, null] }, 2), { height: 7, spent: [true, true], spentBy: [by, null] });
  for (const bad of [null, {}, { height: 7, spent: [false] }, { height: 7, spent: [false, 0] }, { spent: [false, false] },
    { height: 7, spent: [true, false], spentBy: [by] }, { height: 7, spent: [true, false], spentBy: [null, by] },
    { height: 7, spent: [true, null], spentBy: [{ ...by, txid: "ef" }, null] }, { height: 7, spent: [true, null], spentBy: [{ txid: by.txid }, null] }])
    assert.throws(() => parseInputsSpent(bad, 2), /invalid answer/);
});

test("the scan worker passes the expiry on, and passes nothing new without one", () => {
  const calls: unknown[][] = [];
  const answer = (...args: unknown[]) => { calls.push(args); return JSON.stringify({ hex: "00", txid: "11" }); };
  const wallet = { proveSend: answer, proveTransparentSend: answer };
  for (const kind of ["send", "sendTransparent"] as const) {
    proveOnWallet(wallet, { kind, to: "to", amountZec: "1", expiryBlocks: 40 }, "words");
    proveOnWallet(wallet, { kind, to: "to", amountZec: "1" }, "words");
  }
  assert.deepEqual(calls.map((args) => [args.length, args.at(-1)]), [[7, 40], [6, undefined], [5, 40], [4, undefined]]);
});

test("the native bridge gets the inputs in the body, never in the address", async (t) => {
  const asked: [string, RequestInit | undefined][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    asked.push([String(url), init]);
    return Response.json({ height: 9, spent: [false] });
  });
  const wallet = createEngineClient("http://127.0.0.1:8787");
  assert.deepEqual(await wallet.inputsSpent([input]), { height: 9, spent: [false], spentBy: [null] });
  assert.ok(asked[0]![0].endsWith("/inputs/spent"));
  assert.deepEqual(JSON.parse(String(asked[0]![1]!.body)), { inputs: [input] });
  for (const options of [{ expiryBlocks: 40 }, { requirePayment: true }])
    await assert.rejects(wallet.send("u1", "1", undefined, options), /browser engine/);
});

test("receivedAt validates minConfirmations, parses null/result, and posts to /received/at on native", async (t) => {
  assert.deepEqual([1, 10, 1_000].map(receivedAtConfirmations), [1, 10, 1_000]);
  for (const bad of [0, -1, 1.5, NaN, Infinity, 0x1_0000_0000, "1000", null, undefined])
    assert.throws(() => receivedAtConfirmations(bad), /positive integer/);

  assert.equal(parseReceivedAt(null), null);
  assert.deepEqual(parseReceivedAt({ height: 2_000, receivedZat: 668_000 }), {
    height: 2_000,
    receivedZat: 668_000,
  });
  for (const bad of [undefined, {}, { height: -1, receivedZat: 0 }, { height: 1, receivedZat: "0" }])
    assert.throws(() => parseReceivedAt(bad), /invalid answer/);

  const asked: [string, RequestInit | undefined][] = [];
  let reply: unknown = { height: 2_000, receivedZat: 668_000 };
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    asked.push([String(url), init]);
    return Response.json(reply);
  });
  const wallet = createEngineClient("http://127.0.0.1:8787");
  assert.deepEqual(await wallet.receivedAt("u1refund", { minConfirmations: 1_000 }), {
    height: 2_000,
    receivedZat: 668_000,
  });
  assert.ok(asked[0]![0].endsWith("/received/at"));
  assert.deepEqual(JSON.parse(String(asked[0]![1]!.body)), {
    address: "u1refund",
    minConfirmations: 1_000,
  });
  reply = null;
  assert.equal(await wallet.receivedAt("u1refund", { minConfirmations: 1_000 }), null);
  await assert.rejects(wallet.receivedAt("u1refund", { minConfirmations: 0 }), /positive integer/);
});
