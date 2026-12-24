import { BitcoinError } from "./errors.js";

export const SATS_PER_BTC = 100_000_000n;
/** No amount can exceed the 21 million coins that will ever exist. */
export const MAX_SATS = 21_000_000n * SATS_PER_BTC;

/** Parses an exact, positive BTC amount. Commas are refused, since "1,000" means different amounts to different people. */
export function parseBtc(text: string): bigint {
  const match = /^(\d{1,8})?(?:\.(\d{0,8}))?$/.exec(text.trim());
  if (!match || (!match[1] && !match[2])) throw new BitcoinError("invalid_amount");
  const sats = BigInt(match[1] ?? "0") * SATS_PER_BTC + BigInt((match[2] ?? "").padEnd(8, "0"));
  if (sats <= 0n || sats > MAX_SATS) throw new BitcoinError("invalid_amount");
  return sats;
}

/** Formats satoshis as BTC without trailing zeros: 150000n is "0.0015". */
export function formatBtc(sats: bigint): string {
  const sign = sats < 0n ? "-" : "";
  const value = sats < 0n ? -sats : sats;
  const fraction = (value % SATS_PER_BTC).toString().padStart(8, "0").replace(/0+$/, "");
  return `${sign}${value / SATS_PER_BTC}${fraction ? `.${fraction}` : ""}`;
}
