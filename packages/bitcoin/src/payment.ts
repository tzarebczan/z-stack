import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer/transaction.js";
import { p2wpkh } from "@scure/btc-signer/payment.js";
import type { BitcoinAccount, BitcoinPath, BitcoinSigner } from "./account.js";
import { bitcoinAddressScript } from "./address.js";
import { decodeBitcoinTransaction } from "./decode.js";
import { BitcoinError } from "./errors.js";
import { MAX_FEE_RATE, MIN_FEE_RATE, type BitcoinSource, type BitcoinTx } from "./esplora.js";
import type { BitcoinCoin, BitcoinSnapshot } from "./scan.js";

/** Signals that the fee can still be raised (BIP-125). */
const REPLACEABLE_SEQUENCE = 0xfffffffd;
/** BIP-125: a replacement pays at least this many more satoshis per virtual byte of its own size. */
const REPLACEMENT_STEP = 1;

// Weights of a transaction's parts. The signature is counted at its largest size, so the fee rate paid is never
// below the one that was reviewed.
const BASE_WEIGHT = 4 * (4 + 1 + 1 + 4) + 2;
const INPUT_WEIGHT = 4 * (32 + 4 + 1 + 4) + (1 + 1 + 72 + 1 + 33);
const outputWeight = (script: Uint8Array) => 4 * (8 + 1 + script.length);

export interface BitcoinPaymentOutput {
  readonly address: string;
  readonly value: bigint;
  /** Set for change: which of the wallet's own addresses it returns to. */
  readonly change?: BitcoinPath;
}

/** Exactly what will be signed. Show it to the user before signing. */
export interface BitcoinPayment {
  readonly xpub: string;
  readonly recipient: string;
  readonly amount: bigint;
  readonly fee: bigint;
  /** Satoshis per virtual byte that the fee amounts to. */
  readonly feeRate: number;
  readonly vsize: number;
  readonly inputs: readonly BitcoinCoin[];
  readonly outputs: readonly BitcoinPaymentOutput[];
  /** The transaction whose fee this payment raises. */
  readonly replaces?: string;
}

export interface SignedBitcoinPayment {
  readonly txid: string;
  /** The raw transaction. Save it before broadcasting: submitting the same bytes again can never pay twice. */
  readonly hex: string;
  /** The transaction as the network will list it, for the `pending` option of a scan. */
  readonly tx: BitcoinTx;
}

/** Smallest output that nodes relay: three times what it would cost to create and spend it at 1 sat/vB. */
export function bitcoinDustLimit(script: Uint8Array): bigint {
  const witness = script.length >= 4 && (script[0] === 0 || (script[0]! >= 0x51 && script[0]! <= 0x60));
  return BigInt(3 * (8 + 1 + script.length + (witness ? 67 : 148)));
}

function vsizeOf(inputs: number, scripts: readonly Uint8Array[]): number {
  const varint = inputs >= 253 ? 4 * 2 : 0;
  return Math.ceil((BASE_WEIGHT + varint + inputs * INPUT_WEIGHT + scripts.reduce((sum, script) => sum + outputWeight(script), 0)) / 4);
}

const feeFor = (vsize: number, rate: number) => BigInt(Math.ceil(vsize * rate));
const sum = (coins: readonly BitcoinCoin[]) => coins.reduce((total, coin) => total + coin.value, 0n);

function assertRate(rate: number): void {
  if (!Number.isFinite(rate) || rate < MIN_FEE_RATE || rate > MAX_FEE_RATE) throw new BitcoinError("invalid_fee_rate");
}

/** Confirmed coins first, then larger ones, which need fewer inputs and so a lower fee. */
function spendingOrder(a: BitcoinCoin, b: BitcoinCoin): number {
  const settled = Number(b.height !== undefined) - Number(a.height !== undefined);
  return settled || (a.value === b.value ? 0 : a.value > b.value ? -1 : 1);
}

/** In spending order, without coins that cost more to spend than they are worth. */
function worthSpending(coins: readonly BitcoinCoin[], feeRate: number): BitcoinCoin[] {
  const cost = feeFor(Math.ceil(INPUT_WEIGHT / 4), feeRate);
  return coins.filter((coin) => coin.value > cost).sort(spendingOrder);
}

/** Splits what is left after the payment into fee and change. Change too small to be worth keeping goes to the fee. */
function settle(inputs: number, available: bigint, scripts: readonly Uint8Array[], change: Uint8Array, rate: number, minimum = 0n) {
  const atLeast = (vsize: number) => {
    const fee = feeFor(vsize, rate);
    return fee > minimum ? fee : minimum;
  };
  const withChange = vsizeOf(inputs, [...scripts, change]);
  const left = available - atLeast(withChange);
  const spendingCost = feeFor(Math.ceil(INPUT_WEIGHT / 4), Math.min(rate, 10));
  if (left >= bitcoinDustLimit(change) && left > spendingCost) return { vsize: withChange, fee: atLeast(withChange), change: left };
  const vsize = vsizeOf(inputs, scripts);
  return available >= atLeast(vsize) ? { vsize, fee: available, change: 0n } : null;
}

