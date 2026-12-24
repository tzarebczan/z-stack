import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { attachWasmBindings, createWasmClient, forgetWasmWallet } from "../src/wasm-client.ts";
import { grpcWebTransport } from "../src/lwd.ts";
import { readSavedSnapshot } from "../src/snapshot-storage.ts";
import { BroadcastRejection } from "../src/index.ts";
import { memoryIndexedDb } from "./idb-fixture.ts";

test("PQ blocks need the server's own statement that it serves them", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const frame = (flag: number, body: number[]) => [flag, 0, 0, 0, body.length, ...body];
  const reply = (...body: number[]) => new Response(new Uint8Array([...frame(0, body), ...frame(0x80, [...new TextEncoder().encode("grpc-status: 0\r\n")])]),
    { headers: { "content-type": "application/grpc-web+proto" } });
  let info: number[] = [];
  const calls: string[] = [];
  let range = new Uint8Array();
  globalThis.fetch = (async (url: unknown, init: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    calls.push(method);
    if (method === "GetLightdInfo") return reply(...info);
    range = new Uint8Array(await new Response(init.body).arrayBuffer());
    return reply(0x10, 7);
  }) as typeof fetch;
  const transport = grpcWebTransport("https://fixture.invalid", { network: "mainnet" });
  // Field 19 is address lookup only; field 20 is compact data.
  for (info of [[], [0x98, 1, 1], [0xa0, 1, 0]]) await assert.rejects(transport.pqBlocks!(7, 7), /pq_unavailable/);
  assert.ok(!calls.includes("GetBlockRange"));
  info = [0x98, 1, 1, 0xa0, 1, 1];
  assert.deepEqual([...await transport.pqBlocks!(7, 7)], [0, 0, 0, 2, 0x10, 7]);
  assert.deepEqual([...range.subarray(5)], [0x0a, 2, 8, 7, 0x12, 2, 8, 7, 0x1a, 1, 5]);
});

function storage(t: TestContext) {
  const db = memoryIndexedDb();
  for (const [name, value] of Object.entries({ indexedDB: db.indexedDB, IDBKeyRange: db.IDBKeyRange })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
  return db;
}
const TXID = "ab".repeat(32);
function wallet(t: TestContext) {
  const db = storage(t);
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
  const handle = (name: string, pending = false): Record<string, unknown> => ({
    free() {}, scannedHeight: () => 10, toSnapshot: () => encode({ name, pending }),
    snapshotJson: () => JSON.stringify({ network: "regtest", birthdayHeight: 1, scannedHeight: 10, unifiedAddress: name, ufvk: "uview-fixture",
      balance: { totalAvailable: pending ? 0 : 10, orchardAvailable: pending ? 0 : 10 }, transactions: [] }),
    history: () => "[]", nextUnifiedAddress() {}, hardwareReleaseLocks: () => 0,
    abandon() { pending = false; return true; },
    pqShieldedSign() { pending = true; return JSON.stringify({ txHex: "c0de", txid: TXID }); },
    pqTransparentFundedSign() { pending = true; return JSON.stringify({ txHex: "c0de", txid: TXID }); },
  });
  attachWasmBindings({ generateMnemonic: () => "fixture", WasmWallet: {
    create: (_n: string, name: string) => handle(name), fromUfvk: (_n: string, name: string) => handle(name),
    fromSnapshot: (bytes: Uint8Array) => { const s = JSON.parse(new TextDecoder().decode(bytes)); return handle(s.name, s.pending); },
  } } as never);
  return db;
}
const savedPending = async () => JSON.parse(new TextDecoder().decode((await readSavedSnapshot())!)).pending as boolean;

for (const send of ["pqShieldedSend", "pqTransparentFundedSend"] as const) for (const outcome of ["accepted", "unknown", "refused"] as const) {
  test(`${send} is saved before broadcast (${outcome})`, async (t) => {
    const db = wallet(t);
    let savedAtBroadcast: boolean | undefined;
    let context: unknown;
    const balances: unknown[] = [];
    const c = createWasmClient({ unlockPolicy: "session", network: "regtest", autoShield: false, transport: {
      kind: "mock", label: "pq", tip: async () => 10, blocks: async () => new Uint8Array(),
      submit: async (_hex, _signal, ctx) => {
        savedAtBroadcast = await savedPending();
        context = ctx;
        if (outcome === "unknown") throw new Error("connection lost");
        if (outcome === "refused") throw new BroadcastRejection(-26, "bad-txns");
        return TXID;
      },
    } });
    await c.restore("fixture", "regtest", 1);
    c.on("balance", value => balances.push(value));
    const sent = c[send]("fixture", "tu1recipient", "5", 11);
    if (outcome === "accepted") assert.equal((await sent).txid, TXID);
    else await assert.rejects(sent, (error: { code?: string; txid?: string }) =>
      error.code === (outcome === "refused" ? "broadcast_rejected" : "broadcast_failed") && error.txid === TXID);
    assert.equal(savedAtBroadcast, true, "a reload during broadcast still knows the payment");
    assert.deepEqual(context, { txid: TXID }, "Private Cloud needs the engine's transaction ID");
    assert.equal(await savedPending(), outcome !== "refused", "only a refusal frees the notes");
    if (outcome === "accepted") assert.equal(balances.length, 1);
    assert.equal([...db.records.keys()].some(key => String(key).startsWith("pq-reserve:")), false);
    await forgetWasmWallet();
  });
}
