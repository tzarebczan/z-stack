/**
 * One signer interface for Bitcoin-family PSBTs on Ledger, Trezor, Jade and
 * Keystone. A signer only moves bytes to and from the device: build the PSBT
 * and verify every returned signature in the wallet engine.
 */

export * from "./types";
export { decodeCborPrefix, encodeCbor, type CborValue } from "./cbor";
export {
  JADE_USB_FILTERS,
  jadeClient,
  jadeSigner,
  webSerialJade,
  type JadeClient,
  type JadeHttpRequest,
  type JadeOptions,
  type JadeTransport,
} from "./jade";
export { keystoneSigner, type KeystoneFlow } from "./keystone";
export { ledgerSigner, type LedgerBitcoinApp, type LedgerPolicyOptions } from "./ledger";
export { trezorSigner, type TrezorConnectLike } from "./trezor";
