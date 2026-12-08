import assert from "node:assert/strict";
import { test } from "node:test";
import { HardwareError, keystoneSigner, ledgerSigner, parsePath, trezorSigner, type SignPsbtRequest, type TrezorConnectLike } from "../src/index";

const request: SignPsbtRequest = {
  network: "testnet",
  psbt: Uint8Array.of(0x70, 0x73, 0x62, 0x74, 0xff),
  account: { fingerprint: "73c5da0a", path: "m/84h/1h/0h", xpub: "tpubACCOUNT" },
  tx: {
    version: 2,
    locktime: 7,
    inputs: [{ txid: "11".repeat(32), vout: 1, amount: "100000", sequence: 0xffff_fffd, path: "m/84'/1'/0'/0/3", scriptType: "p2wpkh" }],
    outputs: [
      { amount: "60000", address: "tb1qdest" },
      { amount: "39000", changePath: "m/84'/1'/0'/1/0" },
      { amount: "0", opReturn: "beef" },
    ],
  },
};

type TrezorKey = { xpub: string; fingerprint: number; publicKey: string; depth: number };
/** A fake `getPublicKey` answering both the single and the bundled form. */
const trezorKeys = (one: (params: { path: number[] }) => TrezorKey, seen?: unknown[]) =>
  (async (params: { path: number[] } | { bundle: { path: number[] }[] }) => {
    seen?.push(params);
    return { success: true, payload: "bundle" in params ? params.bundle.map(one) : one(params) };
  }) as TrezorConnectLike["getPublicKey"];

test("parses BIP32 paths", () => {
  assert.deepEqual(parsePath("m/84'/1h/0H/0/3"), [0x8000_0054, 0x8000_0001, 0x8000_0000, 0, 3]);
  assert.deepEqual(parsePath("m"), []);
  for (const bad of ["m/x", "m/-1", "m/2147483648", "m/1.5"]) assert.throws(() => parsePath(bad), HardwareError);
});

test("Ledger signs under the standard policy of the account and returns the signatures", async () => {
  const calls: unknown[] = [];
  const ledger = ledgerSigner(
    {
      getMasterFingerprint: async () => "73c5da0a",
      getExtendedPubkey: async (path) => `xpub:${path}`,
      signPsbt: async (psbt, policy, hmac) => {
        calls.push([psbt, policy, hmac]);
        return [[0, { pubkey: Uint8Array.of(2, 0xab), signature: Uint8Array.of(0x30, 0x01) }]];
      },
    },
    (template, key) => ({ template, key }),
  );
  assert.deepEqual(await ledger.signPsbt(request), { signatures: [{ inputIndex: 0, publicKey: "02ab", signature: "3001" }] });
  assert.deepEqual(calls, [["cHNidP8=", { template: "wpkh(@0/**)", key: "[73c5da0a/84'/1'/0']tpubACCOUNT" }, null]]);
});

test("Ledger maps a rejection on the device", async () => {
  const ledger = ledgerSigner(
    {
      getMasterFingerprint: async () => "",
      getExtendedPubkey: async () => "",
      signPsbt: async () => Promise.reject(Object.assign(new Error("denied"), { statusCode: 0x6985 })),
    },
    () => null,
  );
  await assert.rejects(ledger.signPsbt(request), (e: unknown) => e instanceof HardwareError && e.code === "hardware_cancelled");
});

test("Trezor is fed the decoded transaction and its signatures gain the sighash byte", async () => {
  const sent: unknown[] = [];
  const trezor = trezorSigner({
    getPublicKey: trezorKeys(({ path }) => ({ xpub: `xpub:${path}`, fingerprint: 0x73c5da0a, publicKey: "02cd", depth: 5 })),
    signTransaction: async (params) => {
      sent.push(params);
      return { success: true, payload: { signatures: ["3044"], serializedTx: "00" } };
    },
  });
  assert.equal(await trezor.fingerprint(), "73c5da0a");
  assert.equal(await trezor.xpub("m/84h/1h/0h", "testnet"), `xpub:${parsePath("m/84'/1'/0'")}`);
  assert.deepEqual(await trezor.signPsbt(request), { signatures: [{ inputIndex: 0, publicKey: "02cd", signature: "304401" }] });
  assert.deepEqual(sent, [
    {
      coin: "test",
      inputs: [{ address_n: parsePath("m/84'/1'/0'/0/3"), prev_hash: "11".repeat(32), prev_index: 1, amount: "100000", sequence: 0xffff_fffd, script_type: "SPENDWITNESS" }],
      outputs: [
        { address: "tb1qdest", amount: "60000", script_type: "PAYTOADDRESS" },
        { address_n: parsePath("m/84'/1'/0'/1/0"), amount: "39000", script_type: "PAYTOWITNESS" },
        { op_return_data: "beef", amount: "0", script_type: "PAYTOOPRETURN" },
      ],
      locktime: 7,
      version: 2,
      push: false,
      serialize: true,
    },
  ]);
});

