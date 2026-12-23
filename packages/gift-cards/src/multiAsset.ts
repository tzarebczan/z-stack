/**
 * Multi-asset bearer gift card link codec (`#v4=...`).
 *
 * Extends Coffer's non-custodial bearer-link design beyond Zcash (`#v3=...`,
 * which remains untouched for Vizor interoperability) to Aleo USDCx, Base
 * USDC, and Solana (CYPH, SOL, USDC) — plus any future registered asset.
 *
 * The `#v4=` fragment contains raw spending entropy. Never log it or transmit
 * it to a server.
 */

import {
  decodeBase64Url,
  encodeBase64Url,
  GiftError,
  MAX_GIFT_LINK_LENGTH,
  parseGiftLink,
  type GiftCard,
  type GiftNetwork,
} from "./protocol";

export type MultiAssetGiftChain = "aleo" | "base" | "solana";

export type MultiAssetGiftAssetId =
  | "aleo:usdcx"
  | "base:usdc"
  | "solana:cyph"
  | "solana:usdc"
  | "solana:sol";

export interface GiftAssetDescriptor {
  readonly id: MultiAssetGiftAssetId;
  readonly chain: MultiAssetGiftChain;
  readonly symbol: string;
  readonly name: string;
  readonly decimals: number;
  readonly isPrivate: boolean;
  readonly feeModel: "gasless" | "sponsored-or-reserve";
  readonly maxAtomic: bigint;
}

const UINT64_MAX = 0xffff_ffff_ffff_ffffn;

export const MULTI_ASSET_GIFT_ASSETS: Readonly<Record<MultiAssetGiftAssetId, GiftAssetDescriptor>> =
  Object.freeze({
    "aleo:usdcx": Object.freeze({
      id: "aleo:usdcx",
      chain: "aleo",
      symbol: "USDCx",
      name: "Private dollars",
      decimals: 6,
      isPrivate: true,
      feeModel: "gasless",
      maxAtomic: 1_000_000_000_000_000n,
    }),
    "base:usdc": Object.freeze({
      id: "base:usdc",
      chain: "base",
      symbol: "USDC",
      name: "Base USDC",
      decimals: 6,
      isPrivate: false,
      feeModel: "gasless",
      maxAtomic: 1_000_000_000_000_000n,
    }),
    "solana:cyph": Object.freeze({
      id: "solana:cyph",
      chain: "solana",
      symbol: "CYPH",
      name: "CYPH",
      decimals: 6,
      isPrivate: false,
      feeModel: "sponsored-or-reserve",
      maxAtomic: UINT64_MAX,
    }),
    "solana:usdc": Object.freeze({
      id: "solana:usdc",
      chain: "solana",
      symbol: "USDC",
      name: "Solana USDC",
      decimals: 6,
      isPrivate: false,
      feeModel: "sponsored-or-reserve",
      maxAtomic: UINT64_MAX,
    }),
    "solana:sol": Object.freeze({
      id: "solana:sol",
      chain: "solana",
      symbol: "SOL",
      name: "Solana",
      decimals: 9,
      isPrivate: false,
      feeModel: "sponsored-or-reserve",
      maxAtomic: UINT64_MAX,
    }),
  });

export const MULTI_ASSET_GIFT_ASSET_IDS = Object.keys(
  MULTI_ASSET_GIFT_ASSETS,
) as readonly MultiAssetGiftAssetId[];

export function isMultiAssetGiftAssetId(value: unknown): value is MultiAssetGiftAssetId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(MULTI_ASSET_GIFT_ASSETS, value);
}

export type MultiAssetGiftCard = {
  network: GiftNetwork;
  asset: MultiAssetGiftAssetId;
  entropy: Uint8Array;
  amountAtomic: bigint;
  artworkId?: string;
  fiatUsd?: number;
  message?: string;
  label?: string;
};

export type ParsedGiftLink =
  | { version: "v3"; card: GiftCard }
  | { version: "v4"; card: MultiAssetGiftCard };

const wireNetwork: Record<GiftNetwork, string> = {
  mainnet: "main",
  testnet: "test",
  regtest: "regtest",
};

function presentationString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > MAX_GIFT_LINK_LENGTH)
    throw new GiftError("invalid_link");
  return value.trim() || undefined;
}

function giftMessage(value: unknown): string | undefined {
  const message = presentationString(value);
  if (message === undefined) return undefined;
  if (new TextEncoder().encode(message).length > 512) throw new GiftError("invalid_link");
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(message);
  let count = 0;
  for (const _segment of segments) if (++count > 128) throw new GiftError("invalid_link");
  return message;
}

function giftLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > MAX_GIFT_LINK_LENGTH)
    throw new GiftError("invalid_link");
  return value.trim();
}

function endpointUrl(raw: string): URL {
  try {
    const url = new URL(raw);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new GiftError("invalid_link");
    return url;
  } catch {
    throw new GiftError("invalid_link");
  }
}

export function validateMultiAssetGiftCard(card: MultiAssetGiftCard): void {
  if (
    !["mainnet", "testnet", "regtest"].includes(card.network) ||
    !isMultiAssetGiftAssetId(card.asset) ||
    !(card.entropy instanceof Uint8Array) ||
    ![16, 20, 24, 28, 32].includes(card.entropy.length)
  )
    throw new GiftError("invalid_link");
  const descriptor = MULTI_ASSET_GIFT_ASSETS[card.asset];
  if (
    typeof card.amountAtomic !== "bigint" ||
    card.amountAtomic <= 0n ||
    card.amountAtomic > descriptor.maxAtomic
  )
    throw new GiftError("invalid_amount");
  const artwork = presentationString(card.artworkId);
  if (artwork !== undefined && !/^[a-zA-Z0-9_-]{1,64}$/.test(artwork))
    throw new GiftError("invalid_link");
  giftLabel(card.label);
  giftMessage(card.message);
  if (card.fiatUsd !== undefined && (!Number.isFinite(card.fiatUsd) || card.fiatUsd < 0))
    throw new GiftError("invalid_link");
}

