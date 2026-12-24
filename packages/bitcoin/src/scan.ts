import type { BitcoinAccount, BitcoinAddress, BitcoinKeychain, WatchedBitcoinAddress } from "./account.js";
import { BitcoinError } from "./errors.js";
import type { BitcoinSource, BitcoinTx } from "./esplora.js";

/** BIP-44: a wallet stops looking after this many unused addresses in a row. */
export const ADDRESS_GAP = 20;
/** Confirmations after which a transaction is not read again unless its address changes. */
const SETTLED_CONFIRMATIONS = 6;
/** Mined coins cannot be spent for this many blocks. */
const COINBASE_MATURITY = 100;
const PARALLEL_REQUESTS = 8;
const READ_ATTEMPTS = 3;
/**
 * Unused addresses that a `recent` scan looks at beyond the last used one on each chain. `issuable` in a snapshot
 * says which addresses to give out.
 */
export const RECENT_ADDRESS_GAP = 3;
/** Old addresses without coins that each `recent` scan looks at as well, in turn: someone may pay one again. */
const REVISITED_ADDRESSES = 8;

export interface BitcoinCoin {
  readonly txid: string;
  readonly vout: number;
  readonly value: bigint;
  readonly owner: BitcoinAddress;
  /** Missing while unconfirmed. */
  readonly height?: number;
}

/** A coin on a watched address. `prepareBitcoinPayment` does not use it. */
export interface WatchedBitcoinCoin extends Omit<BitcoinCoin, "owner"> {
  readonly owner: WatchedBitcoinAddress;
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
  /** Everything the wallet holds or is about to receive, on watched addresses too. */
  readonly total: bigint;
  /** What the account can spend now: confirmed coins and the wallet's own unconfirmed change. */
  readonly spendable: bigint;
  /** Unconfirmed payments from others. */
  readonly incoming: bigint;
  /** The coins that make up `spendable`. */
  readonly coins: readonly BitcoinCoin[];
  /** The same for watched addresses. */
  readonly watchedCoins: readonly WatchedBitcoinCoin[];
  /** Watched addresses that were ever paid, by script (hex). */
  readonly watchedUsed: ReadonlySet<string>;
  /** Newest first. */
  readonly activity: readonly BitcoinActivity[];
  readonly transactions: ReadonlyMap<string, BitcoinTx>;
  /** The next address nobody has paid yet. After many unconfirmed payments, the last one that is safe to give out. */
  readonly receive: BitcoinAddress;
  readonly change: BitcoinAddress;
  /** How far receiving, change and watched addresses are used. Save it for `resume`. */
  readonly next: readonly number[];
  /**
   * How many receiving, change and watched addresses may be given out, from the first. Scans read them all, and a
   * recovery finds them even if every payment that is not settled disappears.
   */
  readonly issuable: readonly number[];
  /** IDs of `pending` transactions that the server does not list. Broadcast those again. */
  readonly unlisted: readonly string[];
  /** IDs of `pending` transactions that can no longer confirm: a confirmed one spent the same coins. */
  readonly replaced: readonly string[];
}

/** A transaction this wallet submitted, which the server may not list yet. */
export interface PendingBitcoinTx {
  readonly tx: BitcoinTx;
  /**
   * The transactions whose fee this one raises. They count as gone even while the server still lists one, unless
   * this one can no longer confirm. Pass those that this wallet submitted as `pending`, too: one may still win.
   */
  readonly replaces?: readonly string[];
}

export interface BitcoinScanOptions {
  /**
   * `full` looks at every address up to the gap limit. `recent`, for frequent refreshes, looks at the
   * addresses that hold coins, were used lately, were skipped or come next, and takes turns with the rest. The first scan is full unless `resume` is given.
   * `extend` goes on up to the gap limit without reading an address twice that comes before a used one, also
   * after a scan that failed. It is for the recovery of an account, whose watched addresses may have to be added bit by bit. What it read in an earlier
   * attempt may be out of date by then, so a `full` scan has to follow such a recovery before it counts as complete.
   */
  readonly depth?: "full" | "recent" | "extend";
  /**
   * `next` from an earlier full scan of this account. A first `recent` scan then reads the used addresses and a few
   * more, not the whole gap. It misses payments to addresses further on, so still scan in full now and then.
   */
  readonly resume?: readonly number[];
  /** Oldest first. */
  readonly pending?: readonly PendingBitcoinTx[];
  readonly signal?: AbortSignal;
}

