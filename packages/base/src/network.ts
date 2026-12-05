import { BaseError } from "./errors";
import { getAddress, isAddress, zeroAddress, type Address, type Chain, type PublicClient, type Transport } from "viem";
import { base, baseSepolia } from "viem/chains";
import type {
  FinalizeWithdrawalParameters,
  GetGamesParameters,
  GetTimeToFinalizeParameters,
} from "viem/op-stack";

/** Chain fields that stay assignable to the Chain type of viem 2.58.10. */
export interface BaseChainDefinition {
  readonly id: number;
  readonly name: string;
  readonly nativeCurrency: {
    readonly name: string;
    readonly symbol: string;
    readonly decimals: number;
  };
  readonly rpcUrls: {
    readonly default: { readonly http: readonly string[] };
  };
}

// Clone only library-owned chain definitions; never freeze viem's shared globals.
function snapshot<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map(snapshot)) as T;
  if (value && typeof value === "object")
    return Object.freeze(
      Object.fromEntries(Object.entries(value).map(([key, child]) => [key, snapshot(child)])),
    ) as T;
  return value;
}

/** Preset metadata viem 2.58.10 carries at runtime. Inputs stay `BaseChainDefinition`. */
export interface BaseChainPreset extends BaseChainDefinition {
  readonly blockExplorers: {
    readonly default: {
      readonly name: string;
      readonly url: string;
      readonly apiUrl?: string | undefined;
    };
    readonly [key: string]: {
      readonly name: string;
      readonly url: string;
      readonly apiUrl?: string | undefined;
    };
  };
  /**
   * `multicall3` is one address. Portal, standard bridge, dispute game factory,
   * and output oracle are keyed by the L1 source id: Ethereum mainnet for Base,
   * Sepolia for Base Sepolia. The OP Stack predeploys are single addresses.
   * The transaction formatter keeps a Base deposit typed. The block formatter,
   * serializer, and block time stay so a caller can format a raw block, encode
   * an OP Stack transaction, and pace polling. Receipt formatters stay out, so
   * `l1Fee` is not part of this type; a client that needs it uses viem's
   * `base` or `baseSepolia` object.
   */
  readonly blockTime: (typeof base)["blockTime"];
  readonly formatters: {
    readonly transaction: (typeof base)["formatters"]["transaction"];
    readonly block: (typeof base)["formatters"]["block"];
  };
  readonly serializers: {
    readonly transaction: (typeof base)["serializers"]["transaction"];
  };
  readonly contracts: {
    readonly multicall3: BaseSourceContract;
    readonly portal: BaseSourceContracts;
    readonly l1StandardBridge: BaseSourceContracts;
    readonly disputeGameFactory: BaseSourceContracts;
    readonly l2OutputOracle: BaseSourceContracts;
  } & OpStackPredeploys;
  readonly sourceId: number;
  readonly testnet?: boolean | undefined;
}

type BaseSourceContract = {
  readonly address: Address;
  readonly blockCreated?: number | undefined;
};

type BaseSourceContracts = {
  readonly [sourceId: number]: BaseSourceContract | undefined;
};

type RequiredSourceContracts<Id extends number> = {
  readonly [Key in Id]: BaseSourceContract;
};

/** OP Stack predeploys. One address each, not keyed by an L1 source id. */
type PredeployContract = {
  readonly address: Address;
};

type OpStackPredeploys = {
  readonly gasPriceOracle: PredeployContract;
  readonly l1Block: PredeployContract;
  readonly l2CrossDomainMessenger: PredeployContract;
  readonly l2Erc721Bridge: PredeployContract;
  readonly l2StandardBridge: PredeployContract;
  readonly l2ToL1MessagePasser: PredeployContract;
};

/**
 * Contract map for one L1 source id. No numeric index: an index that includes
 * `undefined` is not a viem withdrawal target when the L1 client is `Chain`.
 */
