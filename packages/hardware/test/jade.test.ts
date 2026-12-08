import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeCborPrefix, encodeCbor, HardwareError, jadeSigner, type CborValue, type JadeTransport } from "../src/index";

type Request = { id: string; method: string; params?: CborValue };

/** A scripted device: answers each request with what `handle` returns, split into small chunks. */
function fakeJade(handle: (request: Request) => CborValue[]): JadeTransport & { seen: Request[] } {
  const seen: Request[] = [];
  const queue: Uint8Array[] = [];
  let wake: (() => void) | null = null;
  return {
    seen,
    write: async (bytes) => {
      const request = decodeCborPrefix(bytes)!.value as unknown as Request;
      seen.push(request);
      for (const reply of handle(request)) {
        const encoded = encodeCbor(reply);
        for (let at = 0; at < encoded.length; at += 11) queue.push(encoded.slice(at, at + 11));
      }
      wake?.();
    },
    read: async () => {
      while (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      return queue.shift()!;
    },
  };
}

// BIP32 test vector 1, chain m/0H. The master fingerprint is 3442193e.
const CHILD_XPUB =
  "xpub68Gmy5EdvgibQVfPdqkBBCHxA5htiqg55crXYuXoQRKfDBFA1WEjWgP6LHhwBZeNK1VTsfTFUHCdrfp1bgwQ9xv5ski8PX9rL2dZXvgGDnw";

test("unlocks through the PIN server once, then signs a PSBT returned in parts", async () => {
  const http: CborValue[] = [];
  const device = fakeJade(({ id, method, params }) => {
    if (method === "auth_user") {
      return [{ id, result: { http_request: { params: { urls: ["https://pin.example/start"], method: "POST", accept: "json", data: { a: 1 } }, "on-reply": "handshake_init" } } }];
    }
    if (method === "handshake_init") return [{ log: Uint8Array.of(1) }, { id, result: true }];
    if (method === "get_xpub") return [{ id, result: CHILD_XPUB }];
    if (method === "sign_psbt") return [{ id, result: Uint8Array.of(1, 2), seqnum: 1, seqlen: 3 }];
    if (method === "get_extended_data") {
      const { seqnum } = params as { seqnum: number };
      return [{ id, result: Uint8Array.of(seqnum * 10), seqnum, seqlen: 3 }];
    }
    throw new Error(method);
  });
  const jade = jadeSigner(device, {
    network: "regtest",
    http: async (request) => {
      http.push(request as unknown as CborValue);
      return { data: "pin-reply" };
    },
  });

  assert.equal(await jade.fingerprint(), "3442193e");
  const signed = await jade.signPsbt({ network: "regtest", psbt: Uint8Array.of(0x70, 0x73) });
  assert.deepEqual(signed, { psbt: Uint8Array.of(1, 2, 20, 30) });

  assert.deepEqual(
    device.seen.map((r) => r.method),
    ["auth_user", "handshake_init", "get_xpub", "sign_psbt", "get_extended_data", "get_extended_data"],
  );
  assert.equal(http.length, 1);
  assert.deepEqual(device.seen[1]!.params, { data: "pin-reply" });
  assert.deepEqual(device.seen[2]!.params, { network: "localtest", path: [0x8000_0000] });
  const sign = device.seen[3]!;
  assert.deepEqual(device.seen[4]!.params, { origid: sign.id, orig: "sign_psbt", seqnum: 2, seqlen: 3 });
});

test("maps a refusal on the device to hardware_cancelled", async () => {
  const device = fakeJade(({ id, method }) =>
    method === "auth_user" ? [{ id, result: true }] : [{ id, error: { code: -32000, message: "User declined to sign psbt" } }],
  );
  const jade = jadeSigner(device, { network: "mainnet" });
  await assert.rejects(
    jade.signPsbt({ network: "mainnet", psbt: new Uint8Array() }),
    (e: unknown) => e instanceof HardwareError && e.code === "hardware_cancelled",
  );
});

test("rejects a reply to a different request", async () => {
  const device = fakeJade(() => [{ id: "nope", result: true }]);
  const jade = jadeSigner(device, { network: "mainnet" });
  await assert.rejects(jade.xpub("m/84'/0'/0'", "mainnet"), /different request/);
});

test("an xpub with a wrong checksum is refused", async () => {
  const { decodeXpub } = await import("../src/index");
  const good = await decodeXpub(CHILD_XPUB);
  assert.equal(Buffer.from(good.publicKey).toString("hex"), "035a784662a4a20a65bf6aab9ae98a6c068a81c52e4b032c0fb5400c706cfccc56");
  await assert.rejects(decodeXpub(`${CHILD_XPUB.slice(0, -1)}x`), /malformed xpub/);
});

test("unlocks again when the unit locked itself between calls", async () => {
  let locked = false;
  const device = fakeJade(({ id, method }) => {
    if (method === "auth_user") {
      locked = false;
      return [{ id, result: true }];
    }
    return locked ? [{ id, error: { code: -32002, message: "locked" } }] : [{ id, result: CHILD_XPUB }];
  });
  const jade = jadeSigner(device, { network: "mainnet" });
  await jade.xpub("m/84'/0'/0'", "mainnet");
  locked = true;
  assert.equal(await jade.xpub("m/84'/0'/0'", "mainnet"), CHILD_XPUB);
  assert.deepEqual(
    device.seen.map((r) => r.method),
    ["auth_user", "get_xpub", "get_xpub", "auth_user", "get_xpub"],
  );
});
