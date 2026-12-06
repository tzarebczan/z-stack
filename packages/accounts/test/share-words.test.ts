import assert from "node:assert/strict";
import { test } from "node:test";
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { decodeShareWords, encodeShareWords, splitSecret } from "../src/index.ts";

const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const fixed = (length: number, x: number) => Uint8Array.from({ length: length + 1 }, (_, i) => (i === length ? x : (i * 37 + 11) & 0xff));

test("a 24-word wallet's share is 25 words and a 12-word wallet's is 14, and neither is a valid phrase", async () => {
  for (const [length, count] of [[32, 25], [16, 14]] as const) {
    for (const share of await splitSecret(crypto.getRandomValues(new Uint8Array(length)), { threshold: 2, count: 3 })) {
      const words = encodeShareWords(share);
      assert.equal(words.length, count);
      assert.equal(validateMnemonic(words.join(" "), wordlist), false);
      assert.deepEqual(decodeShareWords(words.join(" ")), share);
    }
  }
});

test("the word format is pinned", () => {
  // Changing the layout or the checksum domain must break this test, not users' paper backups.
  assert.equal(
    encodeShareWords(fixed(32, 7)).join(" "),
    GOLDEN_25,
  );
  assert.equal(encodeShareWords(fixed(16, 200)).join(" "), GOLDEN_14);
  assert.deepEqual(decodeShareWords(GOLDEN_25), fixed(32, 7));
});

test("case, extra spaces and four-letter prefixes are accepted", () => {
  const words = encodeShareWords(fixed(32, 7));
  const messy = `  ${words.map((w, i) => (i % 2 ? w.slice(0, 4).toUpperCase() : w)).join("   \n")} `;
  assert.deepEqual(decodeShareWords(messy), fixed(32, 7));
});

test("a mistyped, swapped, missing or unknown word is caught", () => {
  const words = encodeShareWords(fixed(32, 7));
  for (let i = 0; i < words.length; i++) {
    const typo = [...words];
    typo[i] = wordlist[(wordlist.indexOf(words[i]!) + 1) % 2048]!;
    assert.throws(() => decodeShareWords(typo), code("checksum"), `word ${i + 1}`);
  }
  const swapped = [...words];
  [swapped[3], swapped[4]] = [swapped[4]!, swapped[3]!];
  assert.throws(() => decodeShareWords(swapped), code("checksum"));
  assert.throws(() => decodeShareWords(words.slice(1)), code("invalid-words"));
  assert.throws(() => decodeShareWords(["zzzz", ...words.slice(1)]), (e: unknown) => code("unknown-word")(e) && /Word 1/.test(String(e)));
});

test("only shares of 16- or 32-byte secrets can be written as words", () => {
  assert.throws(() => encodeShareWords(new Uint8Array(21)), code("invalid-shares"));
  assert.throws(() => encodeShareWords(fixed(32, 0)), code("invalid-shares"));
});

// Computed independently in Python (hashlib + the BIP-39 list) when the format was fixed.
const GOLDEN_25 =
  "arctic live gadget display excess mandate sniff autumn people disorder affair hole retreat fancy close tip deer village tuition orbit cannon owner maid science genuine";
const GOLDEN_14 = "arctic live gadget display excess mandate sniff autumn people disorder affair horn length exercise";