interface ScriptState {
  readonly fingerprint: string;
  readonly used: boolean;
  /** The height of the chain when this was read. */
  readonly tip: number;
  readonly transactions: readonly BitcoinTx[];
}

/** Runs `run` for every item, a few at a time, and returns the results in order. Ends once no call is running. */
async function inParallel<T, R>(items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await allDone(Array.from({ length: Math.min(PARALLEL_REQUESTS, items.length) }, worker));
  return results;
}

/** Like `Promise.all`, but a failure is reported only when the others have ended, too. */
async function allDone(running: readonly Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(running)).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** Reads an account's coins and history, and re-reads only what changed since the last scan. */
export class BitcoinScanner {
  private scripts = new Map<string, ScriptState>();
  private complete = false;
  /** Where the turn of the old addresses is. */
  private revisited = 0;

  constructor(
    private readonly account: BitcoinAccount,
    private readonly source: BitcoinSource,
  ) {}

  async scan(options: BitcoinScanOptions = {}): Promise<BitcoinSnapshot> {
    // The first failure ends the scan's other requests.
    const failure = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, failure.signal]) : failure.signal;
    let cause: unknown;
    const extend = options.depth === "extend";
    // Otherwise nothing is kept from a scan that fails part way through.
    const scripts = extend ? this.scripts : new Map(this.scripts);
    // What an earlier attempt read up to the last used address. After it, someone may have paid an address since.
    const passed = new Set(
      extend ? this.chains().flatMap((chain) => upTo(chain, nextIndex(chain, scripts))).map(({ scriptHash }) => scriptHash) : [],
    );
    let revisited = this.revisited;
    const tip = await this.source.tipHeight(signal);
    const checked = new Set<string>();
    const load = async (address: { readonly scriptHash: string }): Promise<boolean> => {
      if (signal.aborted) throw new BitcoinError("cancelled");
      checked.add(address.scriptHash);
      const earlier = scripts.get(address.scriptHash);
      if (extend && earlier && (earlier.used || passed.has(address.scriptHash))) return earlier.used;
      let stats = await this.source.scriptStats(address.scriptHash, signal);
      const known = scripts.get(address.scriptHash);
      const used = stats.confirmed + stats.unconfirmed > 0;
      if (known?.fingerprint !== stats.fingerprint || !isSettled(known)) {
        let transactions: BitcoinTx[] = [];
        for (let attempt = 1; used; attempt += 1) {
          try {
            transactions = await this.source.scriptTransactions(address.scriptHash, stats, signal);
            break;
          } catch (error) {
            // Something may have changed between the two answers.
            if (attempt === READ_ATTEMPTS || !(error instanceof BitcoinError && error.code === "invalid_response")) throw error;
            stats = await this.source.scriptStats(address.scriptHash, signal);
          }
        }
        scripts.set(address.scriptHash, { fingerprint: stats.fingerprint, used, tip, transactions });
      }
      return used;
    };
    const read = async (address: { readonly scriptHash: string }): Promise<boolean> => {
      try {
        return await load(address);
      } catch (error) {
        cause ??= error;
        failure.abort();
        throw error;
      }
    };

    try {
      if (this.complete && options.depth === "recent") {
        const old = this.nextToRevisit(scripts);
        await inParallel(old, read);
        revisited += old.length;
        // What is found may move the end of a chain, and the addresses after it are given out next.
        for (;;) {
          const unread = this.recentAddresses(scripts).filter(({ scriptHash }) => !checked.has(scriptHash));
          if (unread.length === 0) break;
          await inParallel(unread, read);
        }
      } else {
        const known = options.depth === "recent" ? options.resume : undefined;
        const gap = known ? RECENT_ADDRESS_GAP : ADDRESS_GAP;
        await allDone(this.chains().map((chain, index) => readChain(chain, read, gap, known?.[index])));
      }
    } catch (error) {
      throw cause ?? error;
    }

    const snapshot = summarize(this.account, this.chains(), scripts, options.pending ?? [], tip);
    this.scripts = scripts;
    this.revisited = revisited;
    this.complete = true;
    return snapshot;
  }

  /** Receiving, change and watched addresses. */
  private chains(): readonly AddressChain[] {
    const watched = this.account.watchList;
    return [(index) => this.account.address(0, index), (index) => this.account.address(1, index), (index) => watched[index]];
  }

  /** Some of the used addresses that `recentAddresses` leaves out. */
  private nextToRevisit(scripts: ReadonlyMap<string, ScriptState>): ScannedAddress[] {
    const recent = new Set(this.recentAddresses(scripts));
    const old = this.chains().flatMap((chain) => upTo(chain, nextIndex(chain, scripts))).filter((address) => !recent.has(address));
    return Array.from({ length: Math.min(REVISITED_ADDRESSES, old.length) }, (_, index) => old[(this.revisited + index) % old.length]!);
  }

  private recentAddresses(scripts: ReadonlyMap<string, ScriptState>): ScannedAddress[] {
    const coins = coinsOf(this.account, transactionsOf(scripts), 0);
    const holding = new Set([...coins.own, ...coins.watched].map((coin) => coin.owner.scriptHash));
    return this.chains().flatMap((chain) => {
      const next = nextIndex(chain, scripts);
      return Array.from({ length: next + RECENT_ADDRESS_GAP }, (_, index) => chain(index)).filter(
        (address, index): address is ScannedAddress => {
          if (!address || index >= next - 3) return !!address;
          const state = scripts.get(address.scriptHash);
          // One that was skipped may still have been given to someone.
          return !state?.used || holding.has(address.scriptHash) || !isSettled(state);
        },
      );
    });
  }
}