type NamedContracts<Id extends number> = {
  readonly multicall3: BaseSourceContract;
  readonly portal: RequiredSourceContracts<Id>;
  readonly l1StandardBridge: RequiredSourceContracts<Id>;
  readonly disputeGameFactory: RequiredSourceContracts<Id>;
  readonly l2OutputOracle: RequiredSourceContracts<Id>;
} & OpStackPredeploys;

/**
 * Preset whose L1 contract entries for `Id` are present. The map is the exact
 * keyed `NamedContracts` shape, so a known source id stays a withdrawal target.
 */
export type BasePresetChain<Id extends number> = Omit<BaseChainPreset, "contracts" | "sourceId"> & {
  readonly sourceId: Id;
  readonly contracts: NamedContracts<Id>;
};

/** Library-owned chain output. Callers may pass a full viem chain; it is replaced. */
export interface BaseFrozenNetwork extends Omit<BaseNetwork, "chain"> {
  readonly chain: BaseMainnetChain | BaseSepoliaChain;
}

export type BaseFrozenChain = Omit<BaseFrozenNetwork, "rpcUrl">;

export interface BaseNetwork {
  /** A viem chain literal is accepted. Construction keeps only the chain id. */
  readonly chain: Chain;
  readonly usdc: Address;
  /** Explicit provider choice. Never put a privileged API key here. */
  readonly rpcUrl: string;
}

export type BaseChain = Omit<BaseNetwork, "rpcUrl">;

/** Named mainnet preset. The chain id stays the literal `8453`. */
export type BaseMainnetChain = Omit<BaseChainPreset, "contracts" | "sourceId" | "id"> & {
  readonly id: 8453;
  readonly sourceId: 1;
  readonly contracts: NamedContracts<1>;
};
/** Named Sepolia preset. The chain id stays the literal `84532`, and `testnet` stays `true`. */
export type BaseSepoliaChain = Omit<BaseChainPreset, "contracts" | "sourceId" | "id" | "testnet"> & {
  readonly id: 84532;
  readonly sourceId: 11155111;
  readonly testnet: true;
  readonly contracts: NamedContracts<11155111>;
};

export const BASE_MAINNET: {
  readonly chain: BaseMainnetChain;
  readonly usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
} = Object.freeze({
  // viem's Chain type is not shared across releases. The built-in objects have this metadata.
  chain: snapshot(base) as BaseMainnetChain,
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
});
export const BASE_SEPOLIA: {
  readonly chain: BaseSepoliaChain;
  readonly usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
} = Object.freeze({
  chain: snapshot(baseSepolia) as BaseSepoliaChain,
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
});

export function freezeBaseChain(input: BaseChain): Readonly<BaseFrozenChain> {
  const chain = input.chain.id === 8453 ? base : input.chain.id === 84532 ? baseSepolia : undefined;
  if (!chain || !isAddress(input.usdc) || getAddress(input.usdc) === zeroAddress)
    throw new Error("Choose Base or Base Sepolia and an explicit USDC contract.");
  // Use the built-in chain definition; caller mutations cannot change the signing chain.
  return Object.freeze({
    chain: snapshot({ ...chain, id: input.chain.id }) as BaseMainnetChain | BaseSepoliaChain,
    usdc: getAddress(input.usdc),
  });
}

