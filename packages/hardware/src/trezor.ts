/**
 * Trezor. Its firmware signs a transaction it is fed field by field, not a
 * PSBT, so the request must carry the decoded `tx`. This adapter takes a
 * `@trezor/connect` instance so the package stays dependency-free.
 *
 * ```ts
 * import TrezorConnect from "@trezor/connect-web";
 * await TrezorConnect.init({ manifest: { appUrl, email, appName } });
 * const trezor = trezorSigner(TrezorConnect);
 * ```
 */

import {
  compactSignature,
  fromHex,
  HardwareError,
  parsePath,
  toHex,
  type BitcoinNetwork,
  type BitcoinSigner,
  type InputSignature,
  type SignPsbtRequest,
} from "./types";

type Response<T> = { success: true; payload: T } | { success: false; payload: { error: string; code?: string } };

type PublicKey = { xpub: string; fingerprint: number; publicKey: string; depth: number };
type PublicKeyParams = { path: number[]; coin?: string; showOnTrezor?: boolean };

/** The parts of `@trezor/connect` this adapter calls. */
export type TrezorConnectLike = {
  getPublicKey(params: PublicKeyParams): Promise<Response<PublicKey>>;
  /** Several keys in one request, so Connect opens one window for all of them. */
  getPublicKey(params: { bundle: PublicKeyParams[] }): Promise<Response<PublicKey[]>>;
  signMessage(params: { path: number[]; message: string; coin: string }): Promise<Response<{ address: string; signature: string }>>;
  signTransaction(params: {
    coin: string;
    inputs: unknown[];
    outputs: unknown[];
    refTxs?: unknown[];
    locktime: number;
    version: number;
    push: false;
    serialize: boolean;
  }): Promise<Response<{ signatures: string[]; serializedTx?: string }>>;
};

const COIN: Record<BitcoinNetwork, string> = { mainnet: "btc", testnet: "test", regtest: "regtest" };

function unwrap<T>(response: Response<T>): T {
  if (response.success) return response.payload;
  // Closing the Suite window can leave a failure with no payload at all.
  const payload = response.payload as { error?: string; code?: string } | undefined;
  if (payload === undefined) throw new HardwareError("hardware_cancelled", "the Trezor window was closed");
  const { error = "the Trezor request failed", code } = payload;
  if (code === "Failure_ActionCancelled" || code === "Method_Cancel" || code === "Method_Interrupted") {
    throw new HardwareError("hardware_cancelled", error);
  }
  if (code === "Device_NotFound" || code === "Transport_Missing" || code === "Device_Disconnected") {
    throw new HardwareError("hardware_transport", error);
  }
  throw new HardwareError("hardware_rejected", error);
}

/**
 * The public key in each input's witness of a serialized segwit transaction, or `null` if it is not
 * one whose inputs are all `<signature> <public key>`.
 */
function witnessPublicKeys(hex: string, inputs: number): string[] | null {
  let bytes: Uint8Array;
  try {
    bytes = fromHex(hex);
  } catch {
    return null;
  }
  let at = 4;
  const varint = (): number => {
    const first = bytes[at++];
    if (first === undefined) return NaN;
    if (first < 0xfd) return first;
    const width = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
    let value = 0;
    for (let i = 0; i < width; i++) value += (bytes[at + i] ?? NaN) * 2 ** (8 * i);
    at += width;
    return value;
  };
  if (bytes[at] !== 0 || bytes[at + 1] !== 1) return null;
  at += 2;
  if (varint() !== inputs) return null;
  for (let i = 0; i < inputs; i++) {
    at += 36;
    const script = varint();
    at += script + 4;
  }
  const outputs = varint();
  for (let i = 0; i < outputs; i++) {
    at += 8;
    const script = varint();
    at += script;
  }
  const keys: string[] = [];
  for (let i = 0; i < inputs; i++) {
    if (varint() !== 2) return null;
    const signature = varint();
    at += signature;
    const length = varint();
    if (length !== 33 || !(at + length <= bytes.length)) return null;
    keys.push(toHex(bytes.subarray(at, at + length)));
    at += length;
  }
  return keys;
}

