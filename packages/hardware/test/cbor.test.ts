import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCborPrefix, encodeCbor, type CborValue } from "../src/index";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("encodes the RFC 8949 examples", () => {
  const cases: [CborValue, string][] = [
    [0, "00"],
    [23, "17"],
    [24, "1818"],
    [1000, "1903e8"],
    [1_000_000, "1a000f4240"],
    [1_000_000_000_000, "1b000000e8d4a51000"],
    [-1, "20"],
    [-1000, "3903e7"],
    [false, "f4"],
    [true, "f5"],
    [null, "f6"],
    ["IETF", "6449455446"],
    ["\u00fc", "62c3bc"],
    [Uint8Array.of(1, 2, 3, 4), "4401020304"],
    [[1, [2, 3], [4, 5]], "8301820203820405"],
    [{ a: 1, b: [2, 3] }, "a26161016162820203"],
  ];
  for (const [value, encoded] of cases) {
    assert.equal(hex(encodeCbor(value)), encoded);
    assert.deepEqual(decodeCborPrefix(new Uint8Array(Buffer.from(encoded, "hex"))), { value, length: encoded.length / 2 });
  }
});

test("reports an incomplete value and leaves trailing bytes", () => {
  const message = encodeCbor({ id: "7", result: new Uint8Array(300).fill(9) });
  for (let cut = 0; cut < message.length; cut += 17) assert.equal(decodeCborPrefix(message.slice(0, cut)), null);
  const two = new Uint8Array([...message, ...encodeCbor(1)]);
  assert.equal(decodeCborPrefix(two)?.length, message.length);
});

test("rejects what Jade never sends", () => {
  assert.throws(() => decodeCborPrefix(Uint8Array.of(0x9f, 0x01, 0xff)), /indefinite/);
  assert.throws(() => decodeCborPrefix(Uint8Array.of(0xa1, 0x01, 0x02)), /text/);
  assert.throws(() => decodeCborPrefix(Uint8Array.of(0xc0, 0x00)), /tags/);
  assert.throws(() => decodeCborPrefix(new Uint8Array(40).fill(0x81)), /deep/);
  assert.throws(() => encodeCbor(1.5), /floats/);
});