test("Trezor is told a PQSB lock's scriptPubKey and is not asked for a key the wallet knows", async () => {
  const sent: { inputs: unknown[]; serialize: boolean }[] = [];
  const trezor = trezorSigner({
    getPublicKey: async () => {
      throw new Error("the key was already known");
    },
    signTransaction: async (params) => {
      sent.push(params);
      return { success: true, payload: { signatures: ["3044"] } };
    },
  });
  const lock = { ...request.tx!.inputs[0]!, path: "m/48'/1'/0'/2'/88/0", scriptType: "p2wsh" as const, scriptPubkey: `0020${"ab".repeat(32)}`, publicKey: "03ee" };
  assert.deepEqual(await trezor.signPsbt({ ...request, tx: { ...request.tx!, inputs: [lock] } }), {
    signatures: [{ inputIndex: 0, publicKey: "03ee", signature: "304401" }],
  });
  assert.deepEqual(sent[0]!.inputs, [
    { address_n: parsePath("m/48'/1'/0'/2'/88/0"), prev_hash: "11".repeat(32), prev_index: 1, amount: "100000", sequence: 0xffff_fffd, script_type: "SPENDWITNESS", script_pubkey: `0020${"ab".repeat(32)}` },
  ]);
  assert.equal(sent[0]!.serialize, false);
});

test("a Trezor failure with no payload, as when its window is closed, is a cancellation", async () => {
  const closed = { success: false } as unknown as { success: false; payload: { error: string } };
  const trezor = trezorSigner({ getPublicKey: async () => closed, signTransaction: async () => closed, signMessage: async () => closed });
  await assert.rejects(trezor.fingerprint(), (e: unknown) => e instanceof HardwareError && e.code === "hardware_cancelled");
});

test("Trezor is handed the previous transactions, so its host needs no backend for the network", async () => {
  const sent: { refTxs?: unknown }[] = [];
  const trezor = trezorSigner({
    getPublicKey: trezorKeys(() => ({ xpub: "", fingerprint: 0, publicKey: "02cd", depth: 5 })),
    signTransaction: async (params) => {
      sent.push(params);
      return { success: true, payload: { signatures: ["3044"] } };
    },
  });
  const prev = {
    txid: "11".repeat(32),
    version: 2,
    locktime: 0,
    inputs: [{ txid: "22".repeat(32), vout: 3, scriptSig: "", sequence: 0xffff_fffe }],
    outputs: [{ amount: "5", scriptPubkey: "6a" }, { amount: "100000", scriptPubkey: "0014ab" }],
  };
  await trezor.signPsbt({ ...request, tx: { ...request.tx!, prevTxs: [prev] } });
  assert.deepEqual(sent[0]!.refTxs, [
    {
      hash: "11".repeat(32),
      version: 2,
      lock_time: 0,
      inputs: [{ prev_hash: "22".repeat(32), prev_index: 3, script_sig: "", sequence: 0xffff_fffe }],
      bin_outputs: [{ amount: "5", script_pubkey: "6a" }, { amount: "100000", script_pubkey: "0014ab" }],
    },
  ]);
});

