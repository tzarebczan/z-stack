import { hashTypedData, toHex, type Address, type Hash, type Hex, type SignableMessage, type Signature, type TransactionSerializable } from "viem";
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
 * Domain separator request. `message` stays absent: a signer that reads
 * `message` must not see this call. `domain` stays wide because one branch of
 * viem's typed-data domain is `unknown`.
 */
export type BaseDomainTypedData = {
  domain: any;
  types?: any;
  primaryType: "EIP712Domain";
  message?: undefined;
};

/** Message request. `message` is required, so `{}` is not a typed-data call. */
export type BaseMessageTypedData = {
  domain?: any;
  types: any;
  primaryType: string;
  message: any;
};

export type BaseTypedDataRequest = BaseDomainTypedData | BaseMessageTypedData;

/**
 * Owner shape both viem releases pass to `toSimple7702SmartAccount`.
 * The package does not return its own viem `PrivateKeyAccount`, which is not
 * that type on viem 2.44.
 */
export interface Base7702Owner {
  readonly address: Address;
  readonly publicKey: Hex;
  readonly type: "local";
  readonly source: "privateKey";
  sign(parameters: { hash: Hash }): Promise<Hex>;
  signMessage(parameters: { message: SignableMessage }): Promise<Hex>;
  signTypedData(parameters: BaseTypedDataRequest): Promise<Hex>;
  signTransaction(
    transaction: TransactionSerializable,
    options?:
      | {
          serializer?:
            | ((
                transaction: TransactionSerializable,
                signature?: Signature,
              ) => Hex | Promise<Hex>)
            | undefined;
        }
      | undefined,
  ): Promise<Hex>;
  signAuthorization(parameters: BaseAuthorizationRequest): Promise<BaseSignedAuthorization>;
}

function isDomainRequest(parameters: BaseTypedDataRequest): parameters is BaseDomainTypedData {
  return parameters.primaryType === "EIP712Domain" && parameters.message === undefined;
}

/** Forward the existing signer. Never extract its key. */
export function simple7702Owner(account: BaseLocalAccount): Base7702Owner {
  if (!account.signAuthorization)
    throw new Error("The selected signer cannot sign EIP-7702 authorizations.");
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
    signTypedData: (parameters: BaseTypedDataRequest) => {
      // A domain separator has no message. Hash it and sign that hash so a
      // custom signer is not handed a request it will read `message` from.
      if (isDomainRequest(parameters)) {
        return account.sign({
          hash: hashTypedData({
            domain: parameters.domain,
            primaryType: "EIP712Domain",
            types: parameters.types,
          }),
        });
      }
      return account.signTypedData({
        domain: parameters.domain,
        types: parameters.types,
        primaryType: parameters.primaryType,
        message: parameters.message,
      });
    },
    signTransaction: (
      transaction: TransactionSerializable,
      options?:
        | {
            serializer?:
              | ((
                  transaction: TransactionSerializable,
                  signature?: Signature,
                ) => Hex | Promise<Hex>)
              | undefined;
          }
        | undefined,
    ) => account.signTransaction(transaction, options),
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
    BaseTypedDataRequest
  >
>;
type _RejectsMissingHash = Expect<
  Assignable<Record<string, never>, Parameters<Base7702Owner["sign"]>[0]> extends false ? true : false
>;
type _RejectsDecimalTransaction = Expect<
  Assignable<{ value: "0.01" }, Parameters<Base7702Owner["signTransaction"]>[0]> extends false
    ? true
    : false
>;
