import { mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { AleoError } from "./errors";
import { loadDefaultProvableSdk, type ProvableSdkLoader, type ProvableSdkModule } from "./sdk";

/**
 * Shield-compatible BIP-44 / SLIP-0010 derivation path for Aleo (coin type 683).
 * Matches Provable's `@provablehq/veil-aleo-sdk` `STANDARD_PATH` + account 0 / index 0.
 */
export const ALEO_STANDARD_BASE_PATH = "m/44'/683'";
export const ALEO_LEGACY_BASE_PATH = "m/44'/0'";
export const ALEO_DEFAULT_DERIVATION_PATH = "m/44'/683'/0'/0'";

const SLIP10_BLS12_377_KEY = new TextEncoder().encode("bls12_377 seed");
const HARDENED_OFFSET = 0x80000000;

export interface AleoDerivedAccount {
  readonly address: string;
  readonly viewKey: string;
  readonly privateKey: string;
  readonly derivationPath: string;
}

export interface AleoPublicAccount {
  readonly address: string;
  readonly viewKey: string;
  readonly derivationPath: string;
}

export interface AleoDeriveOptions {
  /** Account index (default `0`). */
  accountIndex?: number;
  /** Address index (default `0`). */
  addressIndex?: number;
  /** Optional explicit hardened SLIP-0010 path (overrides accountIndex/addressIndex). */
  derivationPath?: string;
  /** Optional BIP-39 passphrase (default `""`). */
  passphrase?: string;
  /** Optional injected `@provablehq/sdk` loader (defaults to lazy dynamic import). */
  loadSdk?: ProvableSdkLoader;
}

export function buildAleoDerivationPath(accountIndex = 0, addressIndex = 0): string {
  if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex >= HARDENED_OFFSET) {
    throw new AleoError("invalid_derivation");
  }
  if (!Number.isInteger(addressIndex) || addressIndex < 0 || addressIndex >= HARDENED_OFFSET) {
    throw new AleoError("invalid_derivation");
  }
  return `${ALEO_STANDARD_BASE_PATH}/${accountIndex}'/${addressIndex}'`;
}

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M_CONST = 0x2bc830a3;

function bech32Polymod(values: number[]): number {
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= gen[i]!;
    }
  }
  return chk >>> 0;
}

function bech32HrpExpand(hrp: string): number[] {
  const ret: number[] = [];
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) >>> 5);
  ret.push(0);
  for (let i = 0; i < hrp.length; i++) ret.push(hrp.charCodeAt(i) & 31);
  return ret;
}

/**
 * Validates an Aleo Bech32m account address (`aleo1` + 58 lowercase chars)
 * including full BIP-350 Bech32m checksum verification (and 32-byte payload length).
 */
export function isValidAleoAddress(address: string): boolean {
  if (typeof address !== "string") return false;
  const trimmed = address.trim();
  if (trimmed.length !== 63 || !trimmed.startsWith("aleo1")) return false;
  const dataPart = trimmed.slice(5);
  const data: number[] = [];
  for (let i = 0; i < dataPart.length; i++) {
    const idx = BECH32_CHARSET.indexOf(dataPart[i]!);
    if (idx === -1) return false;
    data.push(idx);
  }
  return bech32Polymod([...bech32HrpExpand("aleo"), ...data]) === BECH32M_CONST;
}

export function assertValidAleoAddress(address: string): string {
  const trimmed = address.trim();
  if (!isValidAleoAddress(trimmed)) {
    throw new AleoError("invalid_address");
  }
  return trimmed;
}

async function hmacSha512(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new AleoError("sdk_unavailable", undefined, "WebCrypto SubtleCrypto is required");
  }
  const keyCopy = new Uint8Array(keyBytes.byteLength);
  const dataCopy = new Uint8Array(data.byteLength);
  keyCopy.set(keyBytes);
  dataCopy.set(data);
  try {
    const cryptoKey = await subtle.importKey(
      "raw",
      keyCopy,
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    );
    const sig = await subtle.sign("HMAC", cryptoKey, dataCopy);
    return new Uint8Array(sig);
  } finally {
    keyCopy.fill(0);
    dataCopy.fill(0);
  }
}

