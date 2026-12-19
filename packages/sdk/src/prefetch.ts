/**
 * Sliding-window compact-block fetch.
 *
 * `prefetch` is unresolved HTTP calls only. Finished blobs waiting for
 * sequential apply must not occupy a fetch slot — otherwise the first wave
 * completes, the queue looks "full", and the next GetBlockRange starts
 * one-at-a-time after each apply.
 */

import { COMPACT_PREFETCH_MAX_BYTES, COMPACT_RANGE_MAX_BYTES, COMPACT_RANGE_WORKING_BYTES } from "./transport-bounds";

export type PrefetchedRange = {
  start: number;
  end: number;
  blob: Uint8Array;
};

export type BlockPrefetch = {
  next(): Promise<PrefetchedRange | null>;
  inFlight(): number;
  buffered(): number;
  dispose(): void;
};

export type BlockPrefetchOpts = {
  start: number;
  tip: number;
  batch: number;
  prefetch: number;
  /** Total reserved ranges (in flight + buffered). Default 2× prefetch. */
  buffer?: number;
  /** Aggregate byte reservation. Defaults to the 256 MiB transport cap. */
  maxReservedBytes?: number;
  /** Optional height grid alignment (e.g. 500 for Private Cloud) so batches end on grid boundaries. */
  alignGrid?: number;
  fetch: (start: number, end: number, signal: AbortSignal) => Promise<Uint8Array>;
  /**
   * True when a failed range was refused only because its response was too
   * large. Such a range is split in half and each half is fetched on its own,
   * and later ranges use the smaller size. Any other failure still ends the scan.
   */
  splitOnError?: (error: unknown) => boolean;
  signal?: AbortSignal;
  cancelled?: () => boolean;
};

