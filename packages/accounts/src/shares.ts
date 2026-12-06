/**
 * k-of-n shares of a wallet secret.
 *
 * `split` and `combine` come from `shamir-secret-sharing` (Privy; audited by Cure53 and Zellic).
 * A share is `y-bytes ‖ x`, one byte longer than the secret. That library has no way to add a share
 * to an existing set, so `extendShares` does Lagrange interpolation here, in the same field
 * (GF(2^8) mod x^8 + x^4 + x^3 + x + 1). Tests check every extended share against the library's `combine`.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { combine, split } from "shamir-secret-sharing";
import { AccountsError } from "./errors";

export const MAX_SHARES = 8;
const TAG_DOMAIN = new TextEncoder().encode("z-stack/accounts/tag/v1");

/** Seed entropy: 16 bytes (12 words) or 32 bytes (24 words). */
const checkSecret = (secret: Uint8Array) => {
  if (!(secret instanceof Uint8Array) || (secret.length !== 16 && secret.length !== 32)) {
    throw new AccountsError("invalid-secret", "The secret must be 16 or 32 bytes of seed entropy.");
  }
};

/**
 * Identifies a share set's secret without revealing it: the first 8 bytes of
 * SHA-256("z-stack/accounts/tag/v1" ‖ secret). Store it with the device record and on the server.
 */
export const secretTag = (secret: Uint8Array): Uint8Array => {
  checkSecret(secret);
  const input = new Uint8Array(TAG_DOMAIN.length + secret.length);
  input.set(TAG_DOMAIN);
  input.set(secret, TAG_DOMAIN.length);
  return sha256(input).slice(0, 8);
};

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

export const shareX = (share: Uint8Array): number => share[share.length - 1]!;

const checkShares = (shares: readonly Uint8Array[]) => {
  const length = shares[0]?.length;
  if (shares.length < 2 || length === undefined || (length !== 17 && length !== 33)) {
    throw new AccountsError("invalid-shares", "Give at least two shares of a 16- or 32-byte secret.");
  }
  const xs = new Set<number>();
  for (const share of shares) {
    if (!(share instanceof Uint8Array) || share.length !== length) {
      throw new AccountsError("invalid-shares", "All shares must come from the same wallet.");
    }
    const x = shareX(share);
    if (x === 0 || xs.has(x)) throw new AccountsError("invalid-shares", "The same share was given twice.");
    xs.add(x);
  }
};

export type SplitOptions = { readonly threshold: number; readonly count: number };

/** Splits `secret` into `count` shares, any `threshold` of which rebuild it. 2 ≤ threshold ≤ count ≤ 8. */
export const splitSecret = async (secret: Uint8Array, { threshold, count }: SplitOptions): Promise<Uint8Array[]> => {
  checkSecret(secret);
  if (!Number.isInteger(threshold) || !Number.isInteger(count) || threshold < 2 || count < threshold || count > MAX_SHARES) {
    throw new AccountsError("invalid-policy", `Need 2 ≤ threshold ≤ count ≤ ${MAX_SHARES}.`);
  }
  return split(secret, count, threshold);
};

/**
 * Rebuilds the secret and checks it against the set's tag.
 * Too few shares, or shares from different sets, combine into a wrong secret without error;
 * the tag is what catches that.
 */
export const combineShares = async (shares: readonly Uint8Array[], tag: Uint8Array): Promise<Uint8Array> => {
  checkShares(shares);
  const secret = await combine([...shares]);
  if (!sameBytes(secretTag(secret), tag)) {
    secret.fill(0);
    throw new AccountsError("wrong-shares", "These shares don't open this wallet. One may be from another wallet or an older set, or another share is needed.");
  }
  return secret;
};

// GF(2^8) with the AES polynomial, the field shamir-secret-sharing uses.
const mul = (a: number, b: number): number => {
  let product = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) product ^= a;
    const carry = a & 0x80;
    a = (a << 1) & 0xff;
    if (carry) a ^= 0x1b;
    b >>= 1;
  }
  return product;
};
const inverse = (a: number): number => {
  // a^254 = a^-1 in GF(2^8).
  let result = 1;
  let base = a;
  for (let e = 254; e > 0; e >>= 1) {
    if (e & 1) result = mul(result, base);
    base = mul(base, base);
  }
  return result;
};

/**
 * Adds a share to an existing set without changing the others (the recovery words stay valid).
 * `shares` must reach the threshold; the tag check proves they do before anything is computed.
 * `x` is picked at random among unused coordinates unless given.
 */
export const extendShares = async (
  shares: readonly Uint8Array[],
  tag: Uint8Array,
  x: number = randomUnusedX(shares),
): Promise<Uint8Array> => {
  (await combineShares(shares, tag)).fill(0);
  if (!Number.isInteger(x) || x < 1 || x > 255 || shares.some((share) => shareX(share) === x)) {
    throw new AccountsError("invalid-shares", "The new share needs an unused x-coordinate.");
  }
  const xs = shares.map(shareX);
  // Lagrange basis at x: L_i = Π_{j≠i} (x - x_j) / (x_i - x_j); subtraction is XOR.
  const basis = xs.map((xi, i) =>
    xs.reduce((acc, xj, j) => (j === i ? acc : mul(acc, mul(x ^ xj, inverse(xi ^ xj)))), 1),
  );
  const length = shares[0]!.length - 1;
  const share = new Uint8Array(length + 1);
  for (let byte = 0; byte < length; byte++) {
    share[byte] = shares.reduce((acc, s, i) => acc ^ mul(s[byte]!, basis[i]!), 0);
  }
  share[length] = x;
  return share;
};

const randomUnusedX = (shares: readonly Uint8Array[]): number => {
  const used = new Set(shares.map(shareX));
  const random = new Uint8Array(1);
  for (;;) {
    crypto.getRandomValues(random);
    const x = random[0]!;
    if (x !== 0 && !used.has(x)) return x;
  }
};
