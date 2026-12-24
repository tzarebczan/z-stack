import { hex } from "@scure/base";
import { Transaction } from "@scure/btc-signer/transaction.js";

/** Reads a raw transaction. Its ID is computed from the bytes, so what it says can be trusted if the ID is. */
export function decodeBitcoinTransaction(raw: string) {
  const tx = Transaction.fromRaw(hex.decode(raw), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  return {
    id: tx.id,
    inputs: Array.from({ length: tx.inputsLength }, (_, index) => {
      const { txid, index: vout, sequence } = tx.getInput(index);
      return { txid: hex.encode(txid!), vout: vout!, sequence: sequence! };
    }),
    outputs: Array.from({ length: tx.outputsLength }, (_, index) => {
      const { script, amount } = tx.getOutput(index);
      return { script: hex.encode(script!), value: amount! };
    }),
  };
}
