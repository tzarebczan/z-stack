/**
 * A share as words, for the paper holder.
 *
 * Bits: payload ‖ x (8) ‖ zero padding ‖ checksum (11), on the BIP-39 English wordlist.
 * The checksum is the first 11 bits of SHA-256("z-stack/accounts/share-words/v1" ‖ payload ‖ x).
 * A 32-byte secret gives 25 words and a 16-byte secret 14. Neither is a BIP-39 phrase length,
 * so a share can't be mistaken for a recovery phrase.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { AccountsError } from "./errors";

const DOMAIN = new TextEncoder().encode("z-stack/accounts/share-words/v1");
const CHECKSUM_BITS = 11;
/** Share length in bytes (secret + x) → word count. */
const WORDS: ReadonlyMap<number, number> = new Map([[17, 14], [33, 25]]);
const LENGTH: ReadonlyMap<number, number> = new Map([...WORDS].map(([bytes, words]) => [words, bytes]));
const INDEX: ReadonlyMap<string, number> = new Map(wordlist.map((word, i) => [word, i]));

const checksum = (share: Uint8Array): number => {
  const input = new Uint8Array(DOMAIN.length + share.length);
  input.set(DOMAIN);
  input.set(share, DOMAIN.length);
  const digest = sha256(input);
  return ((digest[0]! << 3) | (digest[1]! >> 5)) & 0x7ff;
};

const bitAt = (bytes: Uint8Array, i: number) => (bytes[i >> 3]! >> (7 - (i & 7))) & 1;

/** Encodes a share (from `splitSecret` or `extendShares`) as 14 or 25 words. */
export const encodeShareWords = (share: Uint8Array): string[] => {
  const count = WORDS.get(share.length);
  if (count === undefined || share[share.length - 1] === 0) {
    throw new AccountsError("invalid-shares", "Only shares of a 16- or 32-byte secret can be written as words.");
  }
  const bits: number[] = [];
  for (let i = 0; i < share.length * 8; i++) bits.push(bitAt(share, i));
  while (bits.length < count * 11 - CHECKSUM_BITS) bits.push(0);
  const sum = checksum(share);
  for (let i = CHECKSUM_BITS - 1; i >= 0; i--) bits.push((sum >> i) & 1);
  const words: string[] = [];
  for (let w = 0; w < count; w++) {
    let index = 0;
    for (let b = 0; b < 11; b++) index = (index << 1) | bits[w * 11 + b]!;
    words.push(wordlist[index]!);
  }
  return words;
};

/** A typed word: the full word, or its first four letters (BIP-39 words are unique by those). */
const lookup = (typed: string, position: number): number => {
  const exact = INDEX.get(typed);
  if (exact !== undefined) return exact;
  if (typed.length >= 4) {
    const matches = wordlist.flatMap((word, i) => (word.startsWith(typed) ? [i] : []));
    if (matches.length === 1) return matches[0]!;
  }
  throw new AccountsError("unknown-word", `Word ${position + 1} ("${typed}") isn't on the word list.`);
};

/** Reads typed or scanned words back into a share. Case, extra spaces and 4-letter prefixes are fine. */
export const decodeShareWords = (text: string | readonly string[]): Uint8Array => {
  const typed = (typeof text === "string" ? text.normalize("NFKD").trim().split(/\s+/) : text.map((w) => w.normalize("NFKD").trim()))
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
  const length = LENGTH.get(typed.length);
  if (length === undefined) {
    throw new AccountsError("invalid-words", `Recovery words come in sets of 14 or 25; this has ${typed.length}.`);
  }
  const bits: number[] = [];
  typed.forEach((word, position) => {
    const index = lookup(word, position);
    for (let b = 10; b >= 0; b--) bits.push((index >> b) & 1);
  });
  const share = new Uint8Array(length);
  for (let i = 0; i < length * 8; i++) share[i >> 3]! |= bits[i]! << (7 - (i & 7));
  const padding = bits.slice(length * 8, bits.length - CHECKSUM_BITS);
  const sum = bits.slice(bits.length - CHECKSUM_BITS).reduce((acc, bit) => (acc << 1) | bit, 0);
  if (padding.some((bit) => bit !== 0) || sum !== checksum(share) || share[length - 1] === 0) {
    throw new AccountsError("checksum", "These words don't check out. Look for a mistyped or swapped word.");
  }
  return share;
};
