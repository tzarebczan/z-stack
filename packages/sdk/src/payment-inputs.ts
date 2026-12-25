import { WalletError } from "@z-stack/core";
import type { InputsSpent } from "./engine";
import type { PaymentInputs } from "./hardware";

/** Life of a payment in blocks, within what the Rust engine allows. */
export function expiryBlocks(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 20 || value > 120)
    throw new WalletError("unknown", "expiryBlocks must be an integer from 20 to 120.");
  return value;
}

/** For the engine call. Nothing if the caller did not ask, so that older engines see the same call. */
export const expiryArgument = (blocks: number | undefined): [] | [number] => blocks === undefined ? [] : [blocks];

const height = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

// The errors here never quote the engine's answer: it names what a payment spends.

export function parsePaymentInputs(json: string): PaymentInputs {
  const value = JSON.parse(json) as { feeZat?: unknown; expiryHeight?: unknown; inputs?: unknown } | null;
  if (!height(value?.feeZat) || !height(value.expiryHeight) || !Array.isArray(value.inputs) ||
      !value.inputs.length || !value.inputs.every((input) => typeof input === "string"))
    throw new Error("invalid payment inputs");
  return { feeZat: String(value.feeZat), expiryHeight: value.expiryHeight, inputs: value.inputs as string[] };
}

export function parseInputsSpent(answer: unknown, asked: number): InputsSpent {
  const value = answer as { height?: unknown; spent?: unknown; spentBy?: unknown } | null;
  if (!height(value?.height) || !Array.isArray(value.spent) || value.spent.length !== asked ||
      !value.spent.every((spent) => spent === null || typeof spent === "boolean"))
    throw new Error("invalid answer about payment inputs");
  const spent = value.spent as Array<boolean | null>;
  const spentBy = value.spentBy === undefined ? spent.map(() => null) : value.spentBy;
  if (!Array.isArray(spentBy) || spentBy.length !== asked || !spentBy.every((by, i) => by === null ||
      (spent[i] === true && height(by?.height) && typeof by.txid === "string" && /^[0-9a-f]{64}$/.test(by.txid))))
    throw new Error("invalid answer about payment inputs");
  return { height: value.height, spent, spentBy: spentBy as InputsSpent["spentBy"] };
}
