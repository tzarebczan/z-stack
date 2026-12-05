import type { PublicClient } from "viem";

/**
 * Actions the sponsored transfer flow calls. This is not viem's whole PublicClient:
 * a newer viem adds required members an older client does not have, and this flow
 * does not use them.
 */
export interface BasePublicClient {
  getChainId: PublicClient["getChainId"];
  getBlock: PublicClient["getBlock"];
  getCode: PublicClient["getCode"];
  readContract: PublicClient["readContract"];
  getTransactionCount: PublicClient["getTransactionCount"];
  getTransactionReceipt: PublicClient["getTransactionReceipt"];
  estimateFeesPerGas: PublicClient["estimateFeesPerGas"];
}
