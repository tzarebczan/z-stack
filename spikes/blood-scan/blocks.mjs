// Compares both sides on real blocks of Zcash's mainnet, for a wallet that is made up on the spot. It
// is timed on the blocks as they are, and compared on them again with payments to it in between. Run
// gate.mjs first, which builds everything. Needs a light wallet server.
// Usage: node blocks.mjs [--server https://zec.rocks:443] [--native-only]
// Exits with 1 when results differ, or when a server returns other blocks than blocks.json names.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:http2";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load, median, read } from "./module.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const build = join(root, "build");
const args = process.argv.slice(2);
const server = args.includes("--server") ? args[args.indexOf("--server") + 1] : "https://zec.rocks:443";

/** The fields of a protobuf message, as [number, value] with a Buffer or a number. */
function* fields(message) {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = message[at++];
      if (byte === undefined) throw new Error("a message ends early");
      value += (byte & 127) * scale;
      if (!Number.isSafeInteger(value)) throw new Error("a number is too large");
      if (byte < 128) return value;
    }
  };
  while (at < message.length) {
    const tag = varint();
    const [number, type] = [Math.floor(tag / 8), tag % 8];
    if (type === 0) yield [number, varint()];
    else if (type === 2) {
      const length = varint();
      if (at + length > message.length) throw new Error("a message ends early");
      yield [number, message.subarray(at, (at += length))];
    } else throw new Error(`unknown field type ${type}`);
  }
}

function all(message, number, type = "object") {
  const values = [...fields(message)].filter(([other]) => other === number).map(([, value]) => value);
  if (values.some((value) => typeof value !== type)) throw new Error(`field ${number} has another type`);
  return values;
}
/** The last one counts, and a missing number is zero. */
const number = (message, field) => all(message, field, "number").at(-1) ?? 0;
function bytesOf(message, field, length) {
  const value = all(message, field).at(-1);
  if (value?.length !== length) throw new Error(`field ${field} does not have ${length} bytes`);
  return value;
}

function varint(value) {
  const bytes = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
  return Buffer.from([...bytes, value]);
}
const bytes = (number, value) => Buffer.concat([varint(number * 8 + 2), varint(value.length), value]);
const blockId = (height) => Buffer.concat([varint(8), varint(height)]);

/** Calls GetBlockRange, and returns each CompactBlock. */
function blockRange(from, to) {
  // BlockRange: start, end, and the pools Orchard and Ironwood.
  const request = Buffer.concat([bytes(1, blockId(from)), bytes(2, blockId(to)), bytes(3, Buffer.from([3, 4]))]);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(request.length, 1);
  return new Promise((resolve, reject) => {
    const session = connect(server);
    const fail = (error) => {
      clearTimeout(timer);
      session.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error(`${server} takes too long`)), 120_000);
    session.on("error", fail);
    const stream = session.request({
      ":method": "POST",
      ":path": "/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetBlockRange",
      "content-type": "application/grpc",
      te: "trailers",
    });
    const chunks = [];
    let trailers = {};
    stream.on("response", (headers) => {
      if (headers[":status"] !== 200 || !headers["content-type"]?.startsWith("application/grpc")) fail(new Error(`${server} answers ${headers[":status"]}`));
      else if (headers["grpc-status"] !== undefined) fail(new Error(`${server} refuses: ${headers["grpc-message"]}`));
    });
    stream.on("trailers", (headers) => (trailers = headers));
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("error", fail);
    stream.on("end", () => {
      if (trailers["grpc-status"] !== "0") return fail(new Error(`${server} stops: ${trailers["grpc-message"] ?? "no status"}`));
      const data = Buffer.concat(chunks);
      const messages = [];
      for (let at = 0; at < data.length; ) {
        const end = at + 5 <= data.length ? at + 5 + data.readUInt32BE(at + 1) : Infinity;
        if (end > data.length || data[at] !== 0) return fail(new Error("the answer ends early or is compressed"));
        messages.push(data.subarray(at + 5, end));
        at = end;
      }
      clearTimeout(timer);
      session.close();
      resolve(messages);
    });
    stream.end(Buffer.concat([head, request]));
  });
}

/** The same, asking again after a failure. */
async function blockRangeAgain(from, to) {
  for (let wait = 5; ; wait *= 3) {
    try {
      return await blockRange(from, to);
    } catch (error) {
      if (wait > 45) throw error;
      console.error(`${error.message}, asking again in ${wait} s`);
      await new Promise((resolve) => setTimeout(resolve, 1000 * wait));
    }
  }
}

/** Each pool as rust/src/lib.rs numbers it, with its field in a CompactTx and that of its tree's size in ChainMetadata. */
const POOLS = [
  { pool: 2, actions: 6, size: 2 },
  { pool: 3, actions: 9, size: 3 },
];

