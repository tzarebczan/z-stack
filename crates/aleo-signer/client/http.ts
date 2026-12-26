/** What the scanner and prover clients share. */

export type Fetch = typeof fetch;

/** A service refused a request, or did not answer. The body is never part of the message. */
export class AleoServiceError extends Error {
  override readonly name = "AleoServiceError";
  readonly service: "scanner" | "prover";
  /** Null without an answer. */
  readonly status: number | null;
  constructor(service: "scanner" | "prover", status: number | null, options?: ErrorOptions) {
    super(status === null ? `The ${service} did not answer` : `The ${service} answered HTTP ${status}`, options);
    this.service = service;
    this.status = status;
  }
}

export const toBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};

export const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** Ends with `signal`, or after `ms`. */
export function deadline(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** A key that a service made for one sealed message. */
export interface ServiceKey {
  readonly keyId: string;
  readonly publicKey: Uint8Array;
}

export function parseServiceKey(value: unknown): ServiceKey | null {
  const { key_id: keyId, public_key: publicKey } = (value ?? {}) as { key_id?: unknown; public_key?: unknown };
  if (typeof keyId !== "string" || typeof publicKey !== "string") return null;
  try {
    const bytes = fromBase64(publicKey);
    return bytes.length === 32 ? { keyId, publicKey: bytes } : null;
  } catch {
    return null;
  }
}
