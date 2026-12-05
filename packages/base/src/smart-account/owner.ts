import type { PrivateKeyAccount } from "viem/accounts";
import type { BaseLocalAccount } from "../account";

/** viem requires PrivateKeyAccount structurally; forward the existing signer, never extract its key. */
export function simple7702Owner(account: BaseLocalAccount): PrivateKeyAccount {
  const signAuthorization = account.signAuthorization;
  if (!signAuthorization)
    throw new Error("The selected signer cannot sign EIP-7702 authorizations.");
  return Object.freeze({
    address: account.address,
    publicKey: account.publicKey,
    source: "privateKey",
    type: "local",
    sign: (parameters: { hash: `0x${string}` }) => account.sign(parameters),
    signAuthorization: (parameters: { chainId: number; address: `0x${string}`; nonce: number }) =>
      signAuthorization(parameters),
    signMessage: (parameters: { message: string | { raw: `0x${string}` } }) =>
      account.signMessage(parameters),
    signTypedData: (
      parameters: Parameters<BaseLocalAccount["signTypedData"]>[0],
    ) => account.signTypedData(parameters),
    signTransaction: (transaction: any, options?: any) => account.signTransaction(transaction, options),
  }) as PrivateKeyAccount;
}
