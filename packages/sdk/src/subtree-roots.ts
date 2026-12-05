import { abortable } from "./abort";

/** One `GetSubtreeRoots` page: at most {@link SUBTREE_ROOTS_PAGE} roots from shard `at`. */
export type SubtreeRootPage = (at: number) => Promise<Array<{ completingHeight: number; rootHash: string }>>;

/** Zaino spends up to a second per subtree root; 32 keeps roundtrips low on OHTTP while avoiding timeout. */
export const SUBTREE_ROOTS_PAGE = 32;
const SUBTREE_ROOTS_AHEAD = 4;
const RETRY_MS = 500;

export type SubtreeRoots = {
  roots: Array<{ completingHeight: number; rootHash: string }>;
  /** A page failed twice. `roots` is the contiguous prefix already fetched. */
  failed: boolean;
};

/** How long a successful subtree-root poll suppresses another one. */
export const SUBTREE_ROOTS_POLL_INTERVAL_MS = 6 * 60 * 60_000;
/**
 * After a failed poll has already been retried, wait this long before paying
 * the per-pool deadline again. The first failure stays immediately retryable.
 */
export const SUBTREE_ROOTS_RETRY_MS = 5 * 60_000;

/** First shard index a pool would request. The birthday frontier can move it. */
export type SubtreeStarts = { sapling: number; orchard: number; ironwood: number };

export type RootsPoll = {
  at: number;
  retryAt?: number;
  /**
   * First shard of the page that failed, per pool. A later start past that
   * page is a different request. The cursor after a saved prefix is not.
   */
  failedStarts?: Partial<SubtreeStarts>;
};

/** True when this sync should skip the subtree-root poll. */
export function rootsPollIsFresh(poll: RootsPoll | null | undefined, now: number): boolean {
  if (!poll) return false;
  if (poll.retryAt != null) return now < poll.retryAt;
  return now - poll.at < SUBTREE_ROOTS_POLL_INTERVAL_MS;
}

/** A success starts the long poll. A repeated failure starts the short backoff. */
export function nextRootsPoll(
  previous: RootsPoll | null | undefined,
  failed: boolean,
  now: number,
  failedStarts?: Partial<SubtreeStarts>,
): RootsPoll {
  if (!failed) return { at: now };
  const starts = failedStarts ?? previous?.failedStarts;
  if (previous?.retryAt != null) {
    return starts
      ? { at: 0, retryAt: now + SUBTREE_ROOTS_RETRY_MS, failedStarts: starts }
      : { at: 0, retryAt: now + SUBTREE_ROOTS_RETRY_MS };
  }
  return starts ? { at: 0, retryAt: 0, failedStarts: starts } : { at: 0, retryAt: 0 };
}

/**
 * `done` skips the poll. `frontier` still fetches a missing birthday tree but
 * does not pay the root deadline again. `roots` fetches both.
 *
 * Pass `starts` from after the birthday frontier. A backoff covers the page
 * that failed. A pool is fetched only when its new start skips that page.
 */
export function planSubtreeRoots(
  treesReady: boolean,
  poll: RootsPoll | null | undefined,
  now: number,
  starts?: SubtreeStarts | null,
  protos?: readonly ("sapling" | "orchard" | "ironwood")[],
): "done" | "frontier" | "roots" {
  if (!rootsPollIsFresh(poll, now)) return "roots";
  if (poll?.retryAt != null && poll.failedStarts && starts) {
    const watched = protos ?? (["sapling", "orchard", "ironwood"] as const);
    const failedAt = poll.failedStarts;
    if (watched.some((proto) => {
      const page = failedAt[proto];
      return page != null && starts[proto] > page;
    })) return "roots";
  }
  return treesReady ? "done" : "frontier";
}

/**
 * Contiguous roots from shard `start`: first one page, then, once the server
 * shows it honors the page limit, several pages in flight. Stops at the first
 * short page, since the open tip shard has no root. A page that fails twice
 * keeps the prefix already fetched and reports `failed`, so a caller can apply
 * that prefix without treating the poll as finished. Shards past the failure
 * are hashed from leaves.
 */
export async function fetchSubtreeRoots(
  page: SubtreeRootPage,
  start: number,
  signal?: AbortSignal,
): Promise<SubtreeRoots> {
  const fetchPage = async (at: number) => {
    try {
      return await abortable(signal, () => page(at));
    } catch {
      signal?.throwIfAborted();
      await abortable(signal, () => new Promise((resolve) => setTimeout(resolve, RETRY_MS)));
      signal?.throwIfAborted();
      return abortable(signal, () => page(at));
    }
  };
  const roots: Array<{ completingHeight: number; rootHash: string }> = [];
  const inflight: Array<ReturnType<typeof fetchPage>> = [];
  let next = start;
  let failed = false;
  const launch = () => {
    const pending = fetchPage(next);
    pending.catch(() => undefined);
    inflight.push(pending);
    next += SUBTREE_ROOTS_PAGE;
  };
  launch();
  while (inflight.length) {
    let got: Array<{ completingHeight: number; rootHash: string }>;
    try {
      got = await inflight.shift()!;
    } catch {
      signal?.throwIfAborted();
      failed = true;
      break;
    }
    roots.push(...got);
    // A pipe without maxEntries answers the first page with every root.
    if (got.length !== SUBTREE_ROOTS_PAGE) break;
    while (inflight.length < SUBTREE_ROOTS_AHEAD) launch();
  }
  return { roots, failed };
}
