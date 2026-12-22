import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { attachWasmBindings, createWasmClient, forgetWasmWallet } from "../src/wasm-client.ts";
import { grpcWebTransport } from "../src/lwd.ts";
import { readSavedSnapshot } from "../src/snapshot-storage.ts";
import { BroadcastRejection } from "../src/index.ts";
import { memoryIndexedDb } from "./idb-fixture.ts";

test("address history sends the address in field 1 and the range in field 2", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  for (const address of ["t1short", "tu1" + "q".repeat(200)]) {
    let sent = new Uint8Array();
    globalThis.fetch = (async (url: unknown, init: RequestInit) => {
      if (String(url).endsWith("/GetLatestBlock")) {
        const frame = (flag: number, body: number[]) => [flag, 0, 0, 0, body.length, ...body];
        return new Response(new Uint8Array([...frame(0, [0x08, 0xd8, 0x04]), ...frame(0x80, [...new TextEncoder().encode("grpc-status: 0\r\n")])]),
          { headers: { "content-type": "application/grpc-web+proto" } });
      }
      sent = new Uint8Array(await new Response(init.body).arrayBuffer());
      throw new Error("captured");
    }) as typeof fetch;
    await assert.rejects(grpcWebTransport("https://fixture.invalid", { network: "mainnet" }).tAddressTransactions!(address));
    const body = sent.subarray(5); // gRPC frame header
    const long = address.length > 127;
    assert.equal(body[0], 0x0a);
    assert.equal(long ? (body[1]! & 0x7f) | (body[2]! << 7) : body[1], address.length);
    const at = long ? 3 : 2;
    assert.equal(new TextDecoder().decode(body.subarray(at, at + address.length)), address);
    assert.equal(body[at + address.length], 0x12);
    // Blocks 1..600 (the tip): servers refuse an open-ended range.
    assert.deepEqual([...body.subarray(at + address.length + 1)], [9, 0x0a, 2, 0x08, 1, 0x12, 3, 0x08, 0xd8, 0x04]);
  }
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
