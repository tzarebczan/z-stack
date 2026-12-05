import {
  hashTypedData,
  toHex,
  type Address,
  type Hash,
  type Hex,
  type SerializeTransactionFn,
  type SignableMessage,
  type TransactionSerializable,
  type TypedData,
  type TypedDataDefinition,
} from "viem";
import type {
  BaseAuthorizationRequest,
  BaseLocalAccount,
  BaseSignedAuthorization,
} from "../account";

/** Hex form of a raw message. Custom signers strip a `0x` prefix; raw bytes are not that string. */
function messageForSigner(message: SignableMessage): string | { raw: Hex } {
  if (typeof message === "string") return message;
  return { raw: typeof message.raw === "string" ? message.raw : toHex(message.raw) };
}

/**
 * Typed-data request viem 2.58.10 checks.
 * `types`, `primaryType`, and `message` stay related. `keyof TypedData` is
 * `string`, so the default alias has to add the domain-only branch itself.
 * An explicit primary type stays on viem's definition and keeps its schema.
 */
export type BaseTypedDataRequest<
  typedData extends TypedData | Record<string, unknown> = TypedData,
  primaryType extends keyof typedData | "EIP712Domain" = keyof typedData,
> = string extends primaryType
  ? TypedDataDefinition<typedData, primaryType> | TypedDataDefinition<typedData, "EIP712Domain">
  : TypedDataDefinition<typedData, primaryType>;

/**
 * Owner shape viem 2.58.10 passes to `toSimple7702SmartAccount`.
 * The package does not return viem's `PrivateKeyAccount`.
 */
export interface Base7702Owner {
  readonly address: Address;
  readonly publicKey: Hex;
  readonly type: "local";
  readonly source: "privateKey";
  sign(parameters: { hash: Hash }): Promise<Hex>;
  signMessage(parameters: { message: SignableMessage }): Promise<Hex>;
  signTypedData<
    const typedData extends TypedData | Record<string, unknown>,
    primaryType extends keyof typedData | "EIP712Domain" = keyof typedData,
  >(parameters: TypedDataDefinition<typedData, primaryType>): Promise<Hex>;
  signTransaction<
    serializer extends SerializeTransactionFn<TransactionSerializable> =
      SerializeTransactionFn<TransactionSerializable>,
    transaction extends Parameters<serializer>[0] = Parameters<serializer>[0],
  >(
    transaction: transaction,
    options?: { serializer?: serializer | undefined } | undefined,
  ): Promise<Hex>;
  signAuthorization(parameters: BaseAuthorizationRequest): Promise<BaseSignedAuthorization>;
}

/**
 * Digest mode signs only a domain separator with `sign`. Every other request
 * is forwarded, so `signTypedData` has to accept any message-bearing schema.
 * It does not have to accept a domain-only request.
 */
type DigestModeAccount = Omit<BaseLocalAccount, "signTypedData"> & {
  readonly signTypedData: <
    const typedData extends TypedData | Record<string, unknown>,
    primaryType extends keyof typedData | "EIP712Domain" = keyof typedData,
  >(
    parameters: TypedDataDefinition<typedData, primaryType> & {
      readonly message: Record<string, unknown>;
    },
  ) => Promise<Hex>;
};

/**
 * Forward the existing signer. Never extract its key.
 * A domain separator stays on `signTypedData`. `domainOnly: "digest"` signs
 * the domain hash instead, for a signer that rejects a request with no message.
 */
export function simple7702Owner(
  account: BaseLocalAccount,
  options?: { readonly domainOnly?: "typed-data" | undefined },
): Base7702Owner;
export function simple7702Owner(
  account: BaseLocalAccount,
  options: { readonly domainOnly: "digest" },
): Base7702Owner;
export function simple7702Owner(
  account: DigestModeAccount,
  options: { readonly domainOnly: "digest" },
): Base7702Owner;
export function simple7702Owner(
  account: BaseLocalAccount | DigestModeAccount,
  options?: { readonly domainOnly?: "typed-data" | "digest" | undefined },
): Base7702Owner {
  if (!account.signAuthorization)
    throw new Error("The selected signer cannot sign EIP-7702 authorizations.");
  const domainOnly = options?.domainOnly ?? "typed-data";
  return Object.freeze({
    address: account.address,
    publicKey: account.publicKey,
    source: "privateKey",
    type: "local",
    sign: (parameters: { hash: Hash }) => account.sign(parameters),
    signAuthorization: (parameters: BaseAuthorizationRequest) =>
      account.signAuthorization!(parameters),
    signMessage: (parameters: { message: SignableMessage }) =>
      account.signMessage({ message: messageForSigner(parameters.message) }),
    signTypedData<
      const typedData extends TypedData | Record<string, unknown>,
      primaryType extends keyof typedData | "EIP712Domain" = keyof typedData,
    >(parameters: TypedDataDefinition<typedData, primaryType>) {
      if (
        domainOnly === "digest" &&
        parameters.primaryType === "EIP712Domain" &&
        parameters.message === undefined
      ) {
        return account.sign({ hash: hashTypedData(parameters) });
      }
      return (account as BaseLocalAccount).signTypedData(parameters);
    },
    signTransaction<
      serializer extends SerializeTransactionFn<TransactionSerializable> =
        SerializeTransactionFn<TransactionSerializable>,
      transaction extends Parameters<serializer>[0] = Parameters<serializer>[0],
    >(
      transaction: transaction,
      options?: { serializer?: serializer | undefined },
    ) {
      return account.signTransaction(transaction, options);
    },
  });
}

