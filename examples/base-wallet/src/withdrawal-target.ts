import type { Chain, PublicClient, Transport } from "viem";
import type { FinalizeWithdrawalParameters } from "viem/op-stack";
import {
  BASE_MAINNET,
  BASE_SEPOLIA,
  freezeBaseNetwork,
  type BaseNetwork,
} from "@z-stack/base";

type Expect<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;
type WithdrawalTarget<T> = Extract<T, { targetChain: unknown }> extends { targetChain: infer Target }
  ? Target
  : never;

type _Mainnet = Expect<
  Assignable<typeof BASE_MAINNET.chain, WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>>
>;
type _Sepolia = Expect<
  Assignable<typeof BASE_SEPOLIA.chain, WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>>
>;
type _MainnetBridge = Expect<
  Assignable<typeof BASE_MAINNET.chain.contracts.l2StandardBridge, { readonly address: `0x${string}` }>
>;
type _SepoliaOracle = Expect<
  Assignable<typeof BASE_SEPOLIA.chain.contracts.gasPriceOracle, { readonly address: `0x${string}` }>
>;
type _MainnetDeposit = Expect<
  Assignable<
    Extract<
      Awaited<ReturnType<PublicClient<Transport, typeof BASE_MAINNET.chain>["getTransaction"]>>,
      { type: "deposit" }
    >["mint"],
    bigint | undefined
  >
>;
type _MainnetBlockTime = Expect<Assignable<typeof BASE_MAINNET.chain.blockTime, number>>;
type _MainnetSerializer = Expect<
  Assignable<ReturnType<typeof BASE_MAINNET.chain.serializers.transaction>, `0x${string}`>
>;
type _MainnetBlockFormatter = typeof BASE_MAINNET.chain.formatters.block.format;
type _SepoliaBlockFormatter = typeof BASE_SEPOLIA.chain.formatters.block.format;
type _Normalized = Expect<
  Assignable<
    ReturnType<typeof freezeBaseNetwork>["chain"],
    WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>
  >
>;
type _WithdrawalTargets = [
  _Mainnet,
  _Sepolia,
  _MainnetBridge,
  _SepoliaOracle,
  _MainnetDeposit,
  _MainnetBlockTime,
  _MainnetSerializer,
  _MainnetBlockFormatter,
  _SepoliaBlockFormatter,
  _Normalized,
];

const chainLiteral = {
  chain: {
    id: 84532,
    name: "Base Sepolia",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: ["https://sepolia.base.org"] } },
    blockExplorers: { default: { name: "Basescan", url: "https://sepolia.basescan.org" } },
    testnet: true,
  },
  usdc: BASE_SEPOLIA.usdc,
  rpcUrl: "http://127.0.0.1:8545",
} satisfies BaseNetwork;

void freezeBaseNetwork;
void 0 as unknown as _WithdrawalTargets;
void chainLiteral;
