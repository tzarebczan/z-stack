import { mnemonicToAccount } from "viem/accounts";
import {
  formatUnits,
  type Address,
  type AuthorizationRequest,
  type Hash,
  type Hex,
  type SerializeTransactionFn,
  type Signature,
  type SignedAuthorization,
  type SignableMessage,
  type TransactionSerializable,
  type TypedData,
  type TypedDataDefinition,
} from "viem";

/**
 * Key operations viem 2.58.10 exposes. This is not viem's `HDKey` class, so it
 * is not an `HDAccount` key.
 */
export interface BaseHdKey {
  readonly publicKey: Uint8Array | null;
  readonly privateKey: Uint8Array | null;
  derive(path: string): BaseHdKey;
  deriveChild(index: number): BaseHdKey;
}

/**
 * Delegate request viem 2.58.10 uses. `address` and `contractAddress` are
 * alternatives, so a value cannot set both.
 */
export type BaseAuthorizationRequest = AuthorizationRequest;

/** Signed EIP-7702 authorization viem 2.58.10 returns. */
export type BaseSignedAuthorization = SignedAuthorization;

/**
 * Signer fields viem 2.58.10 shares. The application must supply that same
 * viem, or these types are a different identity from its wallet client.
 */
export interface BaseLocalAccount {
  readonly address: Address;
  readonly publicKey: Hex;
  // A property, not a method: method parameters are bivariant, so a signer
  // whose `sign` requires an approval id would otherwise type-check and then
  // throw when this wallet passes only `{ hash }`.
  readonly sign: (parameters: { hash: Hash }) => Promise<Hex>;
  // A property, not a method: method parameters are bivariant, so a signer
  // that accepts only `{ raw }` would otherwise type-check and then throw
  // when this wallet passes a text message.
  readonly signMessage: (parameters: { message: string | { raw: Hex } }) => Promise<Hex>;
  // A property, not a method: method parameters are bivariant, so a signer
  // whose `signTypedData` requires an approval id would otherwise type-check
  // and then throw when this wallet passes only the typed-data request.
  readonly signTypedData: <
    const typedData extends TypedData | Record<string, unknown>,
    primaryType extends keyof typedData | "EIP712Domain" = keyof typedData,
  >(
    parameters: TypedDataDefinition<typedData, primaryType>,
  ) => Promise<Hex>;
  /**
   * The serializer may return a hex string or a promise of one, and it may
   * take the signature viem already produced. Its transaction argument is the
   * value being signed, so a serializer can accept fields that are not on the
   * default transaction. The default transaction still rejects a decimal value.
   * A property, not a method, for the same reason as `sign`: an options bag
   * that requires an approval id must not type-check.
   */
  readonly signTransaction: <
    serializer extends SerializeTransactionFn<TransactionSerializable> =
      SerializeTransactionFn<TransactionSerializable>,
    transaction extends Parameters<serializer>[0] = Parameters<serializer>[0],
  >(
    transaction: transaction,
    options?: { serializer?: serializer | undefined } | undefined,
  ) => Promise<Hex>;
  signAuthorization?:
    | ((parameters: BaseAuthorizationRequest) => Promise<BaseSignedAuthorization>)
    | undefined;
}

/**
 * Fields `createWalletClient` reads on viem 2.58.10.
 * Inputs elsewhere stay `BaseLocalAccount`; this return keeps `type`, `source`,
 * and `getHdKey` so the derived account is still a wallet-client account.
 * Sign methods keep the shared hash, message, and transaction types.
 * Authorization keeps the shared request so a delegate address and a contract
 * address cannot both be set.
 */