type ScannedAddress = BitcoinAddress | WatchedBitcoinAddress;
/** The address at an index. Only the watched ones end. */
type AddressChain = (index: number) => ScannedAddress | undefined;

function upTo(chain: AddressChain, count: number): ScannedAddress[] {
  return Array.from({ length: count }, (_, index) => chain(index)).filter((address) => !!address);
}

/** Reads a chain until `gap` addresses in a row, all of them at `known` or later, are unused. */
async function readChain(
  chain: AddressChain,
  read: (address: ScannedAddress) => Promise<boolean>,
  gap: number,
  known = 0,
): Promise<void> {
  let end = known + gap;
  for (let start = 0; start < end; ) {
    const batch = Array.from({ length: end - start }, (_, offset) => chain(start + offset)).filter((address) => !!address);
    const used = await inParallel(batch, read);
    const last = used.lastIndexOf(true);
    const found = start + last + 1;
    start = end;
    if (last >= 0) end = Math.max(end, found + gap);
  }
}

/**
 * Whether no reorganization of the chain is expected to change what is known. The transactions have to have been seen
 * that deep: one read earlier may have left its block since.
 */
function isSettled(state: ScriptState | undefined): boolean {
  return !!state?.transactions.every((tx) => isDeep(tx, state.tip));
}

const isDeep = ({ block }: BitcoinTx, tip: number) => !!block && tip - block.height + 1 >= SETTLED_CONFIRMATIONS;

function nextIndex(chain: AddressChain, scripts: ReadonlyMap<string, ScriptState>, counts = (state: ScriptState) => state.used): number {
  let next = 0;
  for (let index = 0; index < next + ADDRESS_GAP; index += 1) {
    const address = chain(index);
    const state = address && scripts.get(address.scriptHash);
    if (state && counts(state)) next = index + 1;
  }
  return next;
}