/** Every transaction with shielded outputs in these pools, as rust/src/bin/parity/native.rs reads it. */
async function fetchOutputs(from, to) {
  const parts = [];
  // The block before is only there for its hash and tree sizes.
  let height = from - 1;
  let previous;
  for (let start = height; start <= to; start += 1000) {
    for (const block of await blockRangeAgain(start, Math.min(start + 999, to))) {
      if (number(block, 2) !== height) throw new Error(`block ${number(block, 2)} instead of ${height}`);
      const [hash, metadata] = [bytesOf(block, 3, 32), all(block, 8).at(-1)];
      if (previous && !previous.hash.equals(bytesOf(block, 4, 32))) throw new Error(`block ${height} does not follow the one before`);
      if (!metadata) throw new Error(`block ${height} has no tree sizes`);
      const sizes = POOLS.map(({ size }) => number(metadata, size));
      const counts = POOLS.map(() => 0);
      for (const transaction of previous ? all(block, 7) : []) {
        for (const [i, { pool, actions }] of POOLS.entries()) {
          const outputs = all(transaction, actions).map((action) => Buffer.concat([32, 32, 32, 52].map((length, field) => bytesOf(action, field + 1, length))));
          if (outputs.length === 0) continue;
          counts[i] += outputs.length;
          const head = Buffer.alloc(12);
          [height, pool, outputs.length].forEach((value, i) => head.writeUInt32LE(value, 4 * i));
          parts.push(head, ...outputs);
        }
      }
      // Every output adds a leaf to its pool's tree, so none is missing.
      if (previous?.sizes.some((size, i) => size + counts[i] !== sizes[i])) throw new Error(`block ${height} has other outputs than its trees`);
      previous = { hash: Buffer.from(hash), sizes };
      height++;
    }
  }
  if (height !== to + 1) throw new Error(`the blocks end at ${height - 1}`);
  // As explorers show it.
  return { outputs: Buffer.concat(parts), end: previous.hash.reverse().toString("hex") };
}

/** Scans every record of a pack in WebAssembly, and returns the rows of the table. */
function webAssembly(pack) {
  // The last two hold the payments, and are only compared.
  const records = {};
  let at = 0;
  for (const name of ["separate", "gathered", "paid one", "paid all"]) {
    if (pack.toString("latin1", at, at + 8) !== name) throw new Error(`the pack has no records "${name}"`);
    const count = pack.readUInt32LE(at + 8);
    if (count === 0) throw new Error(`the pack has no records "${name}"`);
    at += 12;
    records[name] = Array.from({ length: count }, (_, i) => {
      const length = pack.readUInt32LE(at);
      return read(`${name} ${i}`, pack.subarray(at + 4, (at += 4 + length)));
    });
  }
  if (at !== pack.length) throw new Error("the pack has more records than it says");
  return Object.entries(records).flatMap(([name, scans]) => {
    const sides = ["rust", "blood"].map((side) => {
      const path = side === "blood" ? join(build, "blood.wasm") : join(build, "rust-wasm/wasm32-unknown-unknown/release/scan_parity.wasm");
      const module = load(path, side);
      const runs = scans.map((scan) => module.prepare(scan));
      return () => runs.reduce((sum, run) => sum + run(1), 0);
    });
    const [runRust, runBlood] = sides;
    for (const pass of sides) pass();
    if (name.startsWith("paid")) return [];
    // Long enough for V8 to have replaced its baseline code.
    for (const pass of sides) for (let spent = 0; spent < 1000; ) spent += pass();
    const turns = Array.from({ length: 5 }, () => {
      const first = runRust();
      const port = runBlood();
      return [(first + runRust()) / 2, port];
    });
    const outputs = scans.reduce((sum, scan) => sum + scan.outputs.length / 148, 0);
    const [rust, blood] = [0, 1].map((side) => ((median(turns.map((turn) => turn[side])) * 1000) / outputs).toFixed(2));
    return [[name, rust, blood, median(turns.map(([a, b]) => b / a))]];
  });
}

mkdirSync(join(build, "blocks"), { recursive: true });
const list = join(root, "blocks.json");
const ranges = JSON.parse(readFileSync(list, "utf8"));
const compared = [];
const table = ["| Blocks | Target | Scan | Rust | Blood | Blood / Rust |", "|---|---|---|--:|--:|--:|"];
for (const range of ranges) {
  const name = `${range.from} to ${range.to}`;
  const file = join(build, "blocks", `${range.from}-${range.to}`);
  if (!existsSync(file)) {
    const { outputs, end } = await fetchOutputs(range.from, range.to);
    if ((range.end ??= end) !== end) throw new Error(`block ${range.to} is not the one in blocks.json`);
    writeFileSync(file, outputs);
  }
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  // A range without a hash is new. `end` is the hash of its last block, to look up elsewhere.
  if ((range.sha256 ??= sha256) !== sha256) throw new Error(`blocks ${name} are not the ones in blocks.json`);
  const library = join(build, process.platform === "darwin" ? "libzscan.dylib" : "libzscan.so");
  const native = spawnSync(join(build, "rust/release/parity"), ["blocks", library, file, `${file}.pack`], {
    env: { ...process.env, RAYON_NUM_THREADS: "1" },
    encoding: "utf8",
  });
  if (native.status !== 0) throw new Error(`blocks ${name}\n${native.stdout}${native.stderr}`);
  compared.push(`- ${name}${range.end ? ` (hash ${range.end})` : ""}: ${native.stdout.split("\n")[0]}`);
  const rows = [...native.stdout.matchAll(/^(separate|gathered) +([\d.]+) +([\d.]+) +([\d.]+)$/gm)].map((row) => ["native", ...row.slice(1)]);
  if (!args.includes("--native-only")) rows.push(...webAssembly(readFileSync(`${file}.pack`)).map((row) => ["WebAssembly", ...row]));
  for (const [target, scan, rust, blood, ratio] of rows) table.push(`| ${name} | ${target} | ${scan} | ${rust} | ${blood} | ${Number(ratio).toFixed(2)} |`);
}
writeFileSync(list, `[\n${ranges.map((range) => `  ${JSON.stringify(range)}`).join(",\n")}\n]\n`);
const lines = [...compared, "", ...table, "", "Microseconds for each output with four keys on one core."].join("\n");
console.log(lines);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Real blocks on ${process.platform} ${process.arch}\n\n${lines}\n`);
