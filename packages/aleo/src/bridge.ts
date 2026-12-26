import { keccak_256 } from "@noble/hashes/sha3.js";
import { AleoError } from "./errors";
import { ALEO_MAINNET } from "./network";
import type { AleoRpcClient, AleoTransition } from "./rpc";

export const SHIELDED_USDCX_PROGRAM = "shielded_usdcx_wrapper.aleo";
export const BRIDGE = "usdcx_bridge_v2.aleo";
export type UsdcxWithdrawalDestination = "ethereum" | "arc";

/** V2 accepts Circle domains, NOT EVM chain IDs. No default destination for an irreversible burn. */
export function withdrawalDomain(destination: UsdcxWithdrawalDestination): 0 | 26 {
  if (destination === "ethereum") return 0;
  if (destination === "arc") return 26;
  throw new AleoError("invalid_withdrawal_destination");
}

/** Encode a nonzero EVM address as the bridge's 32-byte Leo literal, never as a field or a little-endian integer. */
export function encodeUsdcxWithdrawalRecipient(recipient: string): string {
  if (typeof recipient !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(recipient) || /^0x0{40}$/.test(recipient)) {
    throw new AleoError("invalid_evm_address");
  }
  const hex = recipient.slice(2);
  // Preserve the checksum signal on mixed-case addresses (EIP-55). Hash lower-case ASCII, not the decoded bytes.
  if (hex !== hex.toLowerCase() && hex !== hex.toUpperCase()) {
    const digest = keccak_256(new TextEncoder().encode(hex.toLowerCase()));
    for (let i = 0; i < hex.length; i++) {
      const char = hex[i]!;
      const upper = (digest[i >> 1]! & (i % 2 ? 0x08 : 0x80)) !== 0;
      if (char !== (upper ? char.toUpperCase() : char.toLowerCase())) throw new AleoError("invalid_evm_address");
    }
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 20; i++) bytes[12 + i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return `[${Array.from(bytes, (byte) => `${byte}u8`).join(", ")}]`;
}

/** Snapshot only. Finalization checks the live values, including after a change during proving. */
export interface UsdcxWithdrawalLimits {
  readonly minimum: bigint;
  readonly maximum: bigint;
  readonly paused: boolean;
}

function limit(value: string | null, fallback: bigint): bigint {
  if (value === null) return fallback;
  if (!/^\d{1,39}u128$/.test(value)) throw new AleoError("invalid_response");
  const parsed = BigInt(value.slice(0, -4));
  if (parsed >= 1n << 128n) throw new AleoError("invalid_response");
  return parsed;
}

/** Read V2's burn limits without scanning records or revealing an address. */
export async function getUsdcxWithdrawalLimits(rpc: AleoRpcClient, signal?: AbortSignal): Promise<UsdcxWithdrawalLimits> {
  const net = rpc.network;
  if (net.name !== "mainnet" || net.usdcxProgram !== ALEO_MAINNET.usdcxProgram ||
      net.freezelistProgram !== ALEO_MAINNET.freezelistProgram || net.creditsProgram !== ALEO_MAINNET.creditsProgram ||
      net.usdcxAutojoinProgram !== ALEO_MAINNET.usdcxAutojoinProgram) {
    throw new AleoError("unsupported_program");
  }
  const read = (mapping: string) => rpc.getMappingValue(BRIDGE, mapping, "true", signal, true);
  const [low, high, flags, tokenPause] = await Promise.all([
    read("minimum_burn_amount"), read("maximum_burn_amount"), read("bridge_pause"),
    rpc.getMappingValue(net.usdcxProgram, "pause", "true", signal, true),
  ]);
  // get.or_use defaults and the *second* pause bit in usdcx_bridge_v2.aleo/finalize burn_public.
  const minimum = limit(low, 2_000_000n);
  const maximum = limit(high, 10_000_000_000_000n);
  const bits = /^\[\s*(true|false)\s*,\s*(true|false)\s*\]$/.exec(flags ?? "[false,false]");
  if (!bits || minimum > maximum || (tokenPause !== "false" && tokenPause !== "true")) {
    throw new AleoError("invalid_response");
  }
  return { minimum, maximum, paused: bits[2] === "true" || tokenPause === "true" };
}

/** Verify what Circle will observe, not just the private inputs sent to the wrapper. */
export function assertWithdrawalBurn(transaction: string, amount: bigint, domain: 0 | 26, recipient: string): void {
  const { execution } = JSON.parse(transaction) as { execution?: { transitions?: AleoTransition[] } };
  const transitions = execution?.transitions;
  if (!Array.isArray(transitions)) throw new AleoError("local_proving_failed");
  const burns = transitions.filter((t) => t?.program === BRIDGE && t.function === "burn_public");
  const inputs = burns[0]?.inputs;
  const expected = [`${amount}u128`, `${domain}u32`, recipient];
  if (burns.length !== 1 || !Array.isArray(inputs) || inputs.length !== expected.length ||
      !expected.every((literal, i) => {
        const input = inputs[i];
        return input?.type === "public" && typeof input.value === "string" &&
          input.value.replace(/\s+/g, "") === literal.replace(/\s+/g, "");
      })) {
    throw new AleoError("local_proving_failed", undefined, "Unexpected V2 burn");
  }
}