/** How many addresses of a chain can be given out without a later scan, or a recovery from nothing, missing them. */
function issuableOf(chain: AddressChain, scripts: ReadonlyMap<string, ScriptState>): number {
  // Payments that are not settled may disappear, and a recovery then finds a longer gap.
  const lasting = nextIndex(chain, scripts, ({ transactions, tip }) => transactions.some((tx) => isDeep(tx, tip)));
  const end = Math.min(nextIndex(chain, scripts) + RECENT_ADDRESS_GAP, lasting + ADDRESS_GAP);
  let index = 0;
  for (let address = chain(0); index < end && address && scripts.has(address.scriptHash); address = chain(index)) index += 1;
  return index;
}

function transactionsOf(scripts: ReadonlyMap<string, ScriptState>): Map<string, BitcoinTx> {
  const all = new Map<string, BitcoinTx>();
  for (const { transactions } of scripts.values()) {
    for (const tx of transactions) if (!all.get(tx.txid)?.block) all.set(tx.txid, tx);
  }
  return all;
}

const outpoint = (txid: string, vout: number) => `${txid}:${vout}`;

/** The wallet's unspent outputs among `transactions`. */
function coinsOf(account: BitcoinAccount, transactions: ReadonlyMap<string, BitcoinTx>, tip: number) {
  const spent = new Set<string>();
  for (const tx of transactions.values()) for (const input of tx.inputs) spent.add(outpoint(input.txid, input.vout));
  const coins = { own: [] as BitcoinCoin[], watched: [] as WatchedBitcoinCoin[] };
  for (const tx of transactions.values()) {
    const coinbase = tx.inputs.some((input) => !input.previous);
    if (coinbase && (!tx.block || tip - tx.block.height + 1 < COINBASE_MATURITY)) continue;
    tx.outputs.forEach((output, vout) => {
      if (spent.has(outpoint(tx.txid, vout))) return;
      const coin = { txid: tx.txid, vout, value: output.value, ...(tx.block ? { height: tx.block.height } : {}) };
      const owner = account.own(output.script);
      const watched = account.watching(output.script);
      if (owner) coins.own.push({ ...coin, owner });
      else if (watched) coins.watched.push({ ...coin, owner: watched });
    });
  }
  return coins;
}

/**
 * Decides which of the listed and the submitted transactions count. Of those that spend the same coin only one can
 * confirm, and a server may list two of them: addresses are read one after the other, and not from the same node.
 *
 * A confirmed one wins, then a fee bump over what it replaces, then what the server lists (the higher fee first, as
 * replacements must pay more), then the rest. What was built on a loser is out as well, and so is a submitted one that
 * spends the wallet's own output of a transaction nobody knows.
 */
function reconcile(account: BitcoinAccount, listed: ReadonlyMap<string, BitcoinTx>, pending: readonly PendingBitcoinTx[]) {
  const missing = pending.filter(({ tx }) => !listed.has(tx.txid));
  const bumps = missing.filter(({ replaces }) => replaces?.length).reverse();
  const others = missing.filter(({ replaces }) => !replaces?.length);
  const candidates = new Map([...listed, ...missing.map(({ tx }) => [tx.txid, tx] as const)]);
  const byFee = (a: BitcoinTx, b: BitcoinTx) => (a.fee === b.fee ? 0 : a.fee > b.fee ? -1 : 1);
  const unconfirmed = [...listed.values()].filter((tx) => !tx.block).sort(byFee);

  const transactions = new Map<string, BitcoinTx>();
  const spentBy = new Map<string, BitcoinTx>();
  /** `dead` can never confirm. `beaten` lost to a transaction that is not confirmed either. */
  const results = new Map<string, "counts" | "beaten" | "dead">();
  const judge = (tx: BitcoinTx): "counts" | "beaten" | "dead" => {
    const known = results.get(tx.txid);
    if (known) return known;
    // Until it is decided. Only a server that invents transactions could make them build on each other.
    results.set(tx.txid, "beaten");
    const against = tx.block ? [] : tx.inputs.flatMap(({ txid, previous }) => {
      const parent = candidates.get(txid);
      if (parent) return [judge(parent)];
      return !listed.has(tx.txid) && previous && account.holds(previous.script) ? ["beaten" as const] : [];
    });
    // Mining rewards spend nothing, so they never compete.
    const inputs = tx.inputs.filter(({ previous }) => previous);
    for (const input of inputs) {
      const rival = spentBy.get(outpoint(input.txid, input.vout));
      if (rival) against.push(rival.block ? "dead" : "beaten");
    }
    const result = against.includes("dead") ? "dead" : against.includes("beaten") ? "beaten" : "counts";
    results.set(tx.txid, result);
    if (result === "counts") {
      transactions.set(tx.txid, tx);
      for (const input of inputs) spentBy.set(outpoint(input.txid, input.vout), tx);
    }
    return result;
  };
  for (const tx of listed.values()) if (tx.block) judge(tx);
  for (const { tx } of bumps) judge(tx);
  for (const tx of unconfirmed) judge(tx);
  for (const { tx } of others) judge(tx);

  const superseded = new Set(pending.filter(({ tx }) => transactions.has(tx.txid)).flatMap(({ replaces = [] }) => replaces));
  const unlisted = missing.map(({ tx }) => tx.txid).filter((txid) => results.get(txid) !== "dead" && !superseded.has(txid));
  const replaced = missing.map(({ tx }) => tx.txid).filter((txid) => results.get(txid) === "dead");
  return { transactions, unlisted, replaced };
}

