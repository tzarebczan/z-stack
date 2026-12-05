import type { Address, Hash, Hex } from "viem";

/** Block fields this flow reads. Pending blocks may omit both. */
export interface BaseBlock {
  number: bigint | null;
  hash: Hash | null;
}

/** Receipt fields settlement checks. A full viem receipt is assignable to this. */
export interface BaseLog {
  address: Address;
  data: Hex;
  topics: readonly Hex[];
  logIndex: number | null;
  removed?: boolean;
  transactionHash: Hash | null;
  blockHash: Hash | null;
  blockNumber: bigint | null;
}

export interface BaseReceipt {
  status: "success" | "reverted";
  transactionHash: Hash;
  blockHash: Hash;
  blockNumber: bigint;
  logs: readonly BaseLog[];
}

/**
 * Actions the sponsored transfer flow calls. Each method is an overload of the
 * arguments this flow actually passes, so a viem client from another release
 * stays assignable. Indexed `PublicClient` methods follow one viem version.
 * `readContract` and `getBlock` are properties: method parameters are bivariant,
 * so an adapter that accepts only `entryPoint`, or only `latest`, would otherwise
 * type-check and then fail when readiness reads `getNonce` or settlement reads
 * `finalized`.
 */
export interface BasePublicClient {
  getChainId(): Promise<number>;
  readonly getBlock: (
    args:
      | { blockTag: "latest" | "finalized" | "pending" }
      | { blockNumber: bigint },
  ) => Promise<BaseBlock>;
  getCode(args: { address: Address; blockNumber?: bigint }): Promise<Hex | undefined>;
  readonly readContract: (args: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }) => Promise<unknown>;
  getTransactionCount(args: { address: Address; blockNumber: bigint }): Promise<number>;
  getTransactionCount(args: { address: Address; blockTag: "pending" }): Promise<number>;
  getTransactionReceipt(args: { hash: Hash }): Promise<BaseReceipt>;
  estimateFeesPerGas(): Promise<{ maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }>;
}

type Expect<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;
type _RejectsEntryPointOnlyRead = Expect<
  Assignable<
    (args: {
      address: Address;
      abi: readonly unknown[];
      functionName: "entryPoint";
    }) => Promise<unknown>,
    BasePublicClient["readContract"]
  > extends false
    ? true
    : false
>;
type _AcceptsReadContract = Expect<
  Assignable<
    (args: {
      address: Address;
      abi: readonly unknown[];
      functionName: string;
      args?: readonly unknown[];
      blockNumber?: bigint;
    }) => Promise<unknown>,
    BasePublicClient["readContract"]
  >
>;
type _RejectsMissingFinalizedBlock = Expect<
  Assignable<
    (
      args: { blockTag: "latest" | "pending" } | { blockNumber: bigint },
    ) => Promise<BaseBlock>,
    BasePublicClient["getBlock"]
  > extends false
    ? true
    : false
>;
type _AcceptsFinalizedBlock = Expect<
  Assignable<
    (
      args:
        | { blockTag: "latest" | "finalized" | "pending" }
        | { blockNumber: bigint },
    ) => Promise<BaseBlock>,
    BasePublicClient["getBlock"]
  >
>;
void 0 as unknown as _RejectsEntryPointOnlyRead;
void 0 as unknown as _AcceptsReadContract;
void 0 as unknown as _RejectsMissingFinalizedBlock;
void 0 as unknown as _AcceptsFinalizedBlock;
