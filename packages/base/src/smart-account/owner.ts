import { toHex, type Address, type Hex, type SignableMessage } from "viem";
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
 * Owner shape both viem releases pass to `toSimple7702SmartAccount`.
 * The package does not return its own viem `PrivateKeyAccount`, which is not
 * that type on viem 2.44.
 */
export interface Base7702Owner {
  readonly address: Address;
  readonly publicKey: Hex;
  readonly type: "local";
  readonly source: "privateKey";
  sign(parameters: any): Promise<Hex>;
  signMessage(parameters: { message: SignableMessage }): Promise<Hex>;
  signTypedData(parameters: any): Promise<Hex>;
  signTransaction(transaction: any, options?: any): Promise<Hex>;
  signAuthorization(parameters: BaseAuthorizationRequest): Promise<BaseSignedAuthorization>;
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
    sign: (parameters: any) => account.sign(parameters),
    signAuthorization: (parameters: BaseAuthorizationRequest) =>
      account.signAuthorization!(parameters),
    signMessage: (parameters: { message: SignableMessage }) =>
      account.signMessage({ message: messageForSigner(parameters.message) }),
    signTypedData: (parameters: any) => account.signTypedData(parameters),
    signTransaction: (transaction: any, options?: any) =>
      account.signTransaction(transaction, options),
  });
}
