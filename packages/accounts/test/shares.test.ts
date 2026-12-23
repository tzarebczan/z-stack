import assert from "node:assert/strict";
import { test } from "node:test";
import { combine } from "shamir-secret-sharing";
import { combineShares, extendShares, secretTag, shareX, splitSecret } from "../src/index.ts";

const subsets = <T>(items: readonly T[], size: number): T[][] =>
  size === 0 ? [[]] : items.flatMap((item, i) => subsets(items.slice(i + 1), size - 1).map((rest) => [item, ...rest]));
const secret = (length: 16 | 32) => crypto.getRandomValues(new Uint8Array(length));
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

test("any threshold-sized subset opens the wallet, for 12- and 24-word secrets", async () => {
  for (const length of [16, 32] as const) {
    for (const [threshold, count] of [[2, 3], [3, 5], [4, 8]] as const) {
      const s = secret(length);
      const shares = await splitSecret(s, { threshold, count });
      assert.equal(shares.length, count);
      for (const set of subsets(shares, threshold)) assert.deepEqual(await combineShares(set, secretTag(s)), s);
    }
  }
});

test("too few shares, or a share from another wallet, is refused instead of opening a wrong wallet", async () => {
  const s = secret(32);
  const shares = await splitSecret(s, { threshold: 3, count: 5 });
  await assert.rejects(combineShares(shares.slice(0, 2), secretTag(s)), code("wrong-shares"));
  const other = await splitSecret(secret(32), { threshold: 3, count: 5 });
  // Pick a foreign share whose x-coordinate does not randomly collide with shares[0..1],
  // otherwise combineShares rejects with "invalid-shares" ("The same share was given twice").
  const usedX = new Set([shareX(shares[0]!), shareX(shares[1]!)]);
  const foreign = other.find((share) => !usedX.has(shareX(share)))!;
  await assert.rejects(combineShares([shares[0]!, shares[1]!, foreign], secretTag(s)), code("wrong-shares"));
  await assert.rejects(combineShares([shares[0]!, shares[0]!], secretTag(s)), code("invalid-shares"));
});

test("only 16- or 32-byte secrets and 2 ≤ k ≤ n ≤ 8 are accepted", async () => {
  await assert.rejects(splitSecret(new Uint8Array(20), { threshold: 2, count: 3 }), code("invalid-secret"));
  await assert.rejects(splitSecret(secret(32), { threshold: 1, count: 3 }), code("invalid-policy"));
  await assert.rejects(splitSecret(secret(32), { threshold: 3, count: 2 }), code("invalid-policy"));
  await assert.rejects(splitSecret(secret(32), { threshold: 2, count: 9 }), code("invalid-policy"));
});

test("an extended share at an existing x equals the library's share there (same field, same polynomial)", async () => {
  for (const [threshold, count] of [[2, 3], [3, 4], [5, 6]] as const) {
    const s = secret(32);
    const shares = await splitSecret(s, { threshold, count });
    const last = shares[count - 1]!;
    const rebuilt = await extendShares(shares.slice(0, threshold), secretTag(s), shareX(last));
    // shareX(last) is unused among the first `threshold` shares, so this computes the point the library already made.
    assert.deepEqual(rebuilt, last);
  }
});

test("adding a holder leaves every existing share, including the recovery words, valid", async () => {
  const s = secret(32);
  const tag = secretTag(s);
  const [device, server, paper] = await splitSecret(s, { threshold: 2, count: 3 });
  const laptop = await extendShares([server!, paper!], tag);
  assert.ok(![device, server, paper].some((share) => shareX(share!) === shareX(laptop)));
  for (const other of [device!, server!, paper!]) {
    assert.deepEqual(await combineShares([laptop, other], tag), s);
    assert.deepEqual(await combine([laptop, other]), s);
  }
});

test("extending from too few shares is refused", async () => {
  const s = secret(16);
  const shares = await splitSecret(s, { threshold: 3, count: 3 });
  await assert.rejects(extendShares(shares.slice(0, 2), secretTag(s)), code("wrong-shares"));
  await assert.rejects(extendShares(shares, secretTag(s), shareX(shares[0]!)), code("invalid-shares"));
});
