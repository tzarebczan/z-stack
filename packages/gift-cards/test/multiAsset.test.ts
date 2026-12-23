import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeMultiAssetGiftLink,
  parseMultiAssetGiftLink,
  parseAnyGiftLink,
  encodeGiftLink,
  formatAssetAtomic,
  parseAssetDecimal,
  GiftError,
  MULTI_ASSET_GIFT_ASSETS,
} from "../src/index";

const ENDPOINT = "https://cofferwallet.com/gift";

test("encodes and parses v4 multi-asset gift links across Aleo, Base, and Solana", () => {
  const entropy = new Uint8Array(16).fill(7);
  for (const asset of Object.keys(MULTI_ASSET_GIFT_ASSETS) as Array<keyof typeof MULTI_ASSET_GIFT_ASSETS>) {
    const link = encodeMultiAssetGiftLink(
      {
        network: "mainnet",
        asset,
        entropy,
        amountAtomic: 2_500_000n,
        message: "Coffee on me!",
        label: "Treat",
      },
      ENDPOINT,
    );
    assert.ok(link.startsWith(`${ENDPOINT}#v4=`));
    const parsed = parseMultiAssetGiftLink(link, { endpoints: [ENDPOINT], network: "mainnet" });
    assert.equal(parsed.asset, asset);
    assert.equal(parsed.amountAtomic, 2_500_000n);
    assert.deepEqual(parsed.entropy, entropy);
    assert.equal(parsed.message, "Coffee on me!");
    assert.equal(parsed.label, "Treat");

    const anyParsed = parseAnyGiftLink(link, { endpoints: [ENDPOINT], network: "mainnet" });
    assert.equal(anyParsed.version, "v4");
  }
});

test("parseAnyGiftLink still parses v3 ZEC gift links without regression", () => {
  const entropy = new Uint8Array(16).fill(9);
  const zecLink = encodeGiftLink(
    {
      network: "mainnet",
      entropy,
      birthdayHeight: 3_000_000,
      amountZat: 100_000n,
      message: "ZEC gift",
    },
    ENDPOINT,
  );
  const parsed = parseAnyGiftLink(zecLink, { endpoints: [ENDPOINT], network: "mainnet" });
  assert.equal(parsed.version, "v3");
  if (parsed.version === "v3") {
    assert.equal(parsed.card.amountZat, 100_000n);
  }
});

test("rejects unknown assets, wrong network, untrusted origin, and zero amounts", () => {
  const entropy = new Uint8Array(16).fill(3);
  const link = encodeMultiAssetGiftLink(
    { network: "mainnet", asset: "aleo:usdcx", entropy, amountAtomic: 1_000_000n },
    ENDPOINT,
  );
  assert.throws(
    () => parseMultiAssetGiftLink(link, { endpoints: [ENDPOINT], network: "testnet" }),
    (err: unknown) => err instanceof GiftError && err.code === "wrong_network",
  );
  assert.throws(
    () =>
      parseMultiAssetGiftLink(link, {
        endpoints: ["https://other.example/gift"],
        network: "mainnet",
      }),
    (err: unknown) => err instanceof GiftError && err.code === "invalid_link",
  );
  assert.throws(
    () =>
      encodeMultiAssetGiftLink(
        { network: "mainnet", asset: "solana:cyph", entropy, amountAtomic: 0n },
        ENDPOINT,
      ),
    (err: unknown) => err instanceof GiftError && err.code === "invalid_amount",
  );
});

test("decimal formatting and parsing are exact", () => {
  assert.equal(formatAssetAtomic(1_500_000n, 6), "1.50");
  assert.equal(formatAssetAtomic(1_234_567n, 6), "1.234567");
  assert.equal(formatAssetAtomic(500_000_000n, 9), "0.50");
  assert.equal(parseAssetDecimal("1.5", 6), 1_500_000n);
  assert.equal(parseAssetDecimal("0.000001", 6), 1n);
  assert.equal(parseAssetDecimal("0.0000001", 6), null);
  assert.equal(parseAssetDecimal("0", 6), null);
  // H6: comma decimals must be rejected rather than silently stripped (0,10 != 10.00).
  assert.equal(parseAssetDecimal("0,10", 6), null);
  assert.equal(parseAssetDecimal("5,00", 6), null);
});
