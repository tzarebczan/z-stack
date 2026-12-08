export type BitcoinDevice = "ledger" | "trezor" | "jade" | "keystone";

export type BitcoinNetwork = "mainnet" | "testnet" | "regtest";

/** One input of the transaction a PSBT describes, for devices that do not read PSBTs. */
export type TxInputView = {
  /** Big-endian txid hex, as block explorers show it. */
  txid: string;
  vout: number;
  /** Satoshis, as a decimal string. */
  amount: string;
  sequence: number;
  /** BIP32 path of the signing key, e.g. `m/84'/0'/0'/0/3`. */
  path: string;
  scriptType: "p2wpkh" | "p2wsh";
  /**
   * `p2wsh` only: the scriptPubKey the input spends, hex. A PQSB lock, whose ordinary key at `path` signs
   * the script after its last `OP_CODESEPARATOR`. A Trezor needs firmware built to sign it.
   */
  scriptPubkey?: string;
  /** The key at `path`, compressed hex, when the wallet already knows it: saves asking the device. */
  publicKey?: string;
};

export type TxOutputView = {
  /** Satoshis, as a decimal string. */
  amount: string;
  /** Absent for an `OP_RETURN` output. */
  address?: string;
  /** Set on a change output the device can derive itself. */
  changePath?: string;
  /** Payload of an `OP_RETURN` output, hex. */
  opReturn?: string;
};

/** A transaction an input spends from, for a device that checks input amounts against it. */
export type PrevTxView = {
  txid: string;
  version: number;
  locktime: number;
  inputs: { txid: string; vout: number; scriptSig: string; sequence: number }[];
  outputs: { amount: string; scriptPubkey: string }[];
};

export type TxView = {
  version: number;
  locktime: number;
  inputs: TxInputView[];
  outputs: TxOutputView[];
  /**
   * The transactions the inputs spend. A Trezor asks for them; without them its host looks
   * them up on its own backend, which exists only for mainnet and testnet3.
   */
  prevTxs?: PrevTxView[];
};

/** The account a PSBT spends from. Ledger needs it to name its wallet policy. */
export type AccountView = {
  /** Master key fingerprint, 8 hex. */
  fingerprint: string;
  /** Account path, e.g. `m/84'/0'/0'`. */
  path: string;
  xpub: string;
};

export type SignPsbtRequest = {
  network: BitcoinNetwork;
  psbt: Uint8Array;
  /** The same transaction, decoded by the wallet engine. Trezor signs from this. */
  tx?: TxView;
  account?: AccountView;
  /** Trezor coin name when it is not Bitcoin, Testnet or Regtest. */
  coin?: string;
};

export type InputSignature = {
  inputIndex: number;
  /** Compressed public key, hex. */
  publicKey: string;
  /** DER signature followed by the sighash byte, hex. */
  signature: string;
  /** Taproot script-path signatures only: the leaf this signature is for, hex. */
  leafHash?: string;
};

/**
 * What a device hands back: the PSBT with its signatures added, or the bare
 * signatures. Verify either against the transaction in the wallet engine
 * before using it.
 */
export type SignPsbtResult = { psbt: Uint8Array } | { signatures: InputSignature[] };

export type BitcoinSigner = {
  readonly device: BitcoinDevice;
  /** Master key fingerprint, 8 hex. */
  fingerprint(): Promise<string>;
  xpub(path: string, network: BitcoinNetwork): Promise<string>;
  /**
   * The fingerprint and an account xpub in one device request. Set where two requests cost the user
   * something: Trezor Connect in a browser opens a window for each.
   */
  account?(path: string, network: BitcoinNetwork): Promise<{ fingerprint: string; xpub: string }>;
  signPsbt(request: SignPsbtRequest): Promise<SignPsbtResult>;
  /**
   * Signs `message` (UTF-8) as a Bitcoin signed message with the key at `path` and returns the 64-byte
   * `r || s` as hex, without the recovery byte. Ledger, Trezor and Jade derive the nonce per RFC 6979, so
   * one seed gives one signature on all three.
   */
  signMessage(path: string, message: string, network: BitcoinNetwork): Promise<string>;
};

/** `r || s` hex from the base64 recoverable signature the devices return. */
export function compactSignature(base64: string): string {
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  } catch {
    throw new HardwareError("hardware_transport", "the device returned a malformed signature");
  }
  if (bytes.length !== 65) throw new HardwareError("hardware_transport", "the device returned a malformed signature");
  return toHex(bytes.subarray(1));
}

export type HardwareErrorCode =
  | "hardware_cancelled"
  | "hardware_locked"
  | "hardware_unsupported"
  | "hardware_transport"
  | "hardware_rejected";

export class HardwareError extends Error {
  readonly code: HardwareErrorCode;
  constructor(code: HardwareErrorCode, message: string, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = "HardwareError";
    this.code = code;
  }
}

const HARDENED = 0x8000_0000;

/** `m/84'/0'/0'/0/3` to its child numbers. */
export function parsePath(path: string): number[] {
  const parts = path.split("/").filter((p) => p !== "" && p !== "m");
  return parts.map((part) => {
    const hardened = /['hH]$/.test(part);
    const digits = hardened ? part.slice(0, -1) : part;
    const index = /^\d+$/.test(digits) ? Number(digits) : NaN;
    if (!Number.isInteger(index) || index >= HARDENED) {
      throw new HardwareError("hardware_unsupported", `not a BIP32 path: ${path}`);
    }
    return hardened ? index + HARDENED : index;
  });
}

export const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) throw new HardwareError("hardware_transport", "not hex");
  return new Uint8Array((hex.match(/../g) ?? []).map((h) => parseInt(h, 16)));
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(value: string): Uint8Array {
  let n = 0n;
  for (const ch of value) {
    const digit = B58.indexOf(ch);
    if (digit < 0) throw new HardwareError("hardware_transport", "the device returned a malformed xpub");
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; n > 0n; n >>= 8n) bytes.unshift(Number(n & 0xffn));
  for (const ch of value) {
    if (ch !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/**
 * The fields of a BIP-32 extended public key. Rejects a string whose checksum
 * is wrong, so a corrupted reply cannot become a key that funds are sent to.
 */
export async function decodeXpub(xpub: string): Promise<{ parentFingerprint: Uint8Array; publicKey: Uint8Array }> {
  const raw = base58Decode(xpub);
  const bad = () => new HardwareError("hardware_transport", "the device returned a malformed xpub");
  if (raw.length !== 82) throw bad();
  const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
  const check = await sha256(await sha256(raw.slice(0, 78)));
  if (!raw.slice(78).every((b, i) => b === check[i])) throw bad();
  const publicKey = raw.slice(45, 78);
  if (publicKey[0] !== 2 && publicKey[0] !== 3) throw bad();
  return { parentFingerprint: raw.slice(5, 9), publicKey };
}