export function createBlockPrefetch(opts: BlockPrefetchOpts): BlockPrefetch {
  for (const [name, value] of Object.entries({ start: opts.start, tip: opts.tip, batch: opts.batch, prefetch: opts.prefetch, buffer: opts.buffer ?? opts.prefetch * 2 })) {
    if (!Number.isSafeInteger(value) || value < (name === "start" || name === "tip" ? 0 : 1)) {
      throw new Error(`invalid prefetch ${name}: ${value}`);
    }
  }
  const prefetch = Math.max(1, Math.floor(opts.prefetch));
  const buffer = Math.max(prefetch, Math.floor(opts.buffer ?? prefetch * 2));
  const alignGrid = opts.alignGrid && Number.isSafeInteger(opts.alignGrid) && opts.alignGrid > 1
    ? opts.alignGrid
    : 0;
  const maxReservedBytes = opts.maxReservedBytes ?? COMPACT_PREFETCH_MAX_BYTES;
  if (!Number.isSafeInteger(maxReservedBytes) || maxReservedBytes < COMPACT_RANGE_WORKING_BYTES) {
    throw new Error(`invalid prefetch maxReservedBytes: ${opts.maxReservedBytes}`);
  }
  const cancelled = opts.cancelled ?? (() => false);
  let nextFetch = opts.start;
  // Ranges waiting to be refetched after a size-limit split, in height order.
  const pending: Array<{ start: number; end: number }> = [];
  // Dense chain regions can exceed the byte cap at the configured batch size.
  let batchLimit = Math.floor(opts.batch);
  let nextApply = opts.start;
  let inFlight = 0;
  let live = true;
  let fail: unknown;
  let failed = false;
  const controller = new AbortController();
  const ready = new Map<number, PrefetchedRange>();
  let readyBytes = 0;
  let yieldedBytes = 0;
  const releases = new Set<() => void>();
  const retainedBytes = (blob: Uint8Array) => Math.max(blob.byteLength, blob.buffer.byteLength);
  const reservedBytes = () => readyBytes + yieldedBytes + inFlight * COMPACT_RANGE_WORKING_BYTES;
  const clearBuffered = () => { ready.clear(); readyBytes = 0; yieldedBytes = 0; };
  const releaseRequests = () => { for (const release of [...releases]) release(); };
  const listeners = new Set<() => void>();

  const notify = () => {
    for (const l of [...listeners]) l();
  };

  const waitUntil = (pred: () => boolean): Promise<void> => {
    if (pred()) return Promise.resolve();
    return new Promise((resolve) => {
      const l = () => {
        if (!pred()) return;
        listeners.delete(l);
        resolve();
      };
      listeners.add(l);
      if (pred()) {
        listeners.delete(l);
        resolve();
      }
    });
  };

  const dispose = () => {
    if (!live) return;
    live = false;
    controller.abort();
    clearBuffered();
    releaseRequests();
    opts.signal?.removeEventListener("abort", dispose);
    notify();
    listeners.clear();
  };

  const launch = () => {
    if (cancelled() || opts.signal?.aborted) dispose();
    if (!live || failed) return;
    while (inFlight < prefetch && ready.size + inFlight < buffer && (pending.length > 0 || nextFetch <= opts.tip) &&
        reservedBytes() + COMPACT_RANGE_WORKING_BYTES <= maxReservedBytes) {
      let start: number;
      let end: number;
      const queued = pending.shift();
      if (queued) {
        ({ start, end } = queued);
      } else {
        start = nextFetch;
        end = Math.min(opts.tip, start + batchLimit - 1);
        if (alignGrid > 0 && end < opts.tip) {
          const aligned = end - (end % alignGrid);
          // A birthday on the last block of a page needs one singleton.
          // Skipping it would split *every* later page across two cloud reads.
          if (aligned > start || (aligned === start && batchLimit >= alignGrid)) end = aligned;
        }
        nextFetch = end + 1;
      }
      inFlight += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        inFlight -= 1;
        releases.delete(release);
      };
      releases.add(release);
      const rejectRange = (error: unknown) => {
        release();
        if (!live || failed) return;
        fail = error;
        failed = true;
        controller.abort();
        clearBuffered();
        releaseRequests();
        opts.signal?.removeEventListener("abort", dispose);
        notify();
      };
      const splitOrReject = (error: unknown) => {
        if (live && !failed && end > start && opts.splitOnError?.(error)) {
          release();
          const mid = start + Math.ceil((end - start + 1) / 2);
          pending.push({ start, end: mid - 1 }, { start: mid, end });
          pending.sort((a, b) => a.start - b.start);
          batchLimit = Math.max(1, Math.min(batchLimit, mid - start));
          launch();
          notify();
          return;
        }
        rejectRange(error);
      };
      void Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return opts.fetch(start, end, controller.signal);
      }).then(
        (blob) => {
          release();
          if (!live || failed) return;
          if (retainedBytes(blob) > COMPACT_RANGE_MAX_BYTES) {
            rejectRange(new Error("prefetch range size limit exceeded"));
            return;
          }
          readyBytes += retainedBytes(blob);
          ready.set(start, { start, end, blob });
          launch();
          notify();
        },
        splitOrReject,
      );
    }
  };

  opts.signal?.addEventListener("abort", dispose, { once: true });
  launch();

  return {
    inFlight: () => inFlight,
    buffered: () => ready.size,
    dispose,
    next: async () => {
      // The previous range remains reserved throughout the caller's apply.
      // The next next() call acknowledges that sequential consumer has finished.
      yieldedBytes = 0;
      for (;;) {
        if (!live) throw new Error("sync cancelled");
        if (cancelled()) {
          dispose();
          throw new Error("sync cancelled");
        }
        if (failed) throw fail;
        if (nextApply > opts.tip) return null;
        const job = ready.get(nextApply);
        if (job) {
          ready.delete(nextApply);
          readyBytes -= retainedBytes(job.blob);
          yieldedBytes = retainedBytes(job.blob);
          nextApply = job.end + 1;
          launch();
          return job;
        }
        if (inFlight === 0 && nextFetch > opts.tip && pending.length === 0) {
          throw new Error(`prefetch stalled at ${nextApply} (tip ${opts.tip})`);
        }
        launch();
        await waitUntil(
          () => !live || cancelled() || failed || ready.has(nextApply) || (inFlight === 0 && nextFetch > opts.tip && pending.length === 0),
        );
      }
    },
  };
}
