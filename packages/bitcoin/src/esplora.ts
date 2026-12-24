import { decodeBitcoinTransaction } from "./decode.js";
import { BitcoinError } from "./errors.js";

/** One output, as the server describes it. `script` is hex. */
export interface BitcoinTxOutput {
  readonly script: string;
  readonly address?: string;
  readonly value: bigint;
}

export interface BitcoinTxInput {
  readonly txid: string;
  readonly vout: number;
  readonly sequence: number;
  /** The output this input spends. Missing for a coinbase. */
  readonly previous?: BitcoinTxOutput;
}

export interface BitcoinTx {
  readonly txid: string;
  readonly inputs: readonly BitcoinTxInput[];
  readonly outputs: readonly BitcoinTxOutput[];
  readonly fee: bigint;
  readonly vsize: number;
  /** Set once the transaction is in a block. */
  readonly block?: { readonly height: number; readonly time: number };
}

/** Changes whenever a script gains, loses or confirms a transaction. */
export interface BitcoinScriptStats {
  readonly confirmed: number;
  readonly unconfirmed: number;
  readonly fingerprint: string;
}

/** Network fee rates in satoshis per virtual byte. */
export interface BitcoinFeeRates {
  /** Next block or two. */
  readonly fast: number;
  /** About an hour. */
  readonly normal: number;
  /** About a day. */
  readonly slow: number;
}

/** What the wallet reads from the network. `createEsploraSource` implements it over an Esplora API. */
export interface BitcoinSource {
  tipHeight(signal?: AbortSignal): Promise<number>;
  scriptStats(scriptHash: string, signal?: AbortSignal): Promise<BitcoinScriptStats>;
  /**
   * Every transaction that touches the script. Fails with `invalid_response` if there are fewer than `scriptStats`
   * counted, except that servers list no more than 50 unconfirmed ones.
   */
  scriptTransactions(scriptHash: string, stats: BitcoinScriptStats, signal?: AbortSignal): Promise<BitcoinTx[]>;
  /** The raw transaction, as hex. */
  rawTransaction(txid: string, signal?: AbortSignal): Promise<string>;
  feeRates(signal?: AbortSignal): Promise<BitcoinFeeRates>;
  /**
   * Submits a signed transaction. Submitting the same one again is safe. Fails with `rejected` if the
   * network refused it, and with `submission_unknown` if there was no clear answer.
   */
  broadcast(hex: string, signal?: AbortSignal): Promise<void>;
}

