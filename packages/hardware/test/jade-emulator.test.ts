// Runs against a Jade QEMU that already holds a wallet: JADE_TCP=localhost:30121.
// With JADE_PSBT (hex) set, also signs it and prints the result.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { test } from "node:test";
import { jadeSigner, toHex, fromHex, type JadeTransport } from "../src/index";

const target = process.env.JADE_TCP;

function tcpJade(host: string, port: number): Promise<JadeTransport> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, host);
    const chunks: Uint8Array[] = [];
    let wake: (() => void) | null = null;
    let ended = false;
    socket.on("data", (chunk) => {
      chunks.push(new Uint8Array(chunk));
      wake?.();
    });
    socket.on("close", () => {
      ended = true;
      wake?.();
    });
    socket.once("error", reject);
    socket.once("connect", () =>
      resolve({
        write: (bytes) => new Promise((done, fail) => socket.write(bytes, (e) => (e ? fail(e) : done()))),
        read: async () => {
          while (chunks.length === 0 && !ended) await new Promise<void>((r) => (wake = r));
          return chunks.shift() ?? new Uint8Array();
        },
        close: async () => void socket.destroy(),
      }),
    );
  });
}

test("Jade emulator: fingerprint, xpub, message and PSBT signing", { skip: !target }, async () => {
  const [host, port] = target!.split(":");
  const jade = jadeSigner(await tcpJade(host!, Number(port)), { network: "testnet" });
  try {
    assert.match(await jade.fingerprint(), /^[0-9a-f]{8}$/);
    assert.match(await jade.xpub("m/84'/1'/0'", "testnet"), /^tpub/);
    const path = "m/84'/1'/0'/0/0";
    const first = await jade.signMessage(path, "one seed, one signature", "testnet");
    assert.match(first, /^[0-9a-f]{128}$/);
    assert.equal(await jade.signMessage(path, "one seed, one signature", "testnet"), first);
    console.log(`MESSAGE_SIGNATURE=${first}`);
    if (process.env.JADE_PSBT) {
      const signed = await jade.signPsbt({ network: "testnet", psbt: fromHex(process.env.JADE_PSBT) });
      assert.ok("psbt" in signed);
      console.log(`SIGNED_PSBT=${toHex(signed.psbt)}`);
    }
  } finally {
    await jade.close();
  }
});
