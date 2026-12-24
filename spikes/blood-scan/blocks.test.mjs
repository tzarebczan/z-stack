import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http2";
import test from "node:test";
import { blockRange, checkRanges, readPack, treeSizes } from "./blocks.mjs";

const ranges = JSON.parse(readFileSync(new URL("./blocks.json", import.meta.url)));

test("the gate requires all four ranges and all pins before fetching", () => {
  checkRanges(ranges);
  assert.throws(() => checkRanges([]), /four mainnet ranges/);
  assert.throws(() => checkRanges(ranges.with(1, ranges[0])), /unexpected mainnet range/);
  for (const field of ["end", "sha256", "packSha256"]) {
    const incomplete = structuredClone(ranges);
    delete incomplete[0][field];
    assert.throws(() => checkRanges(incomplete), new RegExp(field));
  }
});

test("replacing both paid categories with unpaid scans changes the pack pin", () => {
  const group = (name, paid) => {
    const count = Buffer.of(1, 0, 0, 0);
    const record = Buffer.alloc(16 + 64 + 148 + 84);
    [2, 64, 148, Number(paid)].forEach((n, i) => record.writeUInt32LE(n, 4 * i));
    record[16 + 64 + 148] = Number(paid);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(record.length);
    return Buffer.concat([Buffer.from(name), count, length, record]);
  };
  const pack = (paid) => Buffer.concat([group("separate", false), group("gathered", false), group("paid one", paid), group("paid all", paid)]);
  const range = { ...ranges[0], packSha256: createHash("sha256").update(pack(true)).digest("hex") };
  assert.equal(readPack(pack(true), range)["paid all"][0].found, 1);
  assert.throws(() => readPack(pack(false), range), /scan pack .* differs/);
});

test("ChainMetadata merges per field, including explicit zero", () => {
  const block = (...parts) => Buffer.from(parts.flatMap((part) => [66, part.length, ...part]));
  assert.deepEqual(treeSizes(block([16, 69], [24, 0])), [69, 0]);
  assert.deepEqual(treeSizes(block([24, 1], [16, 69])), [69, 1]);
  assert.deepEqual(treeSizes(block([24, 1], [24, 0])), [0, 0]);
  assert.throws(() => treeSizes(block([16], [24, 1])), /ends early/);
  assert.throws(() => treeSizes(block([0, 0])), /field number/);
  assert.throws(() => treeSizes(block([16, ...Array(10).fill(128), 0])), /ten bytes/);
});

test("GetBlockRange expects one protobuf frame per requested height", async (t) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  let type = "application/grpc+proto";
  server.on("stream", (stream) => {
    stream.respond({ "content-type": type }, { waitForTrailers: true });
    stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }));
    stream.end(Buffer.alloc(5));
  });
  assert.deepEqual(await blockRange(1, 1, url), [Buffer.alloc(0)]);
  await assert.rejects(blockRange(1, 2, url), /incomplete block range/);
  type = "application/grpc+json";
  await assert.rejects(blockRange(1, 1, url), /expected gRPC protobuf/);
});