export interface BaseDerivedAccount
  extends Omit<BaseLocalAccount, "signMessage" | "signTypedData"> {
  readonly type: "local";
  readonly source: "hd";
  /** Accepts viem's message, including raw bytes. A number is not a message. */
  signMessage(parameters: { message: SignableMessage }): Promise<Hex>;
  /**
   * Same generic as viem: `types`, `primaryType`, and `message` stay related,
   * including a domain-only EIP-712 request.
   */
  signTypedData<
    const typedData extends TypedData | Record<string, unknown>,
    primaryType extends keyof typedData | "EIP712Domain" = keyof typedData,
  >(parameters: TypedDataDefinition<typedData, primaryType>): Promise<Hex>;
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
type _RejectsNumericMessage = Expect<
  Assignable<number, SignableMessage> extends false ? true : false
>;
type _RejectsExtraSignInput = Expect<
  Assignable<
    (parameters: { hash: Hash; approvalId: string }) => Promise<Hex>,
    BaseLocalAccount["sign"]
  > extends false
    ? true
    : false
>;
type _AcceptsHashSign = Expect<
  Assignable<(parameters: { hash: Hash }) => Promise<Hex>, BaseLocalAccount["sign"]>
>;
type _RejectsRawOnlyMessage = Expect<
  Assignable<
    (parameters: { message: { raw: Hex } }) => Promise<Hex>,
    BaseLocalAccount["signMessage"]
  > extends false
    ? true
    : false
>;
type _AcceptsTextOrRawMessage = Expect<
  Assignable<
    (parameters: { message: string | { raw: Hex } }) => Promise<Hex>,
    BaseLocalAccount["signMessage"]
  >
>;
type _RejectsDecimalTransactionValue = Expect<
  Assignable<{ value: "0.01" }, TransactionSerializable> extends false ? true : false
>;
type _AcceptsSignatureSerializer = Expect<
  Assignable<
    (transaction: TransactionSerializable, signature?: Signature) => Promise<Hex>,
    NonNullable<NonNullable<Parameters<BaseLocalAccount["signTransaction"]>[1]>["serializer"]>
  >
>;
type _RejectsExtraTypedDataInput = Expect<
  Assignable<
    <
      const typedData extends TypedData | Record<string, unknown>,
      primaryType extends keyof typedData | "EIP712Domain" = keyof typedData,
    >(
      parameters: TypedDataDefinition<typedData, primaryType> & { approvalId: string },
    ) => Promise<Hex>,
    BaseLocalAccount["signTypedData"]
  > extends false
    ? true
    : false
>;
type _RejectsExtraTransactionInput = Expect<
  Assignable<
    <
      serializer extends SerializeTransactionFn<TransactionSerializable> =
        SerializeTransactionFn<TransactionSerializable>,
      transaction extends Parameters<serializer>[0] = Parameters<serializer>[0],
    >(
      transaction: transaction,
      options: { serializer?: serializer | undefined; approvalId: string },
    ) => Promise<Hex>,
    BaseLocalAccount["signTransaction"]
  > extends false
    ? true
    : false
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
type CeloSerializer = (typeof import("viem/chains"))["celo"]["serializers"]["transaction"];

function _acceptsCeloCip64(account: BaseDerivedAccount, serializer: CeloSerializer) {
  return account.signTransaction(
    {
      type: "cip64",
      chainId: 42220,
      feeCurrency: "0x0000000000000000000000000000000000000000",
      to: account.address,
    },
    { serializer },
  );
}

function _rejectsMismatchedTypedData(account: BaseDerivedAccount) {
  return account.signTypedData({
    types: { Mail: [{ name: "to", type: "address" }] },
    primaryType: "Mail",
    // @ts-expect-error recipient is not the Mail field `to`
    message: { recipient: account.address },
  });
}

function _acceptsLocalTypedData(account: BaseLocalAccount) {
  return account.signTypedData({
    types: { Mail: [{ name: "to", type: "address" }] },
    primaryType: "Mail",
    message: { to: account.address },
  });
}

function _acceptsLocalTransaction(account: BaseLocalAccount) {
  return account.signTransaction({ to: account.address, chainId: 84532, type: "eip1559" });
}

void _acceptsCeloCip64;
void _rejectsMismatchedTypedData;
void _acceptsLocalTypedData;
void _acceptsLocalTransaction;
