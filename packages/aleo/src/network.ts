import { AleoError } from "./errors";

export type AleoNetworkName = "mainnet" | "testnet";

export interface AleoNetworkConfig {
  readonly name: AleoNetworkName;
  /** Base REST endpoint (without trailing network segment), e.g. `https://edge.provable.com/api/v2`. */
  readonly rpcUrl: string;
  /** Base delegated prover endpoint (without trailing network segment), e.g. `https://edge.provable.com/api/prove`. */
  readonly proverUrl: string;
  /** Base record scanner endpoint (without trailing network segment), e.g. `https://edge.provable.com/api/scanner`. */
  readonly scannerUrl: string;
  /** ARC-22 stablecoin program ID. */
  readonly usdcxProgram: string;
  /** Immutable multi-record autojoin wrapper used with delegated proving (`join_3`..`join_10`). */
  readonly usdcxAutojoinProgram: string;
  /** Sealance freeze-list program ID paired with the stablecoin. */
  readonly freezelistProgram: string;
  /** Native credits program ID. */
  readonly creditsProgram: string;
  /** Default starting block height when registering a new USDCx record scan. */
  readonly usdcxStartBlock: number;
  /** Block explorer base URL for transaction links. */
  readonly explorerTxUrl: string;
}

export const PROVABLE_EDGE_RPC_URL = "https://edge.provable.com/api/v2";
export const PROVABLE_EDGE_PROVER_URL = "https://edge.provable.com/api/prove";
export const PROVABLE_EDGE_SCANNER_URL = "https://edge.provable.com/api/scanner";

/** Provable's mainnet block explorer transaction page (the `mainnet.` subdomain does not exist). */
export const ALEO_MAINNET_EXPLORER_TX_URL = "https://explorer.provable.com/transaction/";

/** Block height just before `usdcx_stablecoin.aleo` edition 0 deployment (14,277,382). */
export const ALEO_MAINNET_USDCX_START_BLOCK = 14_277_380;

export const ALEO_MAINNET: AleoNetworkConfig = Object.freeze({
  name: "mainnet",
  rpcUrl: PROVABLE_EDGE_RPC_URL,
  proverUrl: PROVABLE_EDGE_PROVER_URL,
  scannerUrl: PROVABLE_EDGE_SCANNER_URL,
  usdcxProgram: "usdcx_stablecoin.aleo",
  usdcxAutojoinProgram: "aj_usdcx_stablecoin_2_10.aleo",
  freezelistProgram: "usdcx_freezelist.aleo",
  creditsProgram: "credits.aleo",
  usdcxStartBlock: ALEO_MAINNET_USDCX_START_BLOCK,
  explorerTxUrl: ALEO_MAINNET_EXPLORER_TX_URL,
});

export const ALEO_TESTNET: AleoNetworkConfig = Object.freeze({
  name: "testnet",
  rpcUrl: PROVABLE_EDGE_RPC_URL,
  proverUrl: PROVABLE_EDGE_PROVER_URL,
  scannerUrl: PROVABLE_EDGE_SCANNER_URL,
  usdcxProgram: "test_usdcx_stablecoin.aleo",
  usdcxAutojoinProgram: "aj_test_usdcx_stablecoin_2_10.aleo",
  freezelistProgram: "test_usdcx_freezelist.aleo",
  creditsProgram: "credits.aleo",
  usdcxStartBlock: 0,
  explorerTxUrl: "https://testnet.explorer.provable.com/transaction/",
});

/** NEAR Intents 1-Click asset identifier for Aleo mainnet USDCx. */
export const NEAR_INTENTS_ALEO_USDCX_ASSET_ID = "nep141:aleo-usdcx.omft.near";

/** Empty Sealance freeze-list Merkle root (depth 16, zero frozen addresses). */
export const EMPTY_FREEZELIST_ROOT =
  "3642222252059314292809609689035560016959342421640560347114299934615987159853field";

/** USDCx uses 6 decimal places (1 USDCx = 1_000_000 micro-units). */
export const USDCX_DECIMALS = 6;
export const USDCX_SCALE = 1_000_000n;

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export function assertValidEndpointUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (error) {
    throw new AleoError("invalid_configuration", error);
  }
  const okProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!okProtocol) {
    throw new AleoError("invalid_configuration");
  }
  return raw.replace(/\/+$/, "");
}

export function freezeAleoNetwork(
  network: Partial<AleoNetworkConfig> & { name?: AleoNetworkName } = {},
): AleoNetworkConfig {
  const base = network.name === "testnet" ? ALEO_TESTNET : ALEO_MAINNET;
  const resolved: AleoNetworkConfig = {
    name: network.name ?? base.name,
    rpcUrl: assertValidEndpointUrl(network.rpcUrl ?? base.rpcUrl),
    proverUrl: assertValidEndpointUrl(network.proverUrl ?? base.proverUrl),
    scannerUrl: assertValidEndpointUrl(network.scannerUrl ?? base.scannerUrl),
    usdcxProgram: network.usdcxProgram ?? base.usdcxProgram,
    usdcxAutojoinProgram: network.usdcxAutojoinProgram ?? base.usdcxAutojoinProgram,
    freezelistProgram: network.freezelistProgram ?? base.freezelistProgram,
    creditsProgram: network.creditsProgram ?? base.creditsProgram,
    usdcxStartBlock: network.usdcxStartBlock ?? base.usdcxStartBlock,
    explorerTxUrl: assertValidEndpointUrl(network.explorerTxUrl ?? base.explorerTxUrl),
  };
  return Object.freeze(resolved);
}

/** Appends `/{network}` to a Provable base URL without doubling an existing segment. */
export function networkEndpoint(baseUrl: string, network: AleoNetworkName): string {
  const trimmed = baseUrl.replace(/\/+$/, "").replace(/\/(mainnet|testnet)$/, "");
  return `${trimmed}/${network}`;
}

/** Builds a properly slash-delimited block explorer transaction URL. */
export function aleoExplorerTxUrl(
  network: Pick<AleoNetworkConfig, "explorerTxUrl">,
  transactionId: string,
): string {
  return `${network.explorerTxUrl.replace(/\/+$/, "")}/${encodeURIComponent(transactionId)}`;
}
