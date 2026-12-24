import { WalletError } from "@z-stack/core";
import { abortable } from "./abort";
import type { BlockTransport } from "./lwd";
import type { ScanSession } from "./scan-host";

/** Every wallet reads the same block ranges, so a range says nothing about its owner. */
const PQ_GRID = 1000;

/**
 * Read PQ inputs and outputs up to the wallet's scanned tip, resuming where the last
 * read stopped. The engine matches the commitment locally and checks every block
 * against the scanned chain. Throws unless the read is complete: the caller must show
 * an unknown balance then, never zero, and never ask a server about the address.
 */
export async function readPqBlocks({ source, transport, commitmentHex, signal, assertCurrent, checkpoint }: {
  source: ScanSession;
  transport: BlockTransport;
  commitmentHex: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  checkpoint: () => Promise<void>;
}): Promise<void> {
  if (!source.pqWatch || !source.applyPqBlocks || !source.pqCoins) {
    throw new WalletError("unknown", "this wasm build has no PQ transparent support");
  }
  const current = () => { signal.throwIfAborted(); assertCurrent(); };
  let next = await source.pqWatch(commitmentHex);
  current();
  let unsaved = 0;
  try {
    // A sync may move the tip meanwhile, so read it again before every range.
    while (next <= await source.scannedHeight()) {
      current();
      if (!transport.pqBlocks) throw new Error("pq_unavailable: this connection does not serve post-quantum block data");
      const end = Math.min(await source.scannedHeight(), Math.floor(next / PQ_GRID) * PQ_GRID + PQ_GRID - 1);
      const start = next;
      const blob = await abortable(signal, () => transport.pqBlocks!(start, end, signal));
      current();
      next = await source.applyPqBlocks(blob);
      current();
      if (next !== end + 1) throw new Error("incomplete post-quantum block range");
      if (++unsaved === 10) { await checkpoint(); unsaved = 0; current(); }
    }
  } catch (error) {
    current();
    if (error instanceof WalletError && error.code !== "transport") throw error;
    throw new WalletError("sync_required", `pq_incomplete: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  if (unsaved) await checkpoint();
  current();
}
