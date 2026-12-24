import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer/transaction.js";
import {
  BITCOIN_MAINNET,
  BITCOIN_REGTEST,
  BitcoinAccount,
  BitcoinError,
  BitcoinScanner,
  bitcoinAddressScript,
  bitcoinDustLimit,
  canBumpBitcoinFee,
  createEsploraSource,
  deriveBitcoinXpub,
  formatBtc,
  isValidBitcoinAddress,
  loadPreviousTransactions,
  parseBitcoinUri,
  parseBtc,
  prepareBitcoinFeeBump,
  prepareBitcoinPayment,
  signBitcoinPayment,
  withBitcoinSigner,
  type BitcoinErrorCode,
  type BitcoinPayment,
} from "../src/index";
import { TestChain } from "./chain";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const OTHER_PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const RECIPIENT = "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4";
const XPUB = deriveBitcoinXpub(PHRASE);

const fails = (code: BitcoinErrorCode) => (error: unknown) => error instanceof BitcoinError && error.code === code;

function wallet() {
  const chain = new TestChain();
  const account = new BitcoinAccount(XPUB);
  return { chain, account, scanner: new BitcoinScanner(account, chain.source) };
}

async function sign(payment: BitcoinPayment, { chain, account }: ReturnType<typeof wallet>, phrase = PHRASE) {
  const previous = await loadPreviousTransactions(chain.source, payment);
  return withBitcoinSigner(phrase, (signer) => signBitcoinPayment(payment, { account, signer, previous }));
}

/** Checks every signature the way a node does for P2WPKH inputs. */
function verifySignatures(rawHex: string, payment: BitcoinPayment): void {
  const tx = Transaction.fromRaw(hex.decode(rawHex), { allowUnknownOutputs: true });
  payment.inputs.forEach(({ owner, value }, index) => {
    const [signature, publicKey] = tx.getInput(index).finalScriptWitness!;
    const code = hex.decode(`76a914${owner.script.slice(4)}88ac`);
    const digest = tx.preimageWitnessV0(index, code, 1, value);
    assert.equal(signature!.at(-1), 1);
    assert.ok(secp256k1.verify(signature!.subarray(0, -1), digest, publicKey!, { prehash: false, format: "der" }));
  });
}

describe("accounts", () => {
  it("derives the addresses of BIP-84's test vectors", () => {
    const account = new BitcoinAccount(XPUB);
    assert.equal(account.address(0, 0).address, "bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu");
    assert.equal(account.address(0, 1).address, "bc1qnjg0jd8228aq7egyzacy8cys3knf9xvrerkf9g");
    assert.equal(account.address(1, 0).address, "bc1q8c6fshw2dlwun7ekn9qwf37cu2rn755upcp6el");
    assert.equal(account.own(account.address(1, 0).script)?.chain, 1);
  });

  it("keeps test networks apart", () => {
    const xpub = deriveBitcoinXpub(PHRASE, BITCOIN_REGTEST);
    assert.match(new BitcoinAccount(xpub, BITCOIN_REGTEST).address(0, 0).address, /^bcrt1q/);
    assert.throws(() => new BitcoinAccount(xpub, BITCOIN_MAINNET), fails("invalid_account"));
  });

  it("refuses keys that are not an account's public key", () => {
    assert.throws(() => new BitcoinAccount("xpub"), fails("invalid_account"));
    assert.throws(() => deriveBitcoinXpub("abandon abandon"), /recovery phrase/);
  });

  it("wipes private keys once the signer is done", async () => {
    const key = await withBitcoinSigner(PHRASE, (signer) => {
      const key = signer.privateKey({ chain: 0, index: 0 });
      assert.ok(key.some((byte) => byte !== 0));
      return key;
    });
    assert.ok(key.every((byte) => byte === 0));
  });
});

