/**
 * Ledger, Bitcoin app 2.1+. The app signs under a wallet policy and reads the
 * PSBT through a Merkle-proof protocol that `ledger-bitcoin` implements; this
 * adapter takes its client so the package stays dependency-free.
 *
 * ```ts
 * import TransportWebHID from "@ledgerhq/hw-transport-webhid";
 * import { AppClient, DefaultWalletPolicy } from "ledger-bitcoin";
 * const app = new AppClient(await TransportWebHID.create());
 * const ledger = ledgerSigner(app, (template, key) => new DefaultWalletPolicy(template, key));
 * ```
 */

import { compactSignature, HardwareError, toHex, type BitcoinSigner, type InputSignature, type SignPsbtRequest } from "./types";

/** The parts of `ledger-bitcoin`'s `AppClient` this adapter calls. */
export type LedgerBitcoinApp<Policy> = {
  getMasterFingerprint(): Promise<string>;
  getExtendedPubkey(path: string, display?: boolean): Promise<string>;
  signPsbt(
    psbt: string,
    policy: Policy,
    hmac: Uint8Array | null,
  ): Promise<[number, { pubkey: Uint8Array; signature: Uint8Array; tapleafHash?: Uint8Array }][]>;
  /** Base64 of the 65-byte recoverable signature. `ledger-bitcoin` takes the message as a `Buffer`. */
  signMessage(message: Uint8Array, path: string): Promise<string>;
};

export type LedgerPolicyOptions<Policy> = {
  /**
   * The policy to sign under and the HMAC the device issued when the user
   * registered it. Defaults to the standard single-key policy for the
   * request's account path, which needs no registration.
   */
  policy?: (request: SignPsbtRequest) => { policy: Policy; hmac: Uint8Array | null };
};

const TEMPLATES: Record<string, string> = { "44": "pkh(@0/**)", "49": "sh(wpkh(@0/**))", "84": "wpkh(@0/**)", "86": "tr(@0/**)" };

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

const statusOf = (e: unknown): number | undefined =>
  typeof e === "object" && e !== null && "statusCode" in e && typeof e.statusCode === "number" ? e.statusCode : undefined;

function failure(e: unknown): HardwareError {
  if (e instanceof HardwareError) return e;
  const status = statusOf(e);
  const message = e instanceof Error ? e.message : String(e);
  if (status === 0x6985) return new HardwareError("hardware_cancelled", "rejected on the Ledger", { cause: e });
  if (status === 0x5515 || status === 0x6982) return new HardwareError("hardware_locked", "unlock the Ledger", { cause: e });
  if (status === 0x6d00 || status === 0x6e00 || status === 0x6e01 || status === 0x6511) {
    return new HardwareError("hardware_unsupported", "open the Bitcoin app on the Ledger", { cause: e });
  }
  return new HardwareError(status === undefined ? "hardware_transport" : "hardware_rejected", message, { cause: e });
}

export function ledgerSigner<Policy>(
  app: LedgerBitcoinApp<Policy>,
  makePolicy: (descriptorTemplate: string, keyInfo: string) => Policy,
  options: LedgerPolicyOptions<Policy> = {},
): BitcoinSigner {
  const standard = (request: SignPsbtRequest) => {
    const account = request.account;
    if (!account) throw new HardwareError("hardware_unsupported", "a Ledger needs the account the PSBT spends from");
    const purpose = account.path.split("/")[1]?.replace(/['hH]$/, "") ?? "";
    const template = TEMPLATES[purpose];
    if (!template) throw new HardwareError("hardware_unsupported", `no standard Ledger policy for ${account.path}`);
    const origin = account.path.replace(/^m\//, "").replace(/[hH]/g, "'");
    return { policy: makePolicy(template, `[${account.fingerprint}/${origin}]${account.xpub}`), hmac: null };
  };
  return {
    device: "ledger",
    fingerprint: () => app.getMasterFingerprint().catch((e: unknown) => Promise.reject(failure(e))),
    xpub: (path) => app.getExtendedPubkey(path, false).catch((e: unknown) => Promise.reject(failure(e))),
    signMessage: (path, message) =>
      app.signMessage(new TextEncoder().encode(message), path).then(compactSignature, (e: unknown) => Promise.reject(failure(e))),
    signPsbt: async (request) => {
      const { policy, hmac } = (options.policy ?? standard)(request);
      try {
        const signed = await app.signPsbt(base64(request.psbt), policy, hmac);
        const signatures: InputSignature[] = signed.map(([inputIndex, sig]) => ({
          inputIndex,
          publicKey: toHex(sig.pubkey),
          signature: toHex(sig.signature),
          ...(sig.tapleafHash ? { leafHash: toHex(sig.tapleafHash) } : {}),
        }));
        return { signatures };
      } catch (e) {
        throw failure(e);
      }
    },
  };
}
