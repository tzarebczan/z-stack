import { sha256 } from "@scure/btc-signer/utils.js";
import { Address, OutScript } from "@scure/btc-signer/payment.js";
import { hex } from "@scure/base";
import { parseBtc } from "./amount.js";
import { BitcoinError } from "./errors.js";
import { BITCOIN_MAINNET, type BitcoinNetwork } from "./network.js";

/** The output script an address stands for. Throws for malformed addresses and those of another network. */
export function bitcoinAddressScript(address: string, network: BitcoinNetwork = BITCOIN_MAINNET): Uint8Array {
  try {
    return OutScript.encode(Address(network.encoding).decode(address.trim()));
  } catch (error) {
    throw new BitcoinError("invalid_address", error);
  }
}

/** The address of an output script (hex), or undefined for scripts that have none. */
export function bitcoinScriptAddress(script: string, network: BitcoinNetwork = BITCOIN_MAINNET): string | undefined {
  try {
    return Address(network.encoding).encode(OutScript.decode(hex.decode(script)));
  } catch {
    return undefined;
  }
}

export function isValidBitcoinAddress(address: string, network: BitcoinNetwork = BITCOIN_MAINNET): boolean {
  try {
    bitcoinAddressScript(address, network);
    return true;
  } catch {
    return false;
  }
}

/** Esplora's index key of a script: its SHA-256, not reversed as in the Electrum protocol. */
export function bitcoinScriptHash(script: Uint8Array): string {
  return hex.encode(sha256(script));
}

export interface BitcoinUri {
  readonly address: string;
  /** Requested amount in satoshis. */
  readonly amount?: bigint;
  readonly label?: string;
  readonly message?: string;
}

/**
 * Reads what people paste or scan: a bare address or a BIP-21 `bitcoin:` link. Links with a required
 * parameter this wallet does not know are refused, as BIP-21 demands. Optional ones are ignored.
 */
export function parseBitcoinUri(text: string, network: BitcoinNetwork = BITCOIN_MAINNET): BitcoinUri {
  const input = text.trim();
  const link = /^bitcoin:(?:\/\/)?([^?#]*)(?:\?([^#]*))?/i.exec(input);
  const address = (link ? link[1]! : input).trim();
  // A QR code may hold a bech32 address in upper case, which is compact. Show it the usual way.
  const shown = /^[A-Z0-9]+$/.test(address) && isValidBitcoinAddress(address.toLowerCase(), network) ? address.toLowerCase() : address;
  bitcoinAddressScript(shown, network);
  if (!link?.[2]) return { address: shown };
  const params = new Map<string, string>();
  new URLSearchParams(link[2]).forEach((value, name) => {
    const key = name.toLowerCase();
    if (key.startsWith("req-") || (params.has(key) && key === "amount")) throw new BitcoinError("invalid_uri");
    params.set(key, value);
  });
  const amount = params.get("amount");
  const label = params.get("label")?.slice(0, 200);
  const message = params.get("message")?.slice(0, 500);
  return {
    address: shown,
    ...(amount ? { amount: parseBtc(amount) } : {}),
    ...(label ? { label } : {}),
    ...(message ? { message } : {}),
  };
}
