import type { BitcoinAccount, BitcoinAddress, BitcoinKeychain } from "./account.js";
import { BitcoinError } from "./errors.js";
import type { BitcoinSource, BitcoinTx } from "./esplora.js";

/** BIP-44: a wallet stops looking after this many unused addresses in a row. */
export const ADDRESS_GAP = 20;
/** Confirmations after which a transaction is not read again unless its address changes. */
const SETTLED_CONFIRMATIONS = 6;
/** Mined coins cannot be spent for this many blocks. */
const COINBASE_MATURITY = 100;
const PARALLEL_REQUESTS = 8;
/** Unused addresses that a `recent` scan looks at on each chain, in case one was paid since. */
const RECENT_GAP = 3;

export interface BitcoinCoin {
  readonly txid: string;
  readonly vout: number;
  readonly value: bigint;
  readonly owner: BitcoinAddress;
  /** Missing while unconfirmed. */
  readonly height?: number;
}

export interface BitcoinActivity {
  readonly txid: string;
  /** `self` moves coins within the wallet and only costs the fee. */
  readonly direction: "in" | "out" | "self";
  /** What arrived, or what others received, without the fee. */
  readonly amount: bigint;
  /** The network fee, if this wallet paid it. */
  readonly fee?: bigint;
  /** Who was paid, for an outgoing payment. */
  readonly recipients: readonly string[];
  readonly confirmations: number;
  readonly height?: number;
  /** Block time in seconds. */
  readonly time?: number;
}

export interface BitcoinSnapshot {
  readonly tip: number;
  /** Everything the wallet holds or is about to receive. */
  readonly total: bigint;
  /** What can be spent now: confirmed coins and the wallet's own unconfirmed change. */
  readonly spendable: bigint;
  /** Unconfirmed payments from others. */
  readonly incoming: bigint;
  readonly coins: readonly BitcoinCoin[];
  /** Newest first. */
  readonly activity: readonly BitcoinActivity[];
  readonly transactions: ReadonlyMap<string, BitcoinTx>;
  /** The next address nobody has paid yet. */
  readonly receive: BitcoinAddress;
  readonly change: BitcoinAddress;
  /** How far addresses are used on the receiving and the change chain. Save it for `resume`. */
  readonly next: readonly [receiving: number, change: number];
  /** IDs of `pending` transactions that the server does not list. Broadcast those again. */
  readonly unlisted: readonly string[];
  /** IDs of `pending` transactions that can no longer confirm: a confirmed one spent the same coins. */
  readonly replaced: readonly string[];
}

/** A transaction this wallet submitted, which the server may not list yet. */
export interface PendingBitcoinTx {
  readonly tx: BitcoinTx;
  /** The transactions whose fee this one raises. They count as gone even while the server still lists one. */
  readonly replaces?: readonly string[];
}

export interface BitcoinScanOptions {
  /**
   * `full` looks at every address up to the gap limit. `recent`, for frequent refreshes, looks at the
   * addresses that hold coins, were used lately or come next. The first scan is full unless `resume` is given.
   */
  readonly depth?: "full" | "recent";
  /**
   * `next` from an earlier full scan of this account. A first `recent` scan then reads the used addresses and a few
   * more, not the whole gap. It misses payments to addresses further on, so still scan in full now and then.
   */
  readonly resume?: readonly [receiving: number, change: number];
  /** Oldest first. */
  readonly pending?: readonly PendingBitcoinTx[];
  readonly signal?: AbortSignal;
}

interface ScriptState {
  readonly fingerprint: string;
  readonly used: boolean;
  readonly transactions: readonly BitcoinTx[];
}

/** Runs `run` for every item, a few at a time, and returns the results in order. */
async function inParallel<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_REQUESTS, items.length) }, worker));
  return results;
}

/** Reads an account's coins and history, and re-reads only what changed since the last scan. */
export class BitcoinScanner {
  private scripts = new Map<string, ScriptState>();
  private complete = false;

  constructor(
    private readonly account: BitcoinAccount,
    private readonly source: BitcoinSource,
  ) {}

