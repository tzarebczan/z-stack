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
  HardwareError,
  parsePath,
  type BitcoinNetwork,
  type BitcoinSigner,
  type InputSignature,
  type SignPsbtRequest,
} from "./types";

type Response<T> = { success: true; payload: T } | { success: false; payload: { error: string; code?: string } };

/** The parts of `@trezor/connect` this adapter calls. */
export type TrezorConnectLike = {
  getPublicKey(params: { path: number[]; coin?: string; showOnTrezor?: boolean }): Promise<
    Response<{ xpub: string; fingerprint: number; publicKey: string; depth: number }>
  >;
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
  const { error, code } = response.payload;
  if (code === "Failure_ActionCancelled" || code === "Method_Cancel" || code === "Method_Interrupted") {
    throw new HardwareError("hardware_cancelled", error);
  }
  if (code === "Device_NotFound" || code === "Transport_Missing" || code === "Device_Disconnected") {
    throw new HardwareError("hardware_transport", error);
  }
  throw new HardwareError("hardware_rejected", error);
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
        // Read only by firmware built with single-key P2WSH signing; stock firmware ignores it.
        ...(input.scriptType === "p2wsh" ? { witness_script: input.witnessScript } : {}),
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
      const signatures: InputSignature[] = [];
      for (const [inputIndex, input] of tx.inputs.entries()) {
        const key = unwrap(await connect.getPublicKey({ path: parsePath(input.path), coin: request.coin ?? COIN[request.network] }));
        // Trezor returns bare DER; every input here signs SIGHASH_ALL.
        signatures.push({ inputIndex, publicKey: key.publicKey, signature: `${signed.signatures[inputIndex]!}01` });
      }
      return { signatures };
    },
  };
}
