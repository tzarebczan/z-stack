import { NETWORK, TEST_NETWORK, type BTC_NETWORK } from "@scure/btc-signer/utils.js";

export interface BitcoinNetwork {
  readonly name: "mainnet" | "testnet" | "regtest";
  /** SLIP-44 coin type of the account path: 0 on mainnet, 1 on every test network. */
  readonly coinType: 0 | 1;
  /** Address prefixes. */
  readonly encoding: BTC_NETWORK;
  /** BIP-32 version bytes of extended keys (xpub/xprv or tpub/tprv). */
  readonly versions: { readonly public: number; readonly private: number };
}

const testVersions = Object.freeze({ public: 0x043587cf, private: 0x04358394 });

export const BITCOIN_MAINNET: BitcoinNetwork = Object.freeze({
  name: "mainnet",
  coinType: 0,
  encoding: NETWORK,
  versions: Object.freeze({ public: 0x0488b21e, private: 0x0488ade4 }),
});
/** Testnet3, testnet4 and signet share address prefixes and key versions. */
export const BITCOIN_TESTNET: BitcoinNetwork = Object.freeze({
  name: "testnet",
  coinType: 1,
  encoding: TEST_NETWORK,
  versions: testVersions,
});
export const BITCOIN_REGTEST: BitcoinNetwork = Object.freeze({
  name: "regtest",
  coinType: 1,
  encoding: Object.freeze({ ...TEST_NETWORK, bech32: "bcrt" }),
  versions: testVersions,
});