export interface PrepareBitcoinPayment {
  readonly account: BitcoinAccount;
  readonly snapshot: BitcoinSnapshot;
  readonly recipient: string;
  /** Satoshis the recipient gets, or `max` for everything that is left after the fee. */
  readonly amount: bigint | "max";
  /** Satoshis per virtual byte. */
  readonly feeRate: number;
}

/** Chooses coins and works out the fee. Nothing is signed, sent or read from the network. */
export function prepareBitcoinPayment({ account, snapshot, recipient, amount, feeRate }: PrepareBitcoinPayment): BitcoinPayment {
  assertRate(feeRate);
  const address = recipient.trim();
  const script = bitcoinAddressScript(address, account.network);
  const dust = bitcoinDustLimit(script);
  const review = (inputs: readonly BitcoinCoin[], value: bigint, fee: bigint, vsize: number, change: bigint): BitcoinPayment => ({
    xpub: account.xpub,
    recipient: address,
    amount: value,
    fee,
    feeRate: Number(fee) / vsize,
    vsize,
    inputs,
    outputs: [
      { address, value },
      ...(change > 0n
        ? [{ address: snapshot.change.address, value: change, change: { chain: snapshot.change.chain, index: snapshot.change.index } }]
        : []),
    ],
  });

  if (amount === "max") {
    const inputs = worthSpending(snapshot.coins, feeRate);
    const vsize = vsizeOf(inputs.length, [script]);
    const fee = feeFor(vsize, feeRate);
    const value = sum(inputs) - fee;
    if (value < dust) throw new BitcoinError("insufficient_funds");
    return review(inputs, value, fee, vsize, 0n);
  }

  if (amount <= 0n) throw new BitcoinError("invalid_amount");
  if (amount < dust) throw new BitcoinError("below_dust");
  const change = bitcoinAddressScript(snapshot.change.address, account.network);
  const inputs: BitcoinCoin[] = [];
  let available = -amount;
  for (const coin of worthSpending(snapshot.coins, feeRate)) {
    inputs.push(coin);
    available += coin.value;
    const result = available > 0n ? settle(inputs.length, available, [script], change, feeRate) : null;
    if (result) return review(inputs, amount, result.fee, result.vsize, result.change);
  }
  throw new BitcoinError("insufficient_funds");
}

export interface PrepareBitcoinFeeBump {
  readonly account: BitcoinAccount;
  readonly snapshot: BitcoinSnapshot;
  readonly txid: string;
  readonly feeRate: number;
}

/** Whether `prepareBitcoinFeeBump` applies: an unconfirmed payment of this wallet that nothing was built on. */
export function canBumpBitcoinFee(account: BitcoinAccount, snapshot: BitcoinSnapshot, txid: string): boolean {
  const tx = snapshot.transactions.get(txid);
  return (
    !!tx &&
    !tx.block &&
    tx.inputs.every(({ previous }) => previous && account.own(previous.script)) &&
    tx.inputs.some(({ sequence }) => sequence <= REPLACEABLE_SEQUENCE) &&
    tx.outputs.filter(({ script }) => !account.own(script)).length === 1 &&
    ![...snapshot.transactions.values()].some((other) => other.inputs.some((input) => input.txid === txid))
  );
}

/**
 * Replaces an unconfirmed payment by one that pays the same recipient the same amount with a higher fee. The fee
 * comes from the change and, if that is too small, from further confirmed coins. Only one of the two can confirm.
 */
export function prepareBitcoinFeeBump({ account, snapshot, txid, feeRate }: PrepareBitcoinFeeBump): BitcoinPayment {
  assertRate(feeRate);
  const tx = snapshot.transactions.get(txid);
  if (!tx || !canBumpBitcoinFee(account, snapshot, txid)) throw new BitcoinError("not_replaceable");
  const paid = tx.outputs.find(({ script }) => !account.own(script))!;
  if (!paid.address) throw new BitcoinError("not_replaceable");
  const script = bitcoinAddressScript(paid.address, account.network);
  const returned = tx.outputs.map(({ script: own }) => account.own(own)).find((owner) => owner) ?? snapshot.change;
  const change = bitcoinAddressScript(returned.address, account.network);
  const inputs: BitcoinCoin[] = tx.inputs.map(({ txid: id, vout, previous }) => ({
    txid: id,
    vout,
    value: previous!.value,
    owner: account.own(previous!.script)!,
  }));
  const extra = worthSpending(snapshot.coins, feeRate).filter((coin) => coin.height !== undefined);
  for (;;) {
    const minimum = tx.fee + BigInt(Math.ceil(vsizeOf(inputs.length, [script, change]) * REPLACEMENT_STEP));
    const result = settle(inputs.length, sum(inputs) - paid.value, [script], change, feeRate, minimum);
    if (result && Number(result.fee) / result.vsize > Number(tx.fee) / tx.vsize) {
      return {
        xpub: account.xpub,
        recipient: paid.address,
        amount: paid.value,
        fee: result.fee,
        feeRate: Number(result.fee) / result.vsize,
        vsize: result.vsize,
        inputs,
        outputs: [
          { address: paid.address, value: paid.value },
          ...(result.change > 0n
            ? [{ address: returned.address, value: result.change, change: { chain: returned.chain, index: returned.index } }]
            : []),
        ],
        replaces: txid,
      };
    }
    const next = extra.shift();
    if (!next) throw new BitcoinError("replacement_funds");
    inputs.push(next);
  }
}