  async scan(options: BitcoinScanOptions = {}): Promise<BitcoinSnapshot> {
    const { signal } = options;
    // Nothing is kept from a scan that fails part way through.
    const scripts = new Map(this.scripts);
    const tip = await this.source.tipHeight(signal);
    const read = async (address: BitcoinAddress): Promise<boolean> => {
      if (signal?.aborted) throw new BitcoinError("cancelled");
      const stats = await this.source.scriptStats(address.scriptHash, signal);
      const known = scripts.get(address.scriptHash);
      const settled = known?.transactions.every((tx) => tx.block && tip - tx.block.height + 1 >= SETTLED_CONFIRMATIONS);
      const used = stats.confirmed + stats.unconfirmed > 0;
      if (known?.fingerprint !== stats.fingerprint || !settled) {
        const transactions = used ? await this.source.scriptTransactions(address.scriptHash, stats.confirmed, signal) : [];
        scripts.set(address.scriptHash, { fingerprint: stats.fingerprint, used, transactions });
      }
      return used;
    };

    if (this.complete && options.depth === "recent") {
      await inParallel(this.recentAddresses(scripts), read);
    } else {
      const known = options.depth === "recent" ? options.resume : undefined;
      const gap = known ? RECENT_GAP : ADDRESS_GAP;
      await Promise.all(([0, 1] as const).map((chain) => this.readChain(chain, read, gap, known?.[chain])));
    }

    const snapshot = summarize(this.account, scripts, options.pending ?? [], tip);
    this.scripts = scripts;
    this.complete = true;
    return snapshot;
  }

  /** Reads a chain until `gap` addresses in a row, all of them at `known` or later, are unused. */
  private async readChain(
    chain: BitcoinKeychain,
    read: (address: BitcoinAddress) => Promise<boolean>,
    gap: number,
    known = 0,
  ): Promise<void> {
    let end = known + gap;
    for (let start = 0; start < end; ) {
      const batch = Array.from({ length: end - start }, (_, offset) => this.account.address(chain, start + offset));
      const used = await inParallel(batch, read);
      start = end;
      const last = used.lastIndexOf(true);
      if (last >= 0) end = Math.max(end, batch[last]!.index + 1 + gap);
    }
  }

  private recentAddresses(scripts: ReadonlyMap<string, ScriptState>): BitcoinAddress[] {
    const holding = new Set(coinsOf(this.account, transactionsOf(scripts), 0).map((coin) => coin.owner.scriptHash));
    return ([0, 1] as const).flatMap((chain) => {
      const next = nextIndex(this.account, chain, scripts);
      return Array.from({ length: next + RECENT_GAP }, (_, index) => this.account.address(chain, index)).filter(
        (address) => address.index >= next - 3 || holding.has(address.scriptHash) || !isSettled(scripts.get(address.scriptHash)),
      );
    });
  }
}

function isSettled(state: ScriptState | undefined): boolean {
  return !state || state.transactions.every((tx) => tx.block);
}

function nextIndex(account: BitcoinAccount, chain: BitcoinKeychain, scripts: ReadonlyMap<string, ScriptState>): number {
  let next = 0;
  for (let index = 0; index < next + ADDRESS_GAP; index += 1) {
    if (scripts.get(account.address(chain, index).scriptHash)?.used) next = index + 1;
  }
  return next;
}

function transactionsOf(scripts: ReadonlyMap<string, ScriptState>): Map<string, BitcoinTx> {
  const all = new Map<string, BitcoinTx>();
  for (const { transactions } of scripts.values()) {
    for (const tx of transactions) if (!all.get(tx.txid)?.block) all.set(tx.txid, tx);
  }
  return all;
}

const outpoint = (txid: string, vout: number) => `${txid}:${vout}`;

/** The account's unspent outputs among `transactions`. */
function coinsOf(account: BitcoinAccount, transactions: ReadonlyMap<string, BitcoinTx>, tip: number): BitcoinCoin[] {
  const spent = new Set<string>();
  for (const tx of transactions.values()) for (const input of tx.inputs) spent.add(outpoint(input.txid, input.vout));
  const coins: BitcoinCoin[] = [];
  for (const tx of transactions.values()) {
    const coinbase = tx.inputs.some((input) => !input.previous);
    if (coinbase && (!tx.block || tip - tx.block.height + 1 < COINBASE_MATURITY)) continue;
    tx.outputs.forEach((output, vout) => {
      const owner = account.own(output.script);
      if (owner && !spent.has(outpoint(tx.txid, vout))) {
        coins.push({ txid: tx.txid, vout, value: output.value, owner, ...(tx.block ? { height: tx.block.height } : {}) });
      }
    });
  }
  return coins;
}