/** Exact integer formatting without floating-point rounding. */
export function formatAssetAtomic(amountAtomic: bigint, decimals: number): string {
  if (amountAtomic < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 18)
    throw new GiftError("invalid_amount");
  if (decimals === 0) return amountAtomic.toString();
  const divisor = 10n ** BigInt(decimals);
  const whole = amountAtomic / divisor;
  const frac = (amountAtomic % divisor).toString().padStart(decimals, "0");
  const trimmed = frac.replace(/0+$/, "");
  const minDigits = decimals >= 6 ? 2 : decimals;
  const padded = trimmed.length >= minDigits ? trimmed : trimmed.padEnd(minDigits, "0");
  return `${whole}.${padded}`;
}

/** Exact integer decimal parser without floating-point rounding. Rejects ambiguous commas. */
export function parseAssetDecimal(raw: string, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const cleaned = raw.trim();
  if (!/^\d+(?:\.\d*)?$/.test(cleaned)) return null;
  const [whole = "0", frac = ""] = cleaned.split(".");
  if (frac.length > decimals) return null;
  const atomic = BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
  return atomic > 0n ? atomic : null;
}

export function encodeMultiAssetGiftLink(card: MultiAssetGiftCard, endpoint: string): string {
  validateMultiAssetGiftCard(card);
  const url = endpointUrl(endpoint);
  if (card.network === "mainnet" && url.protocol !== "https:") throw new GiftError("invalid_link");
  const payload: unknown[] = [
    wireNetwork[card.network],
    card.asset,
    encodeBase64Url(card.entropy),
    card.amountAtomic.toString(),
    presentationString(card.artworkId) ?? null,
    card.fiatUsd ?? null,
    giftMessage(card.message) ?? null,
    giftLabel(card.label) ?? null,
  ];
  while (payload.length > 4 && payload.at(-1) === null) payload.pop();
  url.hash = `v4=${encodeBase64Url(new TextEncoder().encode(JSON.stringify(payload)))}`;
  if (url.href.length > MAX_GIFT_LINK_LENGTH) throw new GiftError("invalid_link");
  return url.href;
}

export function parseMultiAssetGiftLink(
  raw: string,
  options: { endpoints: readonly string[]; network: GiftNetwork },
): MultiAssetGiftCard {
  try {
    if (raw.length > MAX_GIFT_LINK_LENGTH) throw new GiftError("invalid_link");
    const url = new URL(raw.trim());
    if (url.username || url.password || url.search || !url.hash.startsWith("#v4="))
      throw new GiftError("invalid_link");
    const trusted = options.endpoints.some((endpoint) => {
      const expected = endpointUrl(endpoint);
      return url.origin === expected.origin && url.pathname === expected.pathname;
    });
    if (!trusted || (options.network === "mainnet" && url.protocol !== "https:"))
      throw new GiftError("invalid_link");
    const payload: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Url(url.hash.slice(4))),
    );
    if (!Array.isArray(payload) || payload.length < 4 || payload.length > 8)
      throw new GiftError("invalid_link");
    const [net, asset, encodedEntropy, amount, artwork, fiat, message, label] = payload;
    const normalizedNetwork = typeof net === "string" ? net.trim() : undefined;
    const network =
      normalizedNetwork === "main"
        ? "mainnet"
        : normalizedNetwork === "test"
          ? "testnet"
          : normalizedNetwork === "regtest"
            ? "regtest"
            : undefined;
    if (
      !network ||
      !isMultiAssetGiftAssetId(asset) ||
      typeof encodedEntropy !== "string" ||
      encodedEntropy.length > 43 ||
      typeof amount !== "string" ||
      !/^[1-9]\d{0,30}$/.test(amount)
    )
      throw new GiftError("invalid_link");
    if (network !== options.network) throw new GiftError("wrong_network");
    if (fiat !== undefined && fiat !== null && typeof fiat !== "number")
      throw new GiftError("invalid_link");
    const card: MultiAssetGiftCard = {
      network,
      asset,
      entropy: decodeBase64Url(encodedEntropy),
      amountAtomic: BigInt(amount),
      artworkId: presentationString(artwork),
      message: giftMessage(message),
      label: giftLabel(label),
      ...(typeof fiat === "number" ? { fiatUsd: fiat } : {}),
    };
    validateMultiAssetGiftCard(card);
    return card;
  } catch (error) {
    if (error instanceof GiftError && error.code === "wrong_network") throw error;
    throw new GiftError("invalid_link");
  }
}

/** Parses either a Vizor-compatible ZEC `#v3=` link or a multi-asset `#v4=` link. */
export function parseAnyGiftLink(
  raw: string,
  options: { endpoints: readonly string[]; network: GiftNetwork },
): ParsedGiftLink {
  const trimmed = raw.trim();
  let hash = "";
  try {
    hash = new URL(trimmed).hash;
  } catch {
    throw new GiftError("invalid_link");
  }
  if (hash.startsWith("#v4=")) {
    return { version: "v4", card: parseMultiAssetGiftLink(trimmed, options) };
  }
  if (hash.startsWith("#v3=")) {
    return { version: "v3", card: parseGiftLink(trimmed, options) };
  }
  throw new GiftError("invalid_link");
}