function parseHardenedPath(path: string): number[] {
  const trimmed = path.trim();
  if (!/^m(\/\d+')+$/.test(trimmed)) {
    throw new AleoError("invalid_derivation", undefined, `Path must use hardened segments: ${path}`);
  }
  return trimmed
    .slice(2)
    .split("/")
    .map((segment) => {
      const value = Number.parseInt(segment.slice(0, -1), 10);
      if (!Number.isInteger(value) || value < 0 || value >= HARDENED_OFFSET) {
        throw new AleoError("invalid_derivation");
      }
      return value;
    });
}

/**
 * Derives the 32-byte BLS12-377 Aleo private key seed from a BIP-39 mnemonic
 * using SLIP-0010 (`HMAC-SHA512("bls12_377 seed", seed)` + hardened CKD).
 *
 * Caller is responsible for zeroing the returned `Uint8Array` after use.
 */
export async function deriveAleoSeed(
  mnemonic: string,
  options: Pick<AleoDeriveOptions, "accountIndex" | "addressIndex" | "derivationPath" | "passphrase"> = {},
): Promise<{ seed: Uint8Array; derivationPath: string }> {
  const normalized = mnemonic.trim().replace(/\s+/g, " ");
  if (!validateMnemonic(normalized, wordlist)) {
    throw new AleoError("invalid_mnemonic");
  }
  const derivationPath =
    options.derivationPath ?? buildAleoDerivationPath(options.accountIndex ?? 0, options.addressIndex ?? 0);
  const segments = parseHardenedPath(derivationPath);

  const bip39Seed = mnemonicToSeedSync(normalized, options.passphrase ?? "");
  let key: Uint8Array | null = null;
  let chainCode: Uint8Array | null = null;

  try {
    const master = await hmacSha512(SLIP10_BLS12_377_KEY, bip39Seed);
    key = master.slice(0, 32);
    chainCode = master.slice(32);
    master.fill(0);

    for (const index of segments) {
      const data = new Uint8Array(1 + 32 + 4);
      data[0] = 0x00;
      data.set(key, 1);
      const hardened = (index + HARDENED_OFFSET) >>> 0;
      data[33] = (hardened >>> 24) & 0xff;
      data[34] = (hardened >>> 16) & 0xff;
      data[35] = (hardened >>> 8) & 0xff;
      data[36] = hardened & 0xff;

      const derived = await hmacSha512(chainCode, data);
      data.fill(0);
      key.fill(0);
      chainCode.fill(0);
      key = derived.slice(0, 32);
      chainCode = derived.slice(32);
      derived.fill(0);
    }

    const out = key.slice();
    return { seed: out, derivationPath };
  } finally {
    bip39Seed.fill(0);
    key?.fill(0);
    chainCode?.fill(0);
  }
}

/**
 * Derives an Aleo account (`address`, `viewKey`, `privateKey`) using an already-loaded
 * `@provablehq/sdk` module, zeroes intermediate seed bytes, and frees WASM key handles.
 */
export async function deriveAleoAccountWithSdk(
  mnemonic: string,
  sdk: ProvableSdkModule,
  options: Omit<AleoDeriveOptions, "loadSdk"> = {},
): Promise<AleoDerivedAccount> {
  const { seed, derivationPath } = await deriveAleoSeed(mnemonic, options);
  let privateKeyObj: { to_string(): string; free?(): void } | undefined;
  let account: { address(): { to_string(): string; free?(): void }; viewKey(): { to_string(): string; free?(): void }; free?(): void } | undefined;
  try {
    privateKeyObj = sdk.PrivateKey.from_seed_unchecked(seed) as typeof privateKeyObj;
    const privateKey = privateKeyObj!.to_string();
    account = new sdk.Account({ privateKey }) as typeof account;
    const addrObj = account!.address();
    const vkObj = account!.viewKey();
    try {
      return {
        address: addrObj.to_string(),
        viewKey: vkObj.to_string(),
        privateKey,
        derivationPath,
      };
    } finally {
      addrObj.free?.();
      vkObj.free?.();
    }
  } finally {
    privateKeyObj?.free?.();
    account?.free?.();
    seed.fill(0);
  }
}

/**
 * Runs `fn` with a transiently derived Aleo account and ensures intermediate seed
 * bytes are zeroized on exit. Mirrors `@z-stack/solana`'s `withSolanaSigner`.
 */
export async function withAleoAccount<T>(
  mnemonic: string,
  fn: (account: AleoDerivedAccount, sdk: ProvableSdkModule) => Promise<T>,
  options: AleoDeriveOptions = {},
): Promise<T> {
  const sdk = await (options.loadSdk ?? loadDefaultProvableSdk)();
  const account = await deriveAleoAccountWithSdk(mnemonic, sdk, options);
  return fn(account, sdk);
}

/** Derives only the Aleo public address (`aleo1...`) without returning the private key. */
export async function deriveAleoAddress(
  mnemonic: string,
  options: AleoDeriveOptions = {},
): Promise<string> {
  return withAleoAccount(mnemonic, async (account) => account.address, options);
}

/** Derives the Aleo public address and view key without returning the private key. */
export async function deriveAleoPublicAccount(
  mnemonic: string,
  options: AleoDeriveOptions = {},
): Promise<AleoPublicAccount> {
  return withAleoAccount(
    mnemonic,
    async (account) => ({
      address: account.address,
      viewKey: account.viewKey,
      derivationPath: account.derivationPath,
    }),
    options,
  );
}