/** Adds submitted transactions that the server does not list, unless others spent their coins. */
function addPending(transactions: Map<string, BitcoinTx>, pending: readonly PendingBitcoinTx[]) {
  const missing = pending.filter(({ tx }) => !transactions.has(tx.txid));
  for (const { replaces = [] } of missing) {
    if (replaces.some((txid) => transactions.get(txid)?.block)) continue;
    for (const txid of replaces) transactions.delete(txid);
  }
  const spentBy = new Map<string, BitcoinTx>();
  const add = (tx: BitcoinTx) => {
    transactions.set(tx.txid, tx);
    for (const input of tx.inputs) spentBy.set(outpoint(input.txid, input.vout), tx);
  };
  for (const tx of [...transactions.values()]) add(tx);
  const unlisted: string[] = [];
  const replaced: string[] = [];
  for (const { tx } of missing) {
    const conflicts = tx.inputs.flatMap((input) => spentBy.get(outpoint(input.txid, input.vout)) ?? []);
    // A payment built on a replaced one can never confirm either.
    const orphaned = tx.inputs.some((input) => replaced.includes(input.txid));
    if (orphaned || conflicts.some((other) => other.block)) replaced.push(tx.txid);
    else {
      unlisted.push(tx.txid);
      if (conflicts.length === 0) add(tx);
    }
  }
  return { unlisted, replaced };
}

function summarize(
  account: BitcoinAccount,
  scripts: ReadonlyMap<string, ScriptState>,
  pending: readonly PendingBitcoinTx[],
  tip: number,
): BitcoinSnapshot {
  const transactions = transactionsOf(scripts);
  const missing = addPending(transactions, pending);

  const coins = coinsOf(account, transactions, tip);
  // Unconfirmed coins count as the wallet's own only if everything they descend from is, too.
  const fromHere = (txid: string): boolean => {
    const tx = transactions.get(txid);
    return !!tx && tx.inputs.every((input) => input.previous && account.own(input.previous.script));
  };
  const spendableCoins = coins.filter((coin) => coin.height !== undefined || fromHere(coin.txid));
  const sum = (rows: readonly BitcoinCoin[]) => rows.reduce((total, coin) => total + coin.value, 0n);
  const total = sum(coins);
  const spendable = sum(spendableCoins);

  const firstUnused = (chain: BitcoinKeychain) => {
    let index = nextIndex(account, chain, scripts);
    // Pending payments use up addresses that the server has not seen yet.
    for (const tx of transactions.values()) {
      for (const output of tx.outputs) {
        const owner = account.own(output.script);
        if (owner?.chain === chain) index = Math.max(index, owner.index + 1);
      }
    }
    return account.address(chain, index);
  };

  return {
    tip,
    total,
    spendable,
    incoming: total - spendable,
    coins: spendableCoins,
    activity: [...transactions.values()].map((tx) => describe(account, tx, tip)).sort(newestFirst),
    transactions,
    receive: firstUnused(0),
    change: firstUnused(1),
    next: [nextIndex(account, 0, scripts), nextIndex(account, 1, scripts)],
    ...missing,
  };
}

function describe(account: BitcoinAccount, tx: BitcoinTx, tip: number): BitcoinActivity {
  const own = (output: { script: string }) => account.own(output.script);
  const spent = tx.inputs.reduce((sum, { previous }) => (previous && own(previous) ? sum + previous.value : sum), 0n);
  const received = tx.outputs.reduce((sum, output) => (own(output) ? sum + output.value : sum), 0n);
  const others = tx.outputs.filter((output) => !own(output) && output.value > 0n);
  const status = {
    txid: tx.txid,
    confirmations: tx.block ? Math.max(1, tip - tx.block.height + 1) : 0,
    ...(tx.block ? { height: tx.block.height, time: tx.block.time } : {}),
  };
  if (received >= spent) return { ...status, direction: "in", amount: received - spent, recipients: [] };
  // With inputs of others in it, only the net loss is known to be this wallet's.
  const alone = tx.inputs.every(({ previous }) => previous && own(previous));
  const paid = alone ? { fee: tx.fee } : {};
  if (others.length === 0) return { ...status, ...paid, direction: "self", amount: received, recipients: [] };
  return {
    ...status,
    ...paid,
    direction: "out",
    amount: alone ? spent - received - tx.fee : spent - received,
    recipients: others.flatMap(({ address }) => (address ? [address] : [])),
  };
}

function newestFirst(a: BitcoinActivity, b: BitcoinActivity): number {
  return (b.height ?? Number.MAX_SAFE_INTEGER) - (a.height ?? Number.MAX_SAFE_INTEGER);
}
