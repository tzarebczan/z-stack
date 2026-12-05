import { mnemonicToAccount } from "viem/accounts";
import { formatUnits, type Address, type Hash, type Hex } from "viem";

/**
 * Signer fields both supported viem releases share. viem's own account type
 * is not interchangeable across those releases.
 */
export interface BaseLocalAccount {
  readonly address: Address;
  readonly publicKey: Hex;
  sign(parameters: { hash: Hash }): Promise<Hex>;
  signMessage(parameters: { message: string | { raw: Hex } }): Promise<Hex>;
  signTypedData(parameters: {
    domain?: {
      name?: string;
      version?: string;
      chainId?: number;
      verifyingContract?: Address;
    };
    types: Record<string, readonly { name: string; type: string }[]>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<Hex>;
  /**
   * viem's transaction argument is a version-specific union, so this boundary
   * accepts the transaction value both signers already sign.
   */
  signTransaction(transaction: any, options?: any): Promise<Hex>;
  signAuthorization?(parameters: {
    chainId: number;
    address: Address;
    nonce: number;
  }): Promise<{
    address: Address;
    chainId: number;
    nonce: number;
    r: Hex;
    s: Hex;
    yParity?: number;
    v?: bigint;
  }>;
}

/** Standard Ethereum BIP-44 account zero. The caller owns unlock and secret lifetime. */
export function deriveBaseAccount(mnemonic: string): BaseLocalAccount {
  return mnemonicToAccount(mnemonic, { accountIndex: 0, addressIndex: 0 });
}
/** Local derivation only; never contacts an RPC or account service. */
export function deriveBaseAddress(mnemonic: string): Address {
  return deriveBaseAccount(mnemonic).address;
}
export interface BaseBalance {
  eth: bigint;
  usdc: bigint;
}
/** Decimal strings preserve large balances without lossy Number conversion. */
export function formatBaseBalance(balance: BaseBalance) {
  return { eth: formatUnits(balance.eth, 18), usdc: formatUnits(balance.usdc, 6) };
}
