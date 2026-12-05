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
 */
export interface BasePublicClient {
  getChainId(): Promise<number>;
  getBlock(args: { blockTag: "latest" | "finalized" | "pending" }): Promise<BaseBlock>;
  getBlock(args: { blockNumber: bigint }): Promise<BaseBlock>;
  getCode(args: { address: Address; blockNumber?: bigint }): Promise<Hex | undefined>;
  readContract(args: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }): Promise<unknown>;
  getTransactionCount(args: { address: Address; blockNumber: bigint }): Promise<number>;
  getTransactionCount(args: { address: Address; blockTag: "pending" }): Promise<number>;
  getTransactionReceipt(args: { hash: Hash }): Promise<BaseReceipt>;
  estimateFeesPerGas(): Promise<{ maxFeePerGas?: bigint; maxPriorityFeePerGas?: bigint }>;
}