test("Trezor makes one request to read an account and one to sign from it", async () => {
  const asked: unknown[] = [];
  const publicKey = `02${"cd".repeat(32)}`;
  const serializedTx = [
    "02000000",
    "0001",
    `01${"00".repeat(32)}00000000` + "00" + "ffffffff",
    "01" + "0100000000000000" + "016a",
    "02" + "023044" + `21${publicKey}`,
    "00000000",
  ].join("");
  const trezor = trezorSigner({
    getPublicKey: trezorKeys(({ path }) => ({ xpub: `xpub:${path}`, fingerprint: 0x73c5da0a, publicKey: "", depth: path.length }), asked),
    signTransaction: async () => ({ success: true, payload: { signatures: ["3044"], serializedTx } }),
  });
  assert.deepEqual(await trezor.account?.("m/84'/1'/0'", "testnet"), {
    fingerprint: "73c5da0a",
    xpub: `xpub:${parsePath("m/84'/1'/0'")}`,
  });
  assert.deepEqual(asked, [{ bundle: [{ path: parsePath("m/0'") }, { path: parsePath("m/84'/1'/0'"), coin: "test" }] }]);
  // The key comes out of the signed transaction, so signing asks the device for nothing else.
  assert.deepEqual(await trezor.signPsbt(request), { signatures: [{ inputIndex: 0, publicKey, signature: "304401" }] });
  assert.equal(asked.length, 1);
});

test("Trezor reports a cancelled review", async () => {
  const trezor = trezorSigner({
    getPublicKey: (async () => ({ success: false, payload: { error: "no" } })) as TrezorConnectLike["getPublicKey"],
    signTransaction: async () => ({ success: false, payload: { error: "Cancelled", code: "Failure_ActionCancelled" } }),
  });
  await assert.rejects(trezor.signPsbt(request), (e: unknown) => e instanceof HardwareError && e.code === "hardware_cancelled");
});

test("Keystone hands the PSBT to the app's QR flow", async () => {
  const keystone = keystoneSigner({ account: request.account!, sign: async (psbt) => Uint8Array.of(...psbt, 1) });
  assert.equal(await keystone.xpub("m/84h/1h/0h", "testnet"), "tpubACCOUNT");
  await assert.rejects(keystone.xpub("m/86h/1h/0h", "testnet"), /scan the Keystone account/);
  assert.deepEqual(await keystone.signPsbt(request), { psbt: Uint8Array.of(0x70, 0x73, 0x62, 0x74, 0xff, 1) });
});

test("Ledger and Trezor return the same r || s for a message whatever recovery byte the device prepends", async () => {
  const rs = Uint8Array.from({ length: 64 }, (_, i) => i);
  const base64 = (header: number) => btoa(String.fromCharCode(header, ...rs));
  const seen: unknown[] = [];
  const ledger = ledgerSigner(
    {
      getMasterFingerprint: async () => "73c5da0a",
      getExtendedPubkey: async () => "xpub",
      signPsbt: async () => [],
      signMessage: async (message, path) => {
        seen.push([new TextDecoder().decode(message), path]);
        return base64(0x20);
      },
    },
    (template, key) => ({ template, key }),
  );
  const trezor = trezorSigner({
    getPublicKey: trezorKeys(() => ({ xpub: "", fingerprint: 0, publicKey: "", depth: 0 })),
    signTransaction: async () => ({ success: true, payload: { signatures: [] } }),
    signMessage: async (params) => {
      seen.push(params);
      return { success: true, payload: { address: "tb1q", signature: base64(0x28) } };
    },
  });
  const expected = Array.from(rs, (b) => b.toString(16).padStart(2, "0")).join("");
  assert.equal(await ledger.signMessage("m/84'/1'/0'/0/0", "hello", "testnet"), expected);
  assert.equal(await trezor.signMessage("m/84h/1h/0h/0/0", "hello", "testnet"), expected);
  assert.deepEqual(seen, [
    ["hello", "m/84'/1'/0'/0/0"],
    { path: [0x8000_0054, 0x8000_0001, 0x8000_0000, 0, 0], message: "hello", coin: "test" },
  ]);
  const short = trezorSigner({
    getPublicKey: trezorKeys(() => ({ xpub: "", fingerprint: 0, publicKey: "", depth: 0 })),
    signTransaction: async () => ({ success: true, payload: { signatures: [] } }),
    signMessage: async () => ({ success: true, payload: { address: "", signature: btoa("short") } }),
  });
  await assert.rejects(short.signMessage("m/0", "hello", "testnet"), HardwareError);
});
