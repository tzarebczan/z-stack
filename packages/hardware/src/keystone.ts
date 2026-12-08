/**
 * Keystone. Air-gapped: the wallet shows the PSBT as an animated QR code (UR
 * type `crypto-psbt`) and scans the signed PSBT back. The QR flow belongs to
 * the app; this adapter gives it the common signer shape.
 */

import { HardwareError, type AccountView, type BitcoinSigner, type SignPsbtRequest } from "./types";

export type KeystoneFlow = {
  /** The account the user scanned from the device (`crypto-hdkey` or `crypto-account`). */
  account: AccountView;
  /** Show `psbt` to the device and resolve with the PSBT it signed. */
  sign(psbt: Uint8Array, request: SignPsbtRequest): Promise<Uint8Array>;
};

export function keystoneSigner(flow: KeystoneFlow): BitcoinSigner {
  return {
    device: "keystone",
    fingerprint: async () => flow.account.fingerprint,
    xpub: async (path) => {
      if (path !== flow.account.path) {
        throw new HardwareError("hardware_unsupported", `scan the Keystone account at ${path} first`);
      }
      return flow.account.xpub;
    },
    signMessage: async () => {
      throw new HardwareError("hardware_unsupported", "message signing over QR is not wired up for Keystone");
    },
    signPsbt: async (request) => ({ psbt: await flow.sign(request.psbt, request) }),
  };
}