export interface EsploraOptions {
  /** API root, such as `https://esplora.example/api`. HTTPS, or HTTP on loopback. */
  readonly url: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** Below this, many nodes do not relay a transaction. */
export const MIN_FEE_RATE = 1;
/** Above this, a fee estimate is a mistake or an attack. */
export const MAX_FEE_RATE = 2_000;

const TXID = /^[0-9a-f]{64}$/;
const HEX = /^(?:[0-9a-f]{2})*$/;
const MAX_PAGES = 80;
/** Esplora lists at most this many unconfirmed transactions of a script, and has no way to ask for the others. */
const UNCONFIRMED_LISTED = 50;
/** How often a request that is over the server's limit is repeated, and for how long to wait if it does not say. */
const LIMIT_RETRIES = 10;
const LIMIT_WAIT_SECONDS = 5;
const LIMIT_WAIT_MAX_SECONDS = 60;
/** Answers of a node that already has the transaction, in its mempool or in a block. */
const ALREADY_KNOWN = /txn-already-in-mempool|txn-already-known|already in (?:block ?chain|mempool|utxo set)/i;
const NODE_REJECTION = /sendrawtransaction RPC error|"?code"?\s*:\s*-2[5-7]/i;

type Json = Record<string, unknown>;
interface Answer {
  readonly status: number;
  readonly body: string;
  /** Seconds, or 0 or `NaN` if the server did not say. */
  readonly retryAfter: number;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(new BitcoinError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

function invalid(cause?: unknown): never {
  throw new BitcoinError("invalid_response", cause);
}
function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : invalid();
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}
function integer(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
}
function matching(value: unknown, pattern: RegExp): string {
  return typeof value === "string" && pattern.test(value) ? value : invalid();
}

function parseOutput(value: unknown): BitcoinTxOutput {
  const row = object(value);
  return {
    script: matching(row.scriptpubkey, HEX),
    ...(typeof row.scriptpubkey_address === "string" ? { address: row.scriptpubkey_address } : {}),
    value: BigInt(integer(row.value)),
  };
}

function parseTransaction(value: unknown): BitcoinTx {
  const row = object(value);
  const status = object(row.status);
  return {
    txid: matching(row.txid, TXID),
    inputs: list(row.vin).map((entry) => {
      const input = object(entry);
      return {
        txid: matching(input.txid, TXID),
        vout: integer(input.vout),
        sequence: integer(input.sequence),
        ...(input.prevout ? { previous: parseOutput(input.prevout) } : {}),
      };
    }),
    outputs: list(row.vout).map(parseOutput),
    fee: BigInt(integer(row.fee)),
    vsize: Math.ceil(integer(row.weight) / 4),
    ...(status.confirmed === true
      ? { block: { height: integer(status.block_height), time: integer(status.block_time) } }
      : {}),
  };
}

function apiRoot(url: string): string {
  const root = new URL(url);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(root.hostname);
  if (root.protocol !== "https:" && !(root.protocol === "http:" && loopback)) {
    throw new TypeError("Choose an HTTPS Esplora API, or HTTP on loopback for development.");
  }
  return `${root.origin}${root.pathname.replace(/\/+$/, "")}`;
}

/** The rate for confirming within `target` blocks: the estimate for the longest listed target that is not later. */
function rateFor(estimates: Json, target: number): number {
  const known = Object.keys(estimates)
    .map(Number)
    .filter((blocks) => Number.isInteger(blocks) && blocks > 0)
    .sort((a, b) => a - b);
  if (known.length === 0) invalid();
  const key = known.filter((blocks) => blocks <= target).at(-1) ?? known[0]!;
  const rate = estimates[String(key)];
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > MAX_FEE_RATE) invalid();
  return Math.max(MIN_FEE_RATE, Math.ceil(rate * 100) / 100);
}

export function createEsploraSource(options: EsploraOptions): BitcoinSource {
  const root = apiRoot(options.url);
  const send = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 20_000;

  async function request(path: string, init: RequestInit, signal?: AbortSignal): Promise<Answer> {
    const deadline = AbortSignal.timeout(timeoutMs);
    try {
      const response = await send(`${root}${path}`, {
        ...init,
        credentials: "omit",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      return { status: response.status, body: await response.text(), retryAfter: Number(response.headers.get("retry-after")) };
    } catch (error) {
      throw new BitcoinError(signal?.aborted ? "cancelled" : "network_unavailable", error);
    }
  }

  async function get(path: string, signal?: AbortSignal): Promise<string> {
    let answer = await request(path, { method: "GET" }, signal);
    for (let retry = 0; answer.status === 429 && retry < LIMIT_RETRIES; retry += 1) {
      await wait(Math.min(answer.retryAfter || LIMIT_WAIT_SECONDS, LIMIT_WAIT_MAX_SECONDS) * 1000, signal);
      answer = await request(path, { method: "GET" }, signal);
    }
    const { status, body } = answer;
    // mempool.space answers fee estimates with status 203.
    if (status < 200 || status > 299) throw new BitcoinError("network_unavailable", new Error(`HTTP ${status}`));
    return body;
  }

  function parse(body: string): unknown {
    try {
      return JSON.parse(body);
    } catch (error) {
      return invalid(error);
    }
  }

  return {
    async tipHeight(signal) {
      return integer(parse(await get("/blocks/tip/height", signal)));
    },

    async scriptStats(scriptHash, signal) {
      const row = object(parse(await get(`/scripthash/${matching(scriptHash, TXID)}`, signal)));
      const chain = object(row.chain_stats);
      const mempool = object(row.mempool_stats);
      const confirmed = integer(chain.tx_count);
      const unconfirmed = integer(mempool.tx_count);
      const sums = [chain, mempool].flatMap((stats) => [integer(stats.funded_txo_sum), integer(stats.spent_txo_sum)]);
      return { confirmed, unconfirmed, fingerprint: [confirmed, unconfirmed, ...sums].join(":") };
    },

    async scriptTransactions(scriptHash, { confirmed, unconfirmed }, signal) {
      const path = `/scripthash/${matching(scriptHash, TXID)}/txs`;
      const all = new Map<string, BitcoinTx>();
      let inBlocks = 0;
      let next = path;
      // Servers differ in how many they list at a time, so a short page does not mean that it was the last one.
      for (let count = 0; ; count += 1) {
        if (count >= MAX_PAGES) throw new BitcoinError("history_too_long");
        const page = list(parse(await get(next, signal))).map(parseTransaction);
        const known = inBlocks;
        for (const tx of page) {
          if (tx.block && !all.get(tx.txid)?.block) inBlocks += 1;
          all.set(tx.txid, tx);
        }
        // Answers that contradict each other, such as after a block was replaced, must not hide coins or spends.
        if (inBlocks >= confirmed) {
          return all.size >= confirmed + Math.min(unconfirmed, UNCONFIRMED_LISTED) ? [...all.values()] : invalid();
        }
        const last = page.filter((tx) => tx.block).at(-1);
        if (inBlocks === known && count > 0) invalid();
        // Unconfirmed ones can fill the first page.
        next = last ? `${path}/chain/${last.txid}` : `${path}/chain`;
      }
    },

    async rawTransaction(txid, signal) {
      return matching((await get(`/tx/${matching(txid, TXID)}/hex`, signal)).trim(), /^(?:[0-9a-f]{2})+$/);
    },

    async feeRates(signal) {
      const estimates = object(parse(await get("/fee-estimates", signal)));
      const slow = rateFor(estimates, 144);
      const normal = Math.max(slow, rateFor(estimates, 6));
      return { fast: Math.max(normal, rateFor(estimates, 2)), normal, slow };
    },

    async broadcast(hex, signal) {
      let answer: Answer;
      let id: string;
      try {
        ({ id } = decodeBitcoinTransaction(hex));
      } catch (error) {
        throw new BitcoinError("rejected", error);
      }
      try {
        answer = await request("/tx", { method: "POST", headers: { "content-type": "text/plain" }, body: hex }, signal);
      } catch (error) {
        throw new BitcoinError("submission_unknown", error);
      }
      const { status, body } = answer;
      // Anything else with a good status, such as a proxy's page, says nothing about the payment.
      if ((status >= 200 && status <= 299 && body.trim() === id) || ALREADY_KNOWN.test(body)) return;
      const cause = new Error(`HTTP ${status}: ${body.slice(0, 300)}`);
      throw new BitcoinError(status === 400 && NODE_REJECTION.test(body) ? "rejected" : "submission_unknown", cause);
    },
  };
}