describe("addresses and amounts", () => {
  it("accepts every address type of its own network only", () => {
    for (const address of [
      RECIPIENT,
      RECIPIENT.toUpperCase(),
      "1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2",
      "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy",
      "bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3",
      "bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr",
    ]) {
      assert.ok(isValidBitcoinAddress(address), address);
    }
    for (const address of ["", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", "t1abc"]) {
      assert.ok(!isValidBitcoinAddress(address), address);
    }
  });

  it("knows the dust limit of each address type", () => {
    const limit = (address: string) => bitcoinDustLimit(bitcoinAddressScript(address));
    assert.equal(limit(RECIPIENT), 294n);
    assert.equal(limit("1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2"), 546n);
    assert.equal(limit("3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy"), 540n);
    assert.equal(limit("bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr"), 330n);
  });

  it("reads payment links", () => {
    assert.deepEqual(parseBitcoinUri(` ${RECIPIENT} `), { address: RECIPIENT });
    assert.deepEqual(parseBitcoinUri(`bitcoin:${RECIPIENT}?amount=0.0015&label=Coffee%20shop&lightning=lnbc1`), {
      address: RECIPIENT,
      amount: 150_000n,
      label: "Coffee shop",
    });
    assert.deepEqual(parseBitcoinUri(`BITCOIN:${RECIPIENT.toUpperCase()}`), { address: RECIPIENT });
    assert.throws(() => parseBitcoinUri(`bitcoin:${RECIPIENT}?req-escrow=1`), fails("invalid_uri"));
    assert.throws(() => parseBitcoinUri(`bitcoin:${RECIPIENT}?amount=1&amount=2`), fails("invalid_uri"));
    assert.throws(() => parseBitcoinUri(`bitcoin:${RECIPIENT}?amount=1,5`), fails("invalid_amount"));
    assert.throws(() => parseBitcoinUri("bitcoin:"), fails("invalid_address"));
  });

  it("parses and formats exact amounts", () => {
    assert.equal(parseBtc("0.00000001"), 1n);
    assert.equal(parseBtc(".5"), 50_000_000n);
    assert.equal(parseBtc("21000000"), 2_100_000_000_000_000n);
    for (const text of ["", ".", "0", "1,000", "1e3", "-1", "0.000000001", "21000000.1"]) {
      assert.throws(() => parseBtc(text), fails("invalid_amount"), text);
    }
    assert.equal(formatBtc(150_000n), "0.0015");
    assert.equal(formatBtc(-100_000_000n), "-1");
    assert.equal(formatBtc(0n), "0");
  });
});

describe("scanning", () => {
  it("finds coins beyond unused addresses and offers the next unused ones", async () => {
    const { chain, account, scanner } = wallet();
    chain.fund(account.address(0, 0).script, 10_000n);
    chain.fund(account.address(0, 19).script, 20_000n);
    chain.fund(account.address(0, 38).script, 30_000n);
    chain.fund(account.address(1, 3).script, 5_000n, 0);
    const snapshot = await scanner.scan();
    assert.equal(snapshot.total, 65_000n);
    assert.equal(snapshot.spendable, 60_000n);
    assert.equal(snapshot.incoming, 5_000n);
    assert.equal(snapshot.receive.index, 39);
    assert.equal(snapshot.change.index, 4);
    assert.deepEqual(snapshot.activity.map((row) => row.direction), ["in", "in", "in", "in"]);
    assert.equal(snapshot.activity[0]!.confirmations, 0);
  });

  it("reads long histories page by page", async () => {
    const { chain, account, scanner } = wallet();
    for (let index = 0; index < 60; index += 1) chain.fund(account.address(0, 0).script, 1_000n, index + 1);
    chain.fund(account.address(0, 0).script, 1_000n, 0);
    assert.equal((await scanner.scan()).total, 61_000n);
    chain.page = 10;
    assert.equal((await new BitcoinScanner(account, chain.source).scan()).total, 61_000n);
  });

  it("does not report a balance from a history that is cut short", async () => {
    const { chain, account, scanner } = wallet();
    for (let index = 0; index < 30; index += 1) chain.fund(account.address(0, 0).script, 1_000n);
    chain.intercept = (path) => (path.includes("/txs/chain/") ? Response.json([]) : undefined);
    await assert.rejects(scanner.scan(), fails("invalid_response"));
  });

  it("asks little when nothing changed, and still sees new payments", async () => {
    const { chain, account, scanner } = wallet();
    for (let index = 0; index < 12; index += 1) chain.fund(account.address(0, index).script, 1_000n);
    await scanner.scan();
    chain.requests = [];
    await scanner.scan({ depth: "recent" });
    assert.ok(chain.requests.length < 25, String(chain.requests.length));
    assert.ok(!chain.requests.some((path) => path.endsWith("/txs")));
    chain.fund(account.address(0, 13).script, 7_000n, 0);
    assert.equal((await scanner.scan({ depth: "recent" })).incoming, 7_000n);
  });

  it("resumes from an earlier scan with few requests, and follows addresses used since", async () => {
    const { chain, account } = wallet();
    chain.fund(account.address(0, 0).script, 1_000n);
    chain.fund(account.address(0, 15).script, 2_000n);
    const full = await new BitcoinScanner(account, chain.source).scan();
    assert.deepEqual(full.next, [16, 0]);

    // Paid since: the last of the three addresses looked at, then one that only comes into view through it.
    chain.fund(account.address(0, 18).script, 4_000n);
    chain.fund(account.address(0, 21).script, 8_000n);
    chain.requests = [];
    const scanner = new BitcoinScanner(account, chain.source);
    const resumed = await scanner.scan({ depth: "recent", resume: full.next });
    assert.equal(resumed.total, 15_000n);
    assert.deepEqual(resumed.next, [22, 0]);
    assert.equal(resumed.receive.index, 22);
    // The tip, 25 receiving and 3 change addresses, and 4 histories.
    assert.equal(chain.requests.length, 33);

    // Beyond that only a full scan looks.
    chain.fund(account.address(0, 30).script, 16_000n);
    assert.equal((await scanner.scan({ depth: "recent" })).total, 15_000n);
    assert.equal((await scanner.scan()).total, 31_000n);
  });

  it("does not count immature mining rewards", async () => {
    const { chain, account, scanner } = wallet();
    const txid = chain.fund(account.address(0, 0).script, 50_000n, 5);
    const describe = chain.describe.bind(chain);
    chain.describe = (id) => {
      const row = describe(id);
      return id === txid ? { ...row, vin: row.vin.map((input) => ({ ...input, prevout: null })) } : row;
    };
    assert.equal((await scanner.scan()).total, 0n);
  });

  it("keeps the last state when a scan fails, and says why", async () => {
    const { chain, account, scanner } = wallet();
    chain.fund(account.address(0, 0).script, 10_000n);
    await scanner.scan();
    chain.intercept = () => new Response("busy", { status: 503 });
    await assert.rejects(scanner.scan(), fails("network_unavailable"));
    chain.intercept = (path) => (path.endsWith("/height") ? new Response("<html>") : undefined);
    await assert.rejects(scanner.scan(), fails("invalid_response"));
    chain.intercept = undefined;
    await assert.rejects(scanner.scan({ signal: AbortSignal.abort() }), fails("cancelled"));
    assert.equal((await scanner.scan()).total, 10_000n);
  });
});

describe("fees", () => {
  it("rounds estimates up, never below what nodes relay, and never lets a faster option cost less", async () => {
    const { chain } = wallet();
    assert.deepEqual(await chain.source.feeRates(), { fast: 12.35, normal: 5, slow: 1.2 });
    chain.fees = { 1: 0.1, 6: 3, 144: 0.2 };
    assert.deepEqual(await chain.source.feeRates(), { fast: 3, normal: 3, slow: 1 });
    chain.fees = { 1: 1e9 };
    await assert.rejects(chain.source.feeRates(), fails("invalid_response"));
  });
});

describe("payments", () => {
  it("signs exactly what was reviewed", async () => {
    const setup = wallet();
    const { chain, account, scanner } = setup;
    chain.fund(account.address(0, 2).script, 60_000n);
    chain.fund(account.address(1, 0).script, 50_000n);
    const snapshot = await scanner.scan();
    const payment = prepareBitcoinPayment({ account, snapshot, recipient: RECIPIENT, amount: 100_000n, feeRate: 7.5 });
    const change = payment.outputs[1]!;
    assert.equal(payment.outputs[0]!.value, 100_000n);
    assert.equal(change.address, account.address(1, 1).address);
    assert.equal(change.value, 110_000n - 100_000n - payment.fee);
    const signed = await sign(payment, setup);
    verifySignatures(signed.hex, payment);
    const vsize = Transaction.fromRaw(hex.decode(signed.hex)).vsize;
    assert.ok(Number(payment.fee) / vsize >= 7.5 && Number(payment.fee) / vsize < 7.7);

    await chain.source.broadcast(signed.hex);
    const after = await scanner.scan({ depth: "recent" });
    assert.equal(after.spendable, change.value);
    assert.deepEqual(
      [after.activity[0]!.direction, after.activity[0]!.amount, after.activity[0]!.fee, after.activity[0]!.recipients],
      ["out", 100_000n, payment.fee, [RECIPIENT]],
    );
  });

  it("sends everything, except coins that cost more than they are worth", async () => {
    const setup = wallet();
    const { chain, account, scanner } = setup;
    chain.fund(account.address(0, 0).script, 90_000n);
    chain.fund(account.address(0, 1).script, 300n);
    const payment = prepareBitcoinPayment({ account, snapshot: await scanner.scan(), recipient: RECIPIENT, amount: "max", feeRate: 10 });
    assert.equal(payment.inputs.length, 1);
    assert.equal(payment.outputs.length, 1);
    assert.equal(payment.amount + payment.fee, 90_000n);
    verifySignatures((await sign(payment, setup)).hex, payment);
  });

  it("adds change that is too small to spend to the fee", async () => {
    const { chain, account, scanner } = wallet();
    chain.fund(account.address(0, 0).script, 20_000n);
    const payment = prepareBitcoinPayment({ account, snapshot: await scanner.scan(), recipient: RECIPIENT, amount: 19_700n, feeRate: 1 });
    assert.equal(payment.outputs.length, 1);
    assert.equal(payment.fee, 300n);
  });

  it("refuses amounts, fees and recipients it cannot pay", async () => {
    const { chain, account, scanner } = wallet();
    chain.fund(account.address(0, 0).script, 10_000n);
    chain.fund(account.address(0, 1).script, 90_000n, 0);
    const snapshot = await scanner.scan();
    const prepare = (amount: bigint | "max", feeRate = 2, recipient = RECIPIENT) => () =>
      prepareBitcoinPayment({ account, snapshot, recipient, amount, feeRate });
    assert.throws(prepare(10_000n), fails("insufficient_funds"));
    assert.throws(prepare("max", 100), fails("insufficient_funds"));
    assert.throws(prepare(200n), fails("below_dust"));
    assert.throws(prepare(0n), fails("invalid_amount"));
    assert.throws(prepare(1_000n, 0.5), fails("invalid_fee_rate"));
    assert.throws(prepare(1_000n, Number.NaN), fails("invalid_fee_rate"));
    assert.throws(prepare(1_000n, 2, "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx"), fails("invalid_address"));
  });

  it("does not sign when a server misstates a coin's value", async () => {
    const setup = wallet();
    const { chain, account, scanner } = setup;
    const txid = chain.fund(account.address(0, 0).script, 1_000_000n);
    const describe = chain.describe.bind(chain);
    chain.describe = (id) => {
      const row = describe(id);
      return id === txid ? { ...row, vout: row.vout.map((output) => ({ ...output, value: 50_000 })) } : row;
    };
    const payment = prepareBitcoinPayment({ account, snapshot: await scanner.scan(), recipient: RECIPIENT, amount: 20_000n, feeRate: 2 });
    await assert.rejects(sign(payment, setup), (error) => error instanceof BitcoinError && error.code !== "wrong_wallet");
  });

  it("does not sign with another phrase, or a review whose change was redirected", async () => {
    const setup = wallet();
    const { chain, account, scanner } = setup;
    chain.fund(account.address(0, 0).script, 50_000n);
    const payment = prepareBitcoinPayment({ account, snapshot: await scanner.scan(), recipient: RECIPIENT, amount: 20_000n, feeRate: 2 });
    await assert.rejects(sign(payment, setup, OTHER_PHRASE), fails("wrong_wallet"));
    const [paid, change] = payment.outputs;
    await assert.rejects(sign({ ...payment, outputs: [paid!, { ...change!, address: RECIPIENT }] }, setup), fails("signing_failed"));
    await assert.rejects(sign({ ...payment, fee: payment.fee - 1n }, setup), fails("signing_failed"));
  });
});

describe("broadcasts", () => {
  it("tells a refusal from an unclear answer", async () => {
    const { chain } = wallet();
    const answer = (response: () => Response | Promise<Response>) => {
      chain.intercept = (path) => (path === "/tx" ? response() : undefined);
      return chain.source.broadcast("00");
    };
    await answer(() => new Response("a".repeat(64)));
    await answer(() => new Response('sendrawtransaction RPC error: {"code":-27,"message":"Transaction already in block chain"}', { status: 400 }));
    await answer(() => new Response('sendrawtransaction RPC error: {"code":-26,"message":"txn-already-in-mempool"}', { status: 400 }));
    await assert.rejects(answer(() => new Response('sendrawtransaction RPC error: {"code":-26,"message":"dust"}', { status: 400 })), fails("rejected"));
    await assert.rejects(answer(() => new Response("bad gateway", { status: 502 })), fails("submission_unknown"));
    await assert.rejects(answer(() => Promise.reject(new TypeError("offline"))), fails("submission_unknown"));
  });

  it("counts a payment the server does not list yet", async () => {
    const setup = wallet();
    const { chain, account, scanner } = setup;
    chain.fund(account.address(0, 0).script, 50_000n);
    const payment = prepareBitcoinPayment({ account, snapshot: await scanner.scan(), recipient: RECIPIENT, amount: 20_000n, feeRate: 2 });
    const { tx, hex } = await sign(payment, setup);
    const snapshot = await scanner.scan({ pending: [{ tx }] });
    assert.equal(snapshot.total, 30_000n - payment.fee);
    assert.equal(snapshot.activity[0]!.direction, "out");
    assert.equal(snapshot.change.index, 1);
    // Its change can be spent at once.
    const next = prepareBitcoinPayment({ account, snapshot, recipient: RECIPIENT, amount: 5_000n, feeRate: 2 });
    assert.equal(next.inputs[0]!.txid, tx.txid);
    assert.deepEqual([snapshot.unlisted, snapshot.replaced], [[tx.txid], []]);
    await chain.source.broadcast(hex);
    assert.deepEqual((await scanner.scan({ pending: [{ tx }] })).unlisted, []);
  });

  it("requires a secure API address", () => {
    assert.throws(() => createEsploraSource({ url: "http://esplora.test" }), TypeError);
    createEsploraSource({ url: "http://127.0.0.1:3002" });
  });
});

describe("fee bumps", () => {
  async function sent(amount: bigint, coins: bigint[]) {
    const setup = wallet();
    const { chain, account, scanner } = setup;
    coins.forEach((value, index) => chain.fund(account.address(0, index).script, value));
    const payment = prepareBitcoinPayment({ account, snapshot: await scanner.scan(), recipient: RECIPIENT, amount, feeRate: 1 });
    const signed = await sign(payment, setup);
    await chain.source.broadcast(signed.hex);
    return { ...setup, payment, signed, snapshot: await scanner.scan() };
  }

  it("pays the higher fee from the change", async () => {
    const setup = await sent(40_000n, [60_000n]);
    const { account, snapshot, signed, chain, scanner } = setup;
    assert.ok(canBumpBitcoinFee(account, snapshot, signed.txid));
    const bump = prepareBitcoinFeeBump({ account, snapshot, txid: signed.txid, feeRate: 8 });
    assert.equal(bump.amount, 40_000n);
    assert.equal(bump.replaces, signed.txid);
    assert.equal(bump.outputs[1]!.address, setup.payment.outputs[1]!.address);
    assert.ok(bump.feeRate >= 8);
    const replacement = await sign(bump, setup);
    verifySignatures(replacement.hex, bump);

    // The server may go on listing the old one for a while.
    const pending = [{ tx: replacement.tx, replaces: [signed.txid] }];
    const before = await scanner.scan({ pending });
    assert.equal(before.total, 20_000n - bump.fee);
    assert.deepEqual([before.unlisted, before.replaced], [[replacement.txid], []]);
    assert.ok(!before.transactions.has(signed.txid));
    // If the old one confirms after all, the replacement is final history.
    chain.confirm(signed.txid);
    const after = await scanner.scan({ pending });
    assert.deepEqual([after.unlisted, after.replaced], [[], [replacement.txid]]);
    assert.equal(after.total, 20_000n - setup.payment.fee);
  });

  it("adds a coin when the change is too small, and always pays what nodes demand of a replacement", async () => {
    const { account, snapshot, signed, payment } = await sent(40_000n, [40_500n, 30_000n]);
    const bump = prepareBitcoinFeeBump({ account, snapshot, txid: signed.txid, feeRate: 1 });
    assert.equal(bump.amount, 40_000n);
    assert.ok(bump.fee >= payment.fee + BigInt(bump.vsize));
    assert.ok(bump.inputs.some((coin) => coin.txid === payment.inputs[0]!.txid));
  });

  it("refuses when nothing can pay for it, or it is too late", async () => {
    const { account, snapshot, signed, chain, scanner } = await sent(40_000n, [40_300n]);
    assert.throws(() => prepareBitcoinFeeBump({ account, snapshot, txid: signed.txid, feeRate: 20 }), fails("replacement_funds"));
    chain.confirm(signed.txid);
    const confirmed = await scanner.scan();
    assert.throws(() => prepareBitcoinFeeBump({ account, snapshot: confirmed, txid: signed.txid, feeRate: 20 }), fails("not_replaceable"));
  });

  it("refuses once a later payment spends the change", async () => {
    const setup = await sent(20_000n, [60_000n]);
    const { account, snapshot, signed, chain, scanner } = setup;
    const next = prepareBitcoinPayment({ account, snapshot, recipient: RECIPIENT, amount: 10_000n, feeRate: 1 });
    await chain.source.broadcast((await sign(next, setup)).hex);
    assert.ok(!canBumpBitcoinFee(account, await scanner.scan(), signed.txid));
  });
});