type Expect<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;
type _RejectsEmptyTypedData = Expect<
  Assignable<Record<string, never>, BaseTypedDataRequest> extends false ? true : false
>;
type _AcceptsDomainOnly = Expect<
  Assignable<
    { primaryType: "EIP712Domain"; domain: { name: "Test"; chainId: 84532 } },
    BaseTypedDataRequest<Record<string, unknown>, "EIP712Domain">
  >
>;
type _AcceptsDefaultDomainOnly = Expect<
  Assignable<
    { primaryType: "EIP712Domain"; domain: { name: "Test"; chainId: 84532 } },
    BaseTypedDataRequest
  >
>;
type _RejectsStoredMailMismatch = Expect<
  Assignable<
    {
      types: { Mail: [{ name: "to"; type: "address" }] };
      primaryType: "Mail";
      message: { recipient: Address };
    },
    BaseTypedDataRequest<{ Mail: [{ name: "to"; type: "address" }] }, "Mail">
  > extends false
    ? true
    : false
>;
type _RejectsMissingHash = Expect<
  Assignable<Record<string, never>, Parameters<Base7702Owner["sign"]>[0]> extends false ? true : false
>;
type _RejectsDecimalTransaction = Expect<
  Assignable<{ value: "0.01" }, Parameters<Base7702Owner["signTransaction"]>[0]> extends false
    ? true
    : false
>;
type CeloSerializer = (typeof import("viem/chains"))["celo"]["serializers"]["transaction"];

function _ownerAcceptsCeloCip64(owner: Base7702Owner, serializer: CeloSerializer) {
  return owner.signTransaction(
    {
      type: "cip64",
      chainId: 42220,
      feeCurrency: "0x0000000000000000000000000000000000000000",
      to: owner.address,
    },
    { serializer },
  );
}

function _digestAcceptsAnyMessage(
  account: Omit<BaseLocalAccount, "signTypedData"> & {
    readonly signTypedData: (parameters: { message: unknown }) => Promise<Hex>;
  },
) {
  return simple7702Owner(account, { domainOnly: "digest" });
}

function _digestAcceptsLocalAccount(account: BaseLocalAccount) {
  return simple7702Owner(account, { domainOnly: "digest" });
}

function _digestRejectsNarrowMessage(
  account: Omit<BaseLocalAccount, "signTypedData"> & {
    readonly signTypedData: (parameters: { message: { to: Address } }) => Promise<Hex>;
  },
) {
  // @ts-expect-error digest mode forwards other typed-data schemas to signTypedData
  return simple7702Owner(account, { domainOnly: "digest" });
}

function _digestRejectsExtraTypedDataInput(
  account: Omit<BaseLocalAccount, "signTypedData"> & {
    readonly signTypedData: (
      parameters: { message: unknown; approvalId: string },
    ) => Promise<Hex>;
  },
) {
  // @ts-expect-error digest mode forwards typed data without an approval id
  return simple7702Owner(account, { domainOnly: "digest" });
}

function _typedDataRejectsMessageRequired(
  account: Omit<BaseLocalAccount, "signTypedData"> & {
    signTypedData: (parameters: { message: { to: Address } }) => Promise<Hex>;
  },
) {
  // @ts-expect-error the default path still sends a domain-only request to signTypedData
  return simple7702Owner(account);
}

function _ownerRejectsMismatchedTypedData(owner: Base7702Owner) {
  return owner.signTypedData({
    types: { Mail: [{ name: "to", type: "address" }] },
    primaryType: "Mail",
    // @ts-expect-error recipient is not the Mail field `to`
    message: { recipient: owner.address },
  });
}

void _ownerAcceptsCeloCip64;
void _ownerRejectsMismatchedTypedData;
void _digestAcceptsAnyMessage;
void _digestAcceptsLocalAccount;
void _digestRejectsNarrowMessage;
void _digestRejectsExtraTypedDataInput;
void _typedDataRejectsMessageRequired;
