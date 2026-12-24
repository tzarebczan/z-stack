import { hex } from "@scure/base";
import { HDKey } from "@scure/bip32";
import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { p2wpkh } from "@scure/btc-signer/payment.js";
import { bitcoinAddressScript, bitcoinScriptHash } from "./address.js";
import { BitcoinError } from "./errors.js";
import { BITCOIN_MAINNET, type BitcoinNetwork } from "./network.js";

/** 0 for addresses given to others, 1 for change. */
export type BitcoinKeychain = 0 | 1;

export interface BitcoinPath {
  readonly chain: BitcoinKeychain;
  readonly index: number;
}

export interface BitcoinAddress extends BitcoinPath {
  readonly address: string;
  /** The output script, as hex. */
  readonly script: string;
  readonly scriptHash: string;
}

/** BIP-84 account path: native SegWit (bc1q…) addresses, as in most Bitcoin wallets. */
export function bitcoinAccountPath(network: BitcoinNetwork = BITCOIN_MAINNET): string {
  return `m/84'/${network.coinType}'/0'`;
}

function wipe(key: HDKey): void {
  key.wipePrivateData();
}

function accountKey(mnemonic: string, network: BitcoinNetwork): HDKey {
  const words = mnemonic.normalize("NFKD").trim().split(/\s+/).join(" ");
  if (!validateMnemonic(words, wordlist)) throw new Error("Invalid recovery phrase.");
  const seed = mnemonicToSeedSync(words);
  const master = HDKey.fromMasterSeed(seed, network.versions);
  seed.fill(0);
  try {
    return master.derive(bitcoinAccountPath(network));
  } finally {
    wipe(master);
  }
}

/**
 * The account's extended public key. It cannot spend, but it reveals every address of the account,
 * past and future: store it like a viewing key.
 */
export function deriveBitcoinXpub(mnemonic: string, network: BitcoinNetwork = BITCOIN_MAINNET): string {
  const account = accountKey(mnemonic, network);
  try {
    return account.publicExtendedKey;
  } finally {
    wipe(account);
  }
}

/** An address of the same wallet that the account's keys do not cover. */
export interface WatchedBitcoinAddress {
  readonly address: string;
  /** Output script, as hex. */
  readonly script: string;
  readonly scriptHash: string;
}

export interface BitcoinSigner {
  readonly xpub: string;
  /** The private key at a path. The signer wipes it when the callback of `withBitcoinSigner` settles. */
  privateKey(path: BitcoinPath): Uint8Array;
}

/**
 * Runs `run` with the account's keys and wipes them afterwards. The caller must not keep the signer.
 * JavaScript cannot guarantee complete memory erasure.
 */
export async function withBitcoinSigner<T>(
  mnemonic: string,
  run: (signer: BitcoinSigner) => T | Promise<T>,
  network: BitcoinNetwork = BITCOIN_MAINNET,
): Promise<T> {
  const account = accountKey(mnemonic, network);
  const derived: HDKey[] = [];
  // HDKey hands out copies of its private key, which have to be wiped too.
  const copies: Uint8Array[] = [];
  try {
    return await run({
      xpub: account.publicExtendedKey,
      privateKey({ chain, index }) {
        const parent = account.deriveChild(chain);
        const child = parent.deriveChild(index);
        const key = child.privateKey!;
        derived.push(parent, child);
        copies.push(key);
        return key;
      },
    });
  } finally {
    for (const key of copies) key.fill(0);
    for (const key of derived) wipe(key);
    wipe(account);
  }
}

/** Derives an account's addresses from its extended public key, and remembers them. */
export class BitcoinAccount {
  private readonly chains: readonly [HDKey, HDKey];
  private readonly addresses = new Map<string, BitcoinAddress>();
  private readonly byScript = new Map<string, BitcoinAddress>();
  private readonly watched = new Map<string, WatchedBitcoinAddress>();

  constructor(
    readonly xpub: string,
    readonly network: BitcoinNetwork = BITCOIN_MAINNET,
  ) {
    try {
      const key = HDKey.fromExtendedKey(xpub, network.versions);
      if (key.privateKey || key.depth !== 3) throw new Error("Not an account's public key");
      this.chains = [key.deriveChild(0), key.deriveChild(1)];
    } catch (error) {
      throw new BitcoinError("invalid_account", error);
    }
  }

  address(chain: BitcoinKeychain, index: number): BitcoinAddress {
    const id = `${chain}/${index}`;
    let entry = this.addresses.get(id);
    if (!entry) {
      const payment = p2wpkh(this.publicKey({ chain, index }), this.network.encoding);
      entry = Object.freeze({
        chain,
        index,
        address: payment.address!,
        script: hex.encode(payment.script),
        scriptHash: bitcoinScriptHash(payment.script),
      });
      this.addresses.set(id, entry);
      this.byScript.set(entry.script, entry);
    }
    return entry;
  }

  publicKey({ chain, index }: BitcoinPath): Uint8Array {
    return this.chains[chain].deriveChild(index).publicKey!;
  }

  /** The account's address behind a script (hex), among those derived so far. */
  own(script: string): BitcoinAddress | undefined {
    return this.byScript.get(script);
  }

  /**
   * Counts an address outside this account as the same wallet's, such as one with a script of its own. Scans then
   * read it. This package cannot spend from it. Add them in the order in which they are given out: like the account's
   * own, a scan looks only so far beyond the last one that was used.
   */
  watch(address: string): WatchedBitcoinAddress {
    const bytes = bitcoinAddressScript(address, this.network);
    const script = hex.encode(bytes);
    let entry = this.watched.get(script);
    if (!entry) {
      entry = Object.freeze({ address: address.trim(), script, scriptHash: bitcoinScriptHash(bytes) });
      this.watched.set(script, entry);
    }
    return entry;
  }

  /** The watched address behind a script (hex). */
  watching(script: string): WatchedBitcoinAddress | undefined {
    return this.watched.get(script);
  }

  /** Whether a script belongs to the wallet, be it the account's or watched. */
  holds(script: string): boolean {
    return this.byScript.has(script) || this.watched.has(script);
  }

  /** Every address added with `watch`, in that order. */
  get watchList(): readonly WatchedBitcoinAddress[] {
    return [...this.watched.values()];
  }
}