/**
 * Reads the transactions a payment spends from and the one it replaces. Signing checks the payment against them, so
 * a server cannot misstate a coin's value, or pass off a second payment as a higher fee for the first.
 */
export async function loadPreviousTransactions(
  source: BitcoinSource,
  payment: { readonly inputs: readonly { readonly txid: string }[]; readonly replaces?: string },
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string>> {
  const txids = [...new Set([...payment.inputs.map((input) => input.txid), ...(payment.replaces ? [payment.replaces] : [])])];
  const raw = await Promise.all(txids.map((txid) => source.rawTransaction(txid, signal)));
  return new Map(txids.map((txid, index) => [txid, raw[index]!]));
}

/** Throws unless only one of the two can confirm, and the recipient gets the same from either. */
function assertReplaces(payment: BitcoinPayment, account: BitcoinAccount, raw: string | undefined): void {
  try {
    if (!raw) throw new Error("Missing the replaced transaction");
    const { id, inputs, outputs } = decodeBitcoinTransaction(raw);
    const spends = (txid: string, vout: number) => payment.inputs.some((coin) => coin.txid === txid && coin.vout === vout);
    const recipient = hex.encode(bitcoinAddressScript(payment.recipient, account.network));
    const paid = outputs.filter(({ script }) => !account.own(script));
    if (
      id !== payment.replaces ||
      inputs.length === 0 ||
      !inputs.every(({ txid, vout }) => spends(txid, vout)) ||
      paid.length !== 1 ||
      paid[0]!.script !== recipient ||
      paid[0]!.value !== payment.amount
    ) {
      throw new Error("The replaced transaction is a different payment");
    }
  } catch (error) {
    throw new BitcoinError("previous_transaction_mismatch", error);
  }
}

/** Signs a reviewed payment. Every amount is checked against the previous transactions first. */
export function signBitcoinPayment(
  payment: BitcoinPayment,
  options: {
    readonly account: BitcoinAccount;
    readonly signer: BitcoinSigner;
    /** Raw transactions by ID, from `loadPreviousTransactions`. */
    readonly previous: ReadonlyMap<string, string>;
  },
): SignedBitcoinPayment {
  const { account, signer, previous } = options;
  if (signer.xpub !== account.xpub || payment.xpub !== account.xpub) throw new BitcoinError("wrong_wallet");
  const { encoding } = account.network;
  const total = payment.outputs.reduce((value, output) => value + output.value, 0n);
  // What was reviewed, and besides it only change that comes back to this account.
  const [paid, back, ...others] = payment.outputs;
  if (
    !paid ||
    paid.change ||
    paid.address !== payment.recipient ||
    paid.value !== payment.amount ||
    (back && (!back.change || account.address(back.change.chain, back.change.index).address !== back.address)) ||
    others.length > 0 ||
    sum(payment.inputs) - total !== payment.fee
  ) {
    throw new BitcoinError("signing_failed");
  }
  if (payment.replaces) assertReplaces(payment, account, previous.get(payment.replaces));

  const tx = new Transaction({ strictPrevoutValidation: true });
  try {
    for (const { txid, vout, value, owner } of payment.inputs) {
      const raw = previous.get(txid);
      if (!raw) throw new Error(`Missing transaction ${txid}`);
      const { script } = p2wpkh(account.publicKey(owner), encoding);
      tx.addInput({
        txid,
        index: vout,
        sequence: REPLACEABLE_SEQUENCE,
        nonWitnessUtxo: hex.decode(raw),
        witnessUtxo: { amount: value, script },
      });
    }
    if (tx.inputsLength === 0) throw new Error("No coins");
  } catch (error) {
    throw new BitcoinError("previous_transaction_mismatch", error);
  }
  try {
    for (const { address, value } of payment.outputs) tx.addOutputAddress(address, value, encoding);
    payment.inputs.forEach(({ owner }, index) => tx.signIdx(signer.privateKey(owner), index));
    tx.finalize();
    if (tx.fee !== payment.fee || tx.vsize > payment.vsize) throw new Error("The signed transaction differs from the review");
  } catch (error) {
    throw new BitcoinError("signing_failed", error);
  }
  return {
    txid: tx.id,
    hex: tx.hex,
    tx: {
      txid: tx.id,
      inputs: payment.inputs.map(({ txid, vout, value, owner }) => ({
        txid,
        vout,
        sequence: REPLACEABLE_SEQUENCE,
        previous: { script: owner.script, address: owner.address, value },
      })),
      outputs: payment.outputs.map(({ address, value }) => ({
        script: hex.encode(bitcoinAddressScript(address, account.network)),
        address,
        value,
      })),
      fee: payment.fee,
      vsize: tx.vsize,
    },
  };
}