function summarize(
  account: BitcoinAccount,
  chains: readonly AddressChain[],
  scripts: ReadonlyMap<string, ScriptState>,
  pending: readonly PendingBitcoinTx[],
  tip: number,
): BitcoinSnapshot {
  const { transactions, ...missing } = reconcile(account, transactionsOf(scripts), pending);

  const coins = coinsOf(account, transactions, tip);
  // Unconfirmed coins count as the wallet's own only if everything they descend from is, too, down to a block.
  const origins = new Map<string, boolean>();
  const fromHere = (txid: string): boolean => {
    const known = origins.get(txid);
    if (known !== undefined) return known;
    origins.set(txid, false);
    const tx = transactions.get(txid);
    const own = !!tx && (!!tx.block || tx.inputs.every(({ txid: parent, previous }) => previous && account.holds(previous.script) && fromHere(parent)));
    origins.set(txid, own);
    return own;
  };
  const ready = (coin: Omit<BitcoinCoin, "owner">) => coin.height !== undefined || fromHere(coin.txid);
  const spendableCoins = coins.own.filter(ready);
  const watchedCoins = coins.watched.filter(ready);
  const sum = (rows: readonly Omit<BitcoinCoin, "owner">[]) => rows.reduce((total, coin) => total + coin.value, 0n);
  const total = sum(coins.own) + sum(coins.watched);
  const spendable = sum(spendableCoins);

  const next = chains.map((chain) => nextIndex(chain, scripts));
  const issuable = chains.map((chain) => issuableOf(chain, scripts));
  const firstUnused = (chain: BitcoinKeychain) => {
    let index = next[chain]!;
    // Pending payments use up addresses that the server has not seen yet.
    for (const tx of transactions.values()) {
      for (const output of tx.outputs) {
        const owner = account.own(output.script);
        if (owner?.chain === chain) index = Math.max(index, owner.index + 1);
      }
    }
    // An address that was used already is better than one that a recovery may miss.
    return account.address(chain, Math.max(0, Math.min(index, issuable[chain]! - 1)));
  };

  return {
    tip,
    total,
    spendable,
    incoming: total - spendable - sum(watchedCoins),
    coins: spendableCoins,
    watchedCoins,
    watchedUsed: new Set(
      [...transactions.values()].flatMap((tx) => tx.outputs.flatMap(({ script }) => (account.watching(script) ? [script] : []))),
    ),
    activity: [...transactions.values()].map((tx) => describe(account, tx, tip)).sort(newestFirst),
    transactions,
    receive: firstUnused(0),
    change: firstUnused(1),
    next,
    issuable,
    ...missing,
  };
}

function describe(account: BitcoinAccount, tx: BitcoinTx, tip: number): BitcoinActivity {
  const own = (output: { script: string }) => account.holds(output.script);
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