export function freezeBaseNetwork(input: BaseNetwork): Readonly<BaseFrozenNetwork> {
  if (typeof input.rpcUrl !== "string" || !input.rpcUrl)
    throw new BaseError("invalid_configuration");
  let url: URL;
  try {
    url = new URL(input.rpcUrl);
  } catch (cause) {
    throw new BaseError("invalid_configuration", cause);
  }
  if (
    url.username ||
    url.password ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new BaseError("invalid_configuration");
  return Object.freeze({ ...freezeBaseChain(input), rpcUrl: input.rpcUrl });
}

type Expect<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;
type WithdrawalTarget<T> = Extract<T, { targetChain: unknown }> extends { targetChain: infer Target }
  ? Target
  : never;

type _MainnetWithdrawal = Expect<
  Assignable<BaseMainnetChain, WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>>
>;
type _SepoliaWithdrawal = Expect<
  Assignable<BaseSepoliaChain, WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>>
>;
type _MainnetGames = Expect<
  Assignable<BaseMainnetChain, WithdrawalTarget<GetGamesParameters<Chain>>>
>;
type _SepoliaGames = Expect<
  Assignable<BaseSepoliaChain, WithdrawalTarget<GetGamesParameters<Chain>>>
>;
type _MainnetFinalize = Expect<
  Assignable<BaseMainnetChain, WithdrawalTarget<GetTimeToFinalizeParameters<Chain>>>
>;
type _SepoliaFinalize = Expect<
  Assignable<BaseSepoliaChain, WithdrawalTarget<GetTimeToFinalizeParameters<Chain>>>
>;
type _MainnetPredeploy = Expect<
  Assignable<BaseMainnetChain["contracts"]["l2StandardBridge"], { readonly address: Address }>
>;
type _SepoliaPredeploy = Expect<
  Assignable<BaseSepoliaChain["contracts"]["gasPriceOracle"], { readonly address: Address }>
>;
type DepositTransaction = Extract<
  Awaited<ReturnType<PublicClient<Transport, BaseMainnetChain>["getTransaction"]>>,
  { type: "deposit" }
>;
type _DepositMint = Expect<Assignable<bigint | undefined, DepositTransaction["mint"]>>;
type _MainnetBlockTime = Expect<Assignable<BaseMainnetChain["blockTime"], number>>;
type _SepoliaBlockTime = Expect<Assignable<BaseSepoliaChain["blockTime"], number>>;
type _MainnetSerializer = Expect<
  Assignable<
    BaseMainnetChain["serializers"]["transaction"],
    (typeof base)["serializers"]["transaction"]
  >
>;
type _MainnetBlockFormatter = Expect<
  Assignable<BaseMainnetChain["formatters"]["block"], (typeof base)["formatters"]["block"]>
>;
type _SepoliaBlockFormatter = Expect<
  Assignable<
    BaseSepoliaChain["formatters"]["block"],
    (typeof baseSepolia)["formatters"]["block"]
  >
>;
type _FrozenWithdrawal = Expect<
  Assignable<BaseFrozenNetwork["chain"], WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>>
>;
type _PresetMainnetWithdrawal = Expect<
  Assignable<BasePresetChain<1>, WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>>
>;
type _PresetSepoliaWithdrawal = Expect<
  Assignable<BasePresetChain<11155111>, WithdrawalTarget<FinalizeWithdrawalParameters<Chain>>>
>;
type _SepoliaDeposit = Expect<
  Assignable<
    Extract<
      Awaited<ReturnType<PublicClient<Transport, BaseSepoliaChain>["getTransaction"]>>,
      { type: "deposit" }
    >["mint"],
    bigint | undefined
  >
>;
type _WithdrawalTargets = [
  _MainnetWithdrawal,
  _SepoliaWithdrawal,
  _MainnetGames,
  _SepoliaGames,
  _MainnetFinalize,
  _SepoliaFinalize,
  _MainnetPredeploy,
  _SepoliaPredeploy,
  _DepositMint,
  _SepoliaDeposit,
  _MainnetBlockTime,
  _SepoliaBlockTime,
  _MainnetSerializer,
  _MainnetBlockFormatter,
  _SepoliaBlockFormatter,
  _FrozenWithdrawal,
  _PresetMainnetWithdrawal,
  _PresetSepoliaWithdrawal,
];
void 0 as unknown as _WithdrawalTargets;

const _chainLiteral = {
  chain: {
    id: 84532,
    name: "Base Sepolia",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: ["https://sepolia.base.org"] } },
    blockExplorers: { default: { name: "Basescan", url: "https://sepolia.basescan.org" } },
    testnet: true,
  },
  usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  rpcUrl: "http://127.0.0.1:8545",
} satisfies BaseNetwork;
void _chainLiteral;
