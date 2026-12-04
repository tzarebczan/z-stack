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
