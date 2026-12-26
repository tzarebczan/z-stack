import { AleoServiceError, deadline, type Fetch, parseServiceKey, type ServiceKey, toBase64 } from "./http.ts";
import type { AleoSigner } from "./signer.ts";

/**
 * What became of a signed call that was handed to Provable's proving service, which proves it, pays its fee and
 * broadcasts it.
 */
export type AleoSubmission =
  /** The network took the transaction. It is not in a block yet, where it can still be rejected. */
  | { readonly kind: "submitted"; readonly transactionId: string }
  /** Nothing was broadcast. */
  | { readonly kind: "refused"; readonly reason: "not-sent" | "busy" | "rejected"; readonly status: number | null }
  /**
   * It may be on its way. Look it up by {@link transitionIds}, and do not sign another payment meanwhile. Submitting the
   * same authorization again cannot pay twice: the network takes a transition ID only once.
   */
  | { readonly kind: "unknown"; readonly transactionId: string | null };

export interface AleoProverClient {
  /**
   * Submits an authorization once. Never throws after the request was sent.
   *
   * `beforeSend` runs right before that. Save the authorization there: if it throws, nothing is sent.
   */
  submit(
    authorization: string,
    options?: { readonly signal?: AbortSignal; readonly beforeSend?: () => void | Promise<void> },
  ): Promise<AleoSubmission>;
}

export interface AleoProverOptions {
  /** With the network, such as `https://example.org/api/aleo/prove/mainnet`. Provable's own sends no CORS headers. */
  url: string;
  signer: Pick<AleoSigner, "seal">;
  fetch?: Fetch;
}

/** A relay sets this on an answer of its own: the request never reached the prover. As in `@z-stack/aleo`. */
export const NOT_FORWARDED = "x-aleo-proxy-not-forwarded";

const KEY_MS = 20_000;
const PROVE_MS = 120_000;
/** Answers that mean the service looked at the request and did not prove it. Any other failure may come from in between. */
const REFUSALS = new Set([400, 401, 403, 404, 413, 422]);

/**
 * The IDs of a signed call's transitions. The proven transaction has the same ones, so
 * `/v2/mainnet/find/transactionID/{id}` finds it even if the prover's answer was lost.
 */
export function transitionIds(authorization: string): readonly string[] {
  const { transitions } = JSON.parse(authorization) as { transitions?: ReadonlyArray<{ id?: unknown }> };
  const ids = transitions?.map(({ id }) => id);
  if (!ids?.length || !ids.every((id): id is string => typeof id === "string" && /^au1[a-z0-9]{58}$/.test(id))) {
    throw new Error("This is not a signed call");
  }
  return ids;
}

export function createAleoProver(options: AleoProverOptions): AleoProverClient {
  const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const base = options.url.replace(/\/+$/, "");

  async function serviceKey(signal?: AbortSignal): Promise<ServiceKey> {
    let status: number | null = null;
    try {
      const response = await send(`${base}/pubkey`, { signal: deadline(KEY_MS, signal) });
      status = response.status;
      const key = response.ok ? parseServiceKey(await response.json()) : null;
      if (key) return key;
    } catch (error) {
      signal?.throwIfAborted();
      throw new AleoServiceError("prover", status, { cause: error });
    }
    throw new AleoServiceError("prover", status);
  }

  return {
    async submit(authorization, { signal, beforeSend } = {}) {
      const signed = transitionIds(authorization);
      signal?.throwIfAborted();
      const key = await serviceKey(signal);
      const message = { broadcast: true, payload: { type: "authorization", authorization: JSON.parse(authorization) } };
      const sealed = await options.signer.seal(key.publicKey, new TextEncoder().encode(JSON.stringify(message)));
      const body = JSON.stringify({ key_id: key.keyId, ciphertext: toBase64(sealed) });
      await beforeSend?.();
      signal?.throwIfAborted();

      // From here on a transaction may exist, so `signal` no longer ends anything.
      let transactionId: string | null = null;
      try {
        const response = await send(`${base}/prove`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal: deadline(PROVE_MS),
        });
        const { status } = response;
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          if (response.headers.get(NOT_FORWARDED)) return { kind: "refused", reason: "not-sent", status };
          if (status === 429) return { kind: "refused", reason: "busy", status };
          return REFUSALS.has(status) ? { kind: "refused", reason: "rejected", status } : { kind: "unknown", transactionId };
        }
        const answer = (await response.json()) as {
          transaction?: { id?: unknown; execution?: { transitions?: ReadonlyArray<{ id?: unknown }> } };
          broadcast_result?: { status?: unknown };
        };
        const { id, execution } = answer.transaction ?? {};
        // An answer about another transaction settles nothing.
        const same = signed.every((wanted, index) => execution?.transitions?.[index]?.id === wanted);
        if (typeof id === "string" && /^at1[a-z0-9]{58}$/.test(id) && same) transactionId = id;
        const taken = transactionId !== null && answer.broadcast_result?.status === "Accepted";
        return taken ? { kind: "submitted", transactionId: transactionId! } : { kind: "unknown", transactionId };
      } catch {
        return { kind: "unknown", transactionId };
      }
    },
  };
}
