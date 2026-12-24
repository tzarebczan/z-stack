/** An in-memory Bitcoin chain behind Esplora's HTTP API, for tests. It holds real transactions. */
import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer/transaction.js";
import { bitcoinScriptHash } from "../src/address";
import { createEsploraSource, type BitcoinSource } from "../src/esplora";

type Block = { height: number; time: number };
interface Entry {
  tx: Transaction;
  block?: Block;
}

const raw = { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true };

export class TestChain {
  tip = 900_000;
  fees: Record<string, number> = { 1: 12.341, 6: 5, 144: 1.2, 1008: 0.4 };
  requests: string[] = [];
  /** How many confirmed transactions the server lists at a time. */
  page = 25;
  /** Replaces the answer of a request, to imitate failing servers. */
  intercept?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined;
  readonly entries = new Map<string, Entry>();
  private salt = 0;

  readonly source: BitcoinSource = createEsploraSource({
    url: "https://esplora.test/api/",
    fetch: async (input, init) => this.answer(String(input).replace("https://esplora.test/api", ""), init),
  });

  /** Pays `value` to a script from someone else's coins. */
  fund(script: string, value: bigint, confirmations = 10): string {
    const tx = new Transaction(raw);
    this.salt += 1;
    const from = hex.decode(`0014${this.salt.toString(16).padStart(40, "0")}`);
    const parent = new Transaction(raw);
    // Outputs come first: they are fixed once an input is final.
    parent.addOutput({ script: from, amount: value + 1_000n });
    parent.addInput({ txid: this.salt.toString(16).padStart(64, "f"), index: 0, finalScriptSig: Uint8Array.of(0x51) });
    this.entries.set(parent.id, { tx: parent, block: { height: 1, time: 1 } });
    tx.addOutput({ script: hex.decode(script), amount: value });
    tx.addInput({ txid: parent.id, index: 0, finalScriptSig: Uint8Array.of(0x51) });
    this.entries.set(tx.id, { tx, ...(confirmations ? { block: this.at(this.tip - confirmations + 1) } : {}) });
    return tx.id;
  }

  accept(rawHex: string): string {
    const tx = Transaction.fromRaw(hex.decode(rawHex), raw);
    for (const [txid, entry] of this.entries) {
      if (!entry.block && txid !== tx.id && this.spends(tx).some((spent) => this.spends(entry.tx).includes(spent))) {
        this.entries.delete(txid);
      }
    }
    if (!this.entries.has(tx.id)) this.entries.set(tx.id, { tx });
    return tx.id;
  }

  confirm(txid: string): void {
    this.tip += 1;
    this.entries.get(txid)!.block = this.at(this.tip);
  }

  private at(height: number): Block {
    return { height, time: 1_700_000_000 + height };
  }

  private spends(tx: Transaction): string[] {
    return Array.from({ length: tx.inputsLength }, (_, index) => {
      const input = tx.getInput(index);
      return `${hex.encode(input.txid!)}:${input.index}`;
    });
  }

  private output(txid: string, index: number) {
    const entry = this.entries.get(txid);
    if (!entry) return null;
    const { script, amount } = entry.tx.getOutput(index);
    return { scriptpubkey: hex.encode(script!), scriptpubkey_address: entry.tx.getOutputAddress(index), value: Number(amount) };
  }

  describe(txid: string) {
    const { tx, block } = this.entries.get(txid)!;
    const vin = Array.from({ length: tx.inputsLength }, (_, index) => {
      const input = tx.getInput(index);
      const id = hex.encode(input.txid!);
      return { txid: id, vout: input.index!, sequence: input.sequence, prevout: this.output(id, input.index!) };
    });
    const vout = Array.from({ length: tx.outputsLength }, (_, index) => this.output(txid, index)!);
    const total = (rows: Array<{ value: number } | null>) => rows.reduce((sum, row) => sum + (row?.value ?? 0), 0);
    return {
      txid,
      vin,
      vout,
      fee: Math.max(0, total(vin.map((input) => input.prevout)) - total(vout)),
      weight: tx.weight,
      status: block ? { confirmed: true, block_height: block.height, block_time: block.time } : { confirmed: false },
    };
  }

  private touching(scriptHash: string) {
    return [...this.entries.keys()]
      .map((txid) => this.describe(txid))
      .filter((tx) => [...tx.vout, ...tx.vin.map((input) => input.prevout)].some((out) => out && bitcoinScriptHash(hex.decode(out.scriptpubkey)) === scriptHash))
      .sort((a, b) => (b.status.block_height ?? Infinity) - (a.status.block_height ?? Infinity));
  }

  private async answer(path: string, init?: RequestInit): Promise<Response> {
    this.requests.push(path);
    const special = await this.intercept?.(path, init);
    if (special) return special;
    if (path === "/tx" && init?.method === "POST") return new Response(this.accept(String(init.body)));
    if (path === "/blocks/tip/height") return new Response(String(this.tip));
    // The status that mempool.space uses here.
    if (path === "/fee-estimates") return Response.json(this.fees, { status: 203 });
    const [, kind, id, rest, , after] = path.split("/");
    if (kind === "tx" && rest === "hex" && this.entries.has(id!)) return new Response(this.entries.get(id!)!.tx.hex);
    if (kind === "scripthash") {
      const txs = this.touching(id!);
      if (rest === "txs") {
        const confirmed = txs.filter((tx) => tx.status.confirmed);
        const start = after ? confirmed.findIndex((tx) => tx.txid === after) + 1 : 0;
        const unconfirmed = path.includes("/chain") ? [] : txs.filter((tx) => !tx.status.confirmed).slice(0, 50);
        return Response.json([...unconfirmed, ...confirmed.slice(start, start + this.page)]);
      }
      const stats = (rows: typeof txs) => ({ tx_count: rows.length, funded_txo_sum: 0, spent_txo_sum: 0 });
      return Response.json({
        chain_stats: stats(txs.filter((tx) => tx.status.confirmed)),
        mempool_stats: stats(txs.filter((tx) => !tx.status.confirmed)),
      });
    }
    return new Response("Not found", { status: 404 });
  }
}
