import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchSubtreeRoots, nextRootsPoll, planSubtreeRoots, rootsPollIsFresh, SUBTREE_ROOTS_PAGE, SUBTREE_ROOTS_POLL_INTERVAL_MS, SUBTREE_ROOTS_RETRY_MS } from "../src/subtree-roots.ts";

const root = (i: number) => ({ completingHeight: 1000 + i, rootHash: `r${i}` });

/** Server holding complete-shard roots `0..count`, like Zaino behind the pipe. */
function server(count: number, opts: { honorsLimit?: boolean; failAt?: Map<number, number> } = {}) {
  const calls: number[] = [];
  let open = 0;
  let maxOpen = 0;
  const page = async (at: number) => {
    calls.push(at);
    open++;
    maxOpen = Math.max(maxOpen, open);
    await new Promise((r) => setTimeout(r, 1));
    open--;
    const failures = opts.failAt?.get(at) ?? 0;
    if (failures > 0) {
      opts.failAt!.set(at, failures - 1);
      throw new Error("503 light server unavailable");
    }
    const end = opts.honorsLimit === false ? count : Math.min(count, at + SUBTREE_ROOTS_PAGE);
    return Array.from({ length: Math.max(0, end - at) }, (_, k) => root(at + k));
  };
  return { page, calls, maxOpen: () => maxOpen };
}

test("fetches every root from the start shard in pages, several in flight", async () => {
  const s = server(100);
  const fetched = await fetchSubtreeRoots(s.page, 37);
  assert.equal(fetched.failed, false);
  assert.deepEqual(fetched.roots, Array.from({ length: 63 }, (_, k) => root(37 + k)));
  assert.equal(s.calls[0], 37);
  assert.ok(s.maxOpen() > 1, "pages after the first overlap");
  assert.ok(s.calls.every((at) => at >= 37), "never asks for shards before the start");
});

test("a start at the tip shard costs one request", async () => {
  const s = server(40);
  assert.deepEqual(await fetchSubtreeRoots(s.page, 40), { roots: [], failed: false });
  assert.deepEqual(s.calls, [40]);
});

test("a pipe that ignores maxEntries is asked once", async () => {
  const s = server(30, { honorsLimit: false });
  const fetched = await fetchSubtreeRoots(s.page, 5);
  assert.equal(fetched.failed, false);
  assert.equal(fetched.roots.length, 25);
  assert.deepEqual(s.calls, [5]);
});

test("a transient failure is retried; a persistent one keeps the prefix", async () => {
  const retried = server(80, { failAt: new Map([[32, 1]]) });
  const recovered = await fetchSubtreeRoots(retried.page, 0);
  assert.equal(recovered.failed, false);
  assert.equal(recovered.roots.length, 80);

  const broken = server(80, { failAt: new Map([[32, 2]]) });
  const fetched = await fetchSubtreeRoots(broken.page, 0);
  assert.equal(fetched.failed, true);
  assert.deepEqual(fetched.roots, Array.from({ length: 32 }, (_, k) => root(k)), "contiguous prefix only");
});

test("cancellation propagates instead of returning a partial list", async () => {
  const controller = new AbortController();
  const page = async () => {
    controller.abort();
    throw new DOMException("aborted", "AbortError");
  };
  await assert.rejects(fetchSubtreeRoots(page, 0, controller.signal), /abort/i);
});

test("subtree pagination stops waiting for an ignored provider signal", async () => {
  const controller = new AbortController();
  let started!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const late = new Promise<Array<{ completingHeight: number; rootHash: string }>>(resolve => { release = () => resolve([root(0)]); });
  const pending = fetchSubtreeRoots(async () => { started(); return late; }, 0, controller.signal);
  const rejected = assert.rejects(pending, /subtree read cancelled/);
  await ready;
  controller.abort(new Error("subtree read cancelled"));
  try {
    await Promise.race([rejected, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("subtree read did not cancel")), 500))]);
  } finally { release(); await pending.catch(() => {}); }
});

test("a failed subtree poll retries once, then waits", () => {
  const now = 1_000_000;
  const first = nextRootsPoll(null, true, now);
  assert.equal(rootsPollIsFresh(first, now), false);
  const second = nextRootsPoll(first, true, now + 1_000);
  assert.equal(rootsPollIsFresh(second, now + 1_000), true);
  assert.equal(rootsPollIsFresh(second, now + 1_000 + SUBTREE_ROOTS_RETRY_MS), false);
  const done = nextRootsPoll(second, false, now + 10_000);
  assert.equal(rootsPollIsFresh(done, now + 10_000), true);
  assert.equal(rootsPollIsFresh(done, now + 10_000 + SUBTREE_ROOTS_POLL_INTERVAL_MS), false);
});

test("a repeated root failure waits while the birthday frontier is still missing", () => {
  const now = 1_000_000;
  const starts = { sapling: 0, orchard: 0, ironwood: 0 };
  const repeated = nextRootsPoll(nextRootsPoll(null, true, now, starts), true, now + 1_000, starts);
  assert.equal(planSubtreeRoots(false, repeated, now + 1_000, starts), "frontier");
  assert.equal(planSubtreeRoots(true, repeated, now + 1_000, starts), "done");
  assert.equal(planSubtreeRoots(false, repeated, now + 1_000 + SUBTREE_ROOTS_RETRY_MS, starts), "roots");
  const recovered = { sapling: 40, orchard: 12, ironwood: 0 };
  assert.equal(planSubtreeRoots(false, repeated, now + 1_000, recovered), "roots");
  assert.equal(planSubtreeRoots(true, repeated, now + 1_000, recovered), "roots");
  assert.equal(
    planSubtreeRoots(false, repeated, now + 1_000, { sapling: 0, orchard: 0, ironwood: 90 }, ["sapling", "orchard"]),
    "frontier",
  );
  assert.equal(nextRootsPoll(repeated, false, now + 10_000, recovered).failedStarts, undefined);
  // A saved prefix resumes at the page that failed. That cursor is still the failed request.
  const prefix = { sapling: 32, orchard: 32 };
  const afterPrefix = nextRootsPoll(nextRootsPoll(null, true, now, prefix), true, now + 1_000, prefix);
  const resumed = { sapling: 32, orchard: 32, ironwood: 0 };
  assert.equal(planSubtreeRoots(true, afterPrefix, now + 1_000, resumed), "done");
  assert.equal(planSubtreeRoots(false, afterPrefix, now + 1_000, resumed), "frontier");
  assert.equal(planSubtreeRoots(true, afterPrefix, now + 1_000, { sapling: 64, orchard: 64, ironwood: 0 }), "roots");
});
