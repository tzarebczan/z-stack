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
      if (byte < 128) return value;
    }
  };
  while (at < message.length) {
    const tag = varint();
    const [number, type] = [tag >>> 3, tag & 7];
    if (type === 0) yield [number, varint()];
    else if (type === 2) {
      const length = varint();
      if (at + length > message.length) throw new Error("a message ends early");
      yield [number, message.subarray(at, (at += length))];
    } else throw new Error(`unknown field type ${type}`);
  }
}

const one = (message, number) => [...fields(message)].find(([other]) => other === number)?.[1];
const all = (message, number) => [...fields(message)].filter(([other]) => other === number).map(([, value]) => value);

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
    const fail = (error) => (session.destroy(), reject(error));
    session.on("error", fail);
    const stream = session.request({
      ":method": "POST",
      ":path": "/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetBlockRange",
      "content-type": "application/grpc",
      te: "trailers",
    });
    stream.setTimeout(60_000, () => fail(new Error(`${server} does not answer`)));
    const chunks = [];
    let status = [];
    const note = (headers) => headers["grpc-status"] !== undefined && (status = [headers["grpc-status"], headers["grpc-message"]]);
    stream.on("response", note);
    stream.on("trailers", note);
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("error", fail);
    stream.on("end", () => {
      session.close();
      if (String(status[0]) !== "0") return reject(new Error(`${server} refused: ${status.join(" ")}`));
      const data = Buffer.concat(chunks);
      const messages = [];
      for (let at = 0; at < data.length; ) {
        if (data[at] !== 0) return reject(new Error("a compressed message"));
        const end = at + 5 + data.readUInt32BE(at + 1);
        if (end > data.length) return reject(new Error("the answer ends early"));
        messages.push(data.subarray(at + 5, end));
        at = end;
      }
      resolve(messages);
    });
    stream.end(Buffer.concat([head, request]));
  });
}

/** Every transaction with shielded outputs in these pools, as rust/src/bin/parity/native.rs reads it. */
async function fetchOutputs(from, to) {
  const parts = [];
  let previous;
  let height = from;
  for (let start = from; start <= to; start += 1000) {
    for (const block of await blockRange(start, Math.min(start + 999, to))) {
      if (one(block, 2) !== height) throw new Error(`block ${one(block, 2)} instead of ${height}`);
      if (previous && !previous.equals(one(block, 4))) throw new Error(`block ${height} does not follow the one before`);
      previous = Buffer.from(one(block, 3));
      for (const transaction of all(block, 7)) {
        for (const [pool, number] of [[2, 6], [3, 9]]) {
          const outputs = all(transaction, number).map((action) => {
            const parts = [1, 2, 3, 4].map((field) => one(action, field));
            if (parts.map((part) => part?.length).join() !== "32,32,32,52") throw new Error(`block ${height}: an output with other lengths`);
            return Buffer.concat(parts);
          });
          if (outputs.length === 0) continue;
          const head = Buffer.alloc(12);
          [height, pool, outputs.length].forEach((value, i) => head.writeUInt32LE(value, 4 * i));
          parts.push(head, ...outputs);
        }
      }
      height++;
    }
  }
  if (height !== to + 1) throw new Error(`the blocks end at ${height - 1}`);
  return Buffer.concat(parts);
}

/** Scans every record of a pack in WebAssembly, and returns the rows of the table. */
function webAssembly(pack) {
  // The last two hold the payments, and are only compared.
  const records = { separate: [], gathered: [], "paid one": [], "paid all": [] };
  for (let at = 0; at < pack.length; ) {
    const name = pack.toString("latin1", at, at + 8);
    const length = pack.readUInt32LE(at + 8);
    records[name].push(read(`${name} ${records[name].length}`, pack.subarray(at + 12, (at += 12 + length))));
  }
  return Object.entries(records).flatMap(([name, scans]) => {
    const sides = ["rust", "blood"].map((side) => {
      const path = side === "blood" ? join(build, "blood.wasm") : join(build, "rust-wasm/wasm32-unknown-unknown/release/scan_parity.wasm");
      const module = load(path, side);
      const runs = scans.map((scan) => module.prepare(scan));
      return () => runs.reduce((sum, run) => sum + run(1), 0);
    });
    // The first pass is also for V8 to replace its baseline code.
    for (const pass of sides) pass();
    if (name.startsWith("paid")) return [];
    const turns = Array.from({ length: 5 }, () => sides.map((pass) => pass()));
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
  if (!existsSync(file)) writeFileSync(file, await fetchOutputs(range.from, range.to));
  const sha256 = createHash("sha256").update(readFileSync(file)).digest("hex");
  // A range without a hash is new.
  if ((range.sha256 ??= sha256) !== sha256) throw new Error(`blocks ${name} are not the ones in blocks.json`);
  const library = join(build, process.platform === "darwin" ? "libzscan.dylib" : "libzscan.so");
  const native = spawnSync(join(build, "rust/release/parity"), ["blocks", library, file, `${file}.pack`], {
    env: { ...process.env, RAYON_NUM_THREADS: "1" },
    encoding: "utf8",
  });
  if (native.status !== 0) throw new Error(`blocks ${name}\n${native.stdout}${native.stderr}`);
  compared.push(`- ${name}: ${native.stdout.split("\n")[0]}`);
  const rows = [...native.stdout.matchAll(/^(separate|gathered) +([\d.]+) +([\d.]+) +([\d.]+)$/gm)].map((row) => ["native", ...row.slice(1)]);
  if (!args.includes("--native-only")) rows.push(...webAssembly(readFileSync(`${file}.pack`)).map((row) => ["WebAssembly", ...row]));
  for (const [target, scan, rust, blood, ratio] of rows) table.push(`| ${name} | ${target} | ${scan} | ${rust} | ${blood} | ${Number(ratio).toFixed(2)} |`);
}
writeFileSync(list, `[\n${ranges.map((range) => `  ${JSON.stringify(range)}`).join(",\n")}\n]\n`);
const lines = [...compared, "", ...table, "", "Microseconds for each output with four keys on one core."].join("\n");
console.log(lines);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Real blocks on ${process.platform} ${process.arch}\n\n${lines}\n`);