export function trezorSigner(connect: TrezorConnectLike): BitcoinSigner {
  return {
    device: "trezor",
    // Any hardened child's xpub carries the master fingerprint as its parent fingerprint. No coin is
    // named: with one, Connect refuses a path shorter than three components.
    fingerprint: async () => {
      const child = unwrap(await connect.getPublicKey({ path: parsePath("m/0'") }));
      return (child.fingerprint >>> 0).toString(16).padStart(8, "0");
    },
    xpub: async (path, network) => unwrap(await connect.getPublicKey({ path: parsePath(path), coin: COIN[network] })).xpub,
    account: async (path, network) => {
      const keys = unwrap(await connect.getPublicKey({ bundle: [{ path: parsePath("m/0'") }, { path: parsePath(path), coin: COIN[network] }] }));
      const [child, account] = keys;
      if (keys.length !== 2 || child === undefined || account === undefined) {
        throw new HardwareError("hardware_transport", "the Trezor did not return the account's keys");
      }
      return { fingerprint: (child.fingerprint >>> 0).toString(16).padStart(8, "0"), xpub: account.xpub };
    },
    signMessage: async (path, message, network) =>
      compactSignature(unwrap(await connect.signMessage({ path: parsePath(path), message, coin: COIN[network] })).signature),
    signPsbt: async (request: SignPsbtRequest) => {
      const tx = request.tx;
      if (!tx) throw new HardwareError("hardware_unsupported", "a Trezor needs the decoded transaction");
      const custom = tx.inputs.some((input) => input.scriptType === "p2wsh");
      const inputs = tx.inputs.map((input) => ({
        address_n: parsePath(input.path),
        prev_hash: input.txid,
        prev_index: input.vout,
        amount: input.amount,
        sequence: input.sequence,
        script_type: "SPENDWITNESS",
        // A PQSB lock. Firmware built to sign one reads it; stock firmware refuses the input.
        ...(input.scriptType === "p2wsh" ? { script_pubkey: input.scriptPubkey } : {}),
      }));
      const outputs = tx.outputs.map((output) => {
        if (output.opReturn !== undefined) return { op_return_data: output.opReturn, amount: "0", script_type: "PAYTOOPRETURN" };
        if (output.changePath !== undefined) {
          return { address_n: parsePath(output.changePath), amount: output.amount, script_type: "PAYTOWITNESS" };
        }
        if (output.address === undefined) throw new HardwareError("hardware_unsupported", "an output has no address");
        return { address: output.address, amount: output.amount, script_type: "PAYTOADDRESS" };
      });
      const signed = unwrap(
        await connect.signTransaction({
          coin: request.coin ?? COIN[request.network],
          inputs,
          outputs,
          ...(tx.prevTxs && tx.prevTxs.length > 0
            ? {
                refTxs: tx.prevTxs.map((prev) => ({
                  hash: prev.txid,
                  version: prev.version,
                  lock_time: prev.locktime,
                  inputs: prev.inputs.map((input) => ({
                    prev_hash: input.txid,
                    prev_index: input.vout,
                    script_sig: input.scriptSig,
                    sequence: input.sequence,
                  })),
                  bin_outputs: prev.outputs.map((output) => ({ amount: output.amount, script_pubkey: output.scriptPubkey })),
                })),
              }
            : {}),
          locktime: tx.locktime,
          version: tx.version,
          push: false,
          // The device cannot assemble a witness it does not know the shape of.
          serialize: !custom,
        }),
      );
      if (signed.signatures.length !== tx.inputs.length) {
        throw new HardwareError("hardware_rejected", "the Trezor signed a different number of inputs");
      }
      // The signed transaction already names each input's key. Asking the device would be a second
      // request, and Connect in a browser opens a window per request, which a popup blocker stops.
      const known = tx.inputs.map((input) => input.publicKey);
      let publicKeys: (string | undefined)[] | null = known.every((key) => key !== undefined)
        ? known
        : signed.serializedTx === undefined
          ? null
          : witnessPublicKeys(signed.serializedTx, tx.inputs.length);
      if (publicKeys === null) {
        const coin = request.coin ?? COIN[request.network];
        const keys = unwrap(await connect.getPublicKey({ bundle: tx.inputs.map((input) => ({ path: parsePath(input.path), coin })) }));
        if (keys.length !== tx.inputs.length) throw new HardwareError("hardware_transport", "the Trezor did not return every input's key");
        publicKeys = keys.map((key) => key.publicKey);
      }
      // Trezor returns bare DER; every input here signs SIGHASH_ALL.
      const signatures: InputSignature[] = tx.inputs.map((_, inputIndex) => ({
        inputIndex,
        publicKey: publicKeys[inputIndex]!,
        signature: `${signed.signatures[inputIndex]!}01`,
      }));
      return { signatures };
    },
  };
}
