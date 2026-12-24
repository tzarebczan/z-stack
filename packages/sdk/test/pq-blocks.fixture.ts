/** Minimal compact-block protobuf writer for PQ tests. Real blocks: test-vectors/pq-compact. */
const varint = (n: number): number[] => { const out: number[] = []; do { out.push((n % 128) + (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return out; };
const number = (field: number, value: number) => [field << 3, ...varint(value)];
const bytes = (field: number, value: ArrayLike<number>) => [(field << 3) | 2, ...varint(value.length), ...Array.from(value)];
export const unhex = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16));
const wire = (txid: string) => unhex(txid).reverse();

export type PqTx = {
  txid: string;
  spends?: Array<{ txid: string; n: number }>;
  outputs?: Array<{ value: number; commitment: string; n: number }>;
};

/** Hash of the block at `height`; `fork` picks another chain. */
const blockHash = (height: number, fork = 0) => { const h = new Uint8Array(32); new DataView(h.buffer).setUint32(0, height, true); h[31] = height ? fork : 0; return h; };

/** Length-delimited blocks start..=end of an otherwise empty chain. */
export function pqBlob(start: number, end: number, txs: Record<number, PqTx[]> = {}, fork: (height: number) => number = () => 0): Uint8Array {
  const out: number[] = [];
  for (let height = start; height <= end; height++) {
    const block = [
      ...number(2, height), ...bytes(3, blockHash(height, fork(height))), ...bytes(4, blockHash(height - 1, fork(height - 1))), ...number(5, 1),
      ...(txs[height] ?? []).flatMap((tx) => bytes(7, [
        ...number(1, 1), ...bytes(2, wire(tx.txid)),
        ...(tx.spends ?? []).flatMap((s) => bytes(10, [...bytes(1, wire(s.txid)), ...number(2, s.n)])),
        ...(tx.outputs ?? []).flatMap((o) => bytes(11, [...number(1, o.value), ...number(3, 1), ...bytes(4, unhex(o.commitment)), ...number(5, o.n)])),
      ])),
      ...bytes(8, []),
    ];
    const size = new Uint8Array(4); new DataView(size.buffer).setUint32(0, block.length);
    out.push(...size, ...block);
  }
  return Uint8Array.from(out);
}
