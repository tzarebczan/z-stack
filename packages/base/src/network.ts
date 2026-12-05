import { BaseError } from "./errors";
import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { base, baseSepolia } from "viem/chains";

/** Chain fields that stay assignable to the Chain type of viem 2.44 and 2.58. */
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

/** Preset metadata both viem releases still carry at runtime. Inputs stay `BaseChainDefinition`. */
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
   * `multicall3` is one address. `portal` and `l1StandardBridge` are keyed by
   * the L1 source id: Ethereum mainnet for Base, Sepolia for Base Sepolia.
   * OP Stack receipt formatters are not in this type. A client that needs
   * `l1Fee` uses viem's `base` or `baseSepolia` object.
   */
  readonly contracts: {
    readonly multicall3: {
      readonly address: Address;
      readonly blockCreated?: number | undefined;
    };
    readonly portal: {
      readonly [sourceId: number]:
        | {
            readonly address: Address;
            readonly blockCreated?: number | undefined;
          }
        | undefined;
    };
    readonly l1StandardBridge: {
      readonly [sourceId: number]:
        | {
            readonly address: Address;
            readonly blockCreated?: number | undefined;
          }
        | undefined;
    };
  };
  readonly sourceId: number;
  readonly testnet?: boolean | undefined;
}

/** Preset whose portal entry for `Id` is present. */
export type BasePresetChain<Id extends number> = BaseChainPreset & {
  readonly sourceId: Id;
  readonly contracts: BaseChainPreset["contracts"] & {
    readonly portal: {
      readonly [Key in Id]: {
        readonly address: Address;
        readonly blockCreated?: number | undefined;
      };
    };
    readonly l1StandardBridge: {
      readonly [Key in Id]: {
        readonly address: Address;
        readonly blockCreated?: number | undefined;
      };
    };
  };
};

/** Library-owned chain output. Inputs stay `BaseChainDefinition`. */
export interface BaseFrozenNetwork extends BaseNetwork {
  readonly chain: BaseChainPreset;
}

export type BaseFrozenChain = Omit<BaseFrozenNetwork, "rpcUrl">;

export interface BaseNetwork {
  readonly chain: BaseChainDefinition;
  readonly usdc: Address;
  /** Explicit provider choice. Never put a privileged API key here. */
  readonly rpcUrl: string;
}

export type BaseChain = Omit<BaseNetwork, "rpcUrl">;

/** Named mainnet preset. The chain id stays the literal `8453`. */
export type BaseMainnetChain = BasePresetChain<1> & {
  readonly id: 8453;
};
/** Named Sepolia preset. The chain id stays the literal `84532`, and `testnet` stays `true`. */
export type BaseSepoliaChain = BasePresetChain<11155111> & {
  readonly id: 84532;
  readonly testnet: true;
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
    chain: snapshot({ ...chain, id: input.chain.id }) as BaseChainPreset,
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
