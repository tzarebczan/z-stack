import { mnemonicToAccount } from "viem/accounts";
import {
  formatUnits,
  type Address,
  type AuthorizationRequest,
  type Hash,
  type Hex,
  type SignedAuthorization,
} from "viem";

/**
 * Key operations both supported viem releases expose. viem's `HDKey` class is
 * not the same type across those releases, so this is not an `HDAccount` key.
 */
export interface BaseHdKey {
  readonly publicKey: Uint8Array | null;
  readonly privateKey: Uint8Array | null;
  derive(path: string): BaseHdKey;
  deriveChild(index: number): BaseHdKey;
}

/**
 * Delegate request both supported viem releases use. `address` and
 * `contractAddress` are alternatives, so a value cannot set both.
 */
export type BaseAuthorizationRequest = AuthorizationRequest;

/** Signed EIP-7702 authorization both supported viem releases return. */
export type BaseSignedAuthorization = SignedAuthorization;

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
  signAuthorization?:
    | ((parameters: BaseAuthorizationRequest) => Promise<BaseSignedAuthorization>)
    | undefined;
}

/**
 * Fields `createWalletClient` reads on both supported viem releases.
 * Inputs elsewhere stay `BaseLocalAccount`; this return keeps `type`, `source`,
 * and `getHdKey` so the derived account is still a wallet-client account.
 * The other sign arguments are `any` because those viem unions are not interchangeable.
 * Authorization keeps the shared request so a delegate address and a contract
 * address cannot both be set.
 */
export interface BaseDerivedAccount extends BaseLocalAccount {
  readonly type: "local";
  readonly source: "hd";
  sign(parameters: any): Promise<Hex>;
  signMessage(parameters: any): Promise<Hex>;
  signTypedData(parameters: any): Promise<Hex>;
  signTransaction(transaction: any, options?: any): Promise<Hex>;
  signAuthorization?:
    | ((parameters: BaseAuthorizationRequest) => Promise<BaseSignedAuthorization>)
    | undefined;
  getHdKey(): BaseHdKey;
}

/** Standard Ethereum BIP-44 account zero. The caller owns unlock and secret lifetime. */
export function deriveBaseAccount(mnemonic: string): BaseDerivedAccount {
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

type Expect<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;
type _AddressAuthorization = Expect<
  Assignable<{ chainId: number; nonce: number; address: Address }, BaseAuthorizationRequest>
>;
type _ContractAuthorization = Expect<
  Assignable<
    { chainId: number; nonce: number; contractAddress: Address },
    BaseAuthorizationRequest
  >
>;
type _RejectsBothAuthorizationFields = Expect<
  Assignable<
    {
      chainId: number;
      nonce: number;
      address: Address;
      contractAddress: Address;
    },
    BaseAuthorizationRequest
  > extends false
    ? true
    : false
>;
