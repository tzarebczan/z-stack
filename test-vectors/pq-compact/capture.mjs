// Writes vectors.json from a light server that reports pqCompactSupport. Read-only.
//   node test-vectors/pq-compact/capture.mjs http://127.0.0.1:9067
// Expected results come from the small reader below, not from z-engine.
import { connect } from "node:http2";
import { writeFileSync } from "node:fs";

const session = connect(process.argv[2] ?? "http://127.0.0.1:9067");
const varint = (n) => { const out = []; do { out.push((n % 128) + (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return out; };
const id = (height) => { const b = [8, ...varint(height)]; return [b.length, ...b]; };

/** Raw CompactBlock messages of start..=end with the given pools. */
async function range(start, end, pools) {
  const body = [0x0a, ...id(start), 0x12, ...id(end), 0x1a, pools.length, ...pools];
  const req = session.request({ ":method": "POST", ":path": "/cash.z.wallet.sdk.rpc.CompactTxStreamer/GetBlockRange", "content-type": "application/grpc", te: "trailers" });
  let status;
  req.on("trailers", (t) => { status = t["grpc-status"]; });
  req.end(Buffer.from([0, 0, 0, 0, body.length, ...body]));
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (Number(status) !== 0) throw new Error(`grpc-status ${status}`);
  const bytes = Buffer.concat(chunks), blocks = [];
  for (let at = 0; at < bytes.length;) { const n = bytes.readUInt32BE(at + 1); blocks.push(bytes.subarray(at + 5, at + 5 + n)); at += 5 + n; }
  if (blocks.length !== end - start + 1) throw new Error("incomplete range");
  return blocks;
}

function fields(buf) {
  const out = []; let at = 0;
  const read = () => { let n = 0, scale = 1, b; do { b = buf[at++]; n += (b & 127) * scale; scale *= 128; } while (b & 128); return n; };
  while (at < buf.length) {
    const key = read(), wire = key & 7;
    if (wire === 0) out.push([key >> 3, read()]);
    else if (wire === 2) { const n = read(); out.push([key >> 3, buf.subarray(at, at += n)]); }
    else throw new Error(`wire type ${wire}`);
  }
  return out;
}
const one = (f, tag, or) => f.find(([t]) => t === tag)?.[1] ?? or;
const all = (f, tag) => f.filter(([t]) => t === tag).map(([, v]) => fields(v));
const display = (b) => Buffer.from(b).reverse().toString("hex");

/** Coverage and coins after reading `blocks` from an empty state. */
function expected(blocks, watch) {
  const coins = []; let coverage = null;
  for (const block of blocks.map(fields)) {
    const height = one(block, 2);
    for (const tx of all(block, 7)) {
      const txid = display(one(tx, 2));
      for (const input of all(tx, 10)) {
        const coin = coins.find((c) => c.txid === display(one(input, 1)) && c.outpointN === one(input, 2, 0));
        if (coin) Object.assign(coin, { spentBy: txid, spentHeight: height });
      }
      for (const out of all(tx, 11)) {
        const commitment = one(out, 4).toString("hex");
        if (one(out, 2, 0) === 0 && one(out, 3, 0) === 1 && commitment === watch)
          coins.push({ txid, outpointN: one(out, 5, 0), valueZat: one(out, 1, 0), height, commitment, coinbase: one(tx, 1, 0) === 0 });
      }
    }
    coverage = { height, hash: one(block, 3).toString("hex") };
  }
  return { coverage, coins };
}

const hex = (blocks) => blocks.map((b) => b.toString("hex"));
/** The same block with another hash and no transactions: a replacement at that height. */
function orphanReplacement(block) {
  const f = fields(block), hash = Buffer.from(one(f, 3)); hash[0] ^= 0xff;
  return Buffer.from([0x10, ...varint(one(f, 2)), 0x1a, 32, ...hash, 0x22, 32, ...one(f, 4)]);
}

const A = 3_688_750, B = 3_685_000;
const watchB = Buffer.from("O8T05McKob1ED6FluYttVanQUlAFLsZnWgad4ZkBGQo=", "base64").toString("hex");
const watchA = Buffer.from("V8DvcMZ5QWdo1vEd8uNCAj4EmotkxaFigvIQ5jhio4A=", "base64").toString("hex");
const a = await range(A, A + 3, [5]), aAll = await range(A, A + 3, [1, 2, 3, 4, 5]), aNone = await range(A, A + 3, [1, 2, 3, 4]);
const b = await range(B, B + 28, [5]);
session.close();
const replaced = [...a.slice(0, 3), orphanReplacement(a[3])];
const empty = { coverage: null, coins: [] };

const cases = [
  { name: "receive, spend and change", source: "mainnet", activation: A, scanned: A + 3, watch: [watchA], steps: [
    { apply: hex(a.slice(0, 3)), pqData: true, expect: expected(a.slice(0, 3), watchA), complete: false },
    { apply: hex(a.slice(3)), pqData: true, expect: expected(a, watchA), complete: true },
  ] },
  { name: "all five pools give the same result as the PQ pool alone", source: "mainnet", activation: A, scanned: A + 3, watch: [watchA], steps: [
    { apply: hex(aAll), pqData: true, expect: expected(a, watchA), complete: true },
  ] },
  { name: "several coins from the activation block", source: "mainnet", activation: B, scanned: B + 28, watch: [watchB], steps: [
    { apply: hex(b), pqData: true, expect: expected(b, watchB), complete: true },
  ] },
  { name: "reorg removes the spend and its change", source: "derived: mainnet blocks, last block replaced by an empty one", activation: A, scanned: A + 3, watch: [watchA], steps: [
    { apply: hex(a), pqData: true, expect: expected(a, watchA), complete: true },
    { rewind: { height: A + 2, hash: one(fields(a[2]), 3).toString("hex") }, expect: expected(a.slice(0, 3), watchA), complete: false },
    { apply: hex(replaced.slice(3)), pqData: true, expect: expected(replaced, watchA), complete: true },
  ] },
  { name: "a rewind below known hashes starts the PQ scan again", source: "derived: mainnet blocks", activation: A, scanned: A + 3, watch: [watchA], steps: [
    { apply: hex(a), pqData: true, expect: expected(a, watchA), complete: true },
    { rewind: { height: A + 2, hash: null }, expect: empty, complete: false },
  ] },
  { name: "blocks from another chain are refused", source: "derived: mainnet blocks, third block replaced", activation: A, scanned: A + 3, watch: [watchA], steps: [
    { apply: hex(a.slice(0, 2)), pqData: true, expect: expected(a.slice(0, 2), watchA), complete: false },
    { apply: hex([orphanReplacement(a[2]), a[3]]), pqData: true, error: true, expect: expected(a.slice(0, 2), watchA), complete: false },
  ] },
  { name: "a server that leaves out the PQ pool", source: "mainnet, requested without pool 5", activation: A, scanned: A + 3, watch: [watchA], steps: [
    { apply: hex(aNone), pqData: false, expect: empty, complete: false },
    { apply: hex(a), pqData: true, expect: expected(a, watchA), complete: true },
  ] },
];
writeFileSync(new URL("vectors.json", import.meta.url), JSON.stringify({ version: 1, cases }, null, 1) + "\n");
for (const c of cases) console.log(c.name, JSON.stringify(c.steps.map((s) => [s.expect.coverage?.height, s.expect.coins.length, s.expect.coins.filter((x) => !x.spentBy).reduce((n, x) => n + x.valueZat, 0)])));
