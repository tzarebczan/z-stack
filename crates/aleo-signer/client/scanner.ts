import { AleoServiceError, deadline, type Fetch, parseServiceKey, toBase64 } from "./http.ts";
import type { AleoSigner } from "./signer.ts";

/**
 * Provable's record scanner. Registering hands it the account's view key: from then on it can read every record of the
 * account, past and future, and revoking does not take that back. Ask first.
 */
export interface AleoScannerClient {
  /**
   * Registers a view key and returns the ID that all other calls take. Save it before anything else: it is needed to
   * revoke. Registering a key again returns the same ID.
   */
  register(viewKey: string, start: number, signal?: AbortSignal): Promise<string>;
  /** Null if the scanner has no such registration. Records are complete only once `synced`. */
  status(id: string, signal?: AbortSignal): Promise<AleoScanStatus | null>;
  /** All unspent records of one kind, still encrypted. Null if the scanner has no such registration. */
  unspent(id: string, program: string, record: string, signal?: AbortSignal): Promise<readonly AleoScannedRecord[] | null>;
  /** Ends a registration. One that does not exist counts as ended. */
  revoke(id: string, signal?: AbortSignal): Promise<void>;
}

export interface AleoScanStatus {
  readonly synced: boolean;
  /** From 0 to 100. */
  readonly percentage: number;
}

export interface AleoScannedRecord {
  readonly ciphertext: string;
  readonly commitment: string;
  readonly transactionId: string | null;
  readonly blockHeight: number | null;
}

export interface AleoScannerOptions {
  /** With the network, such as `https://example.org/api/aleo/scanner/mainnet`. Provable's own sends no CORS headers. */
  url: string;
  signer: Pick<AleoSigner, "sealViewKey">;
  fetch?: Fetch;
  /** Waits between attempts. Replaced in tests. */
  wait?: (ms: number) => Promise<void>;
}

/** The most that the service returns at once. */
const PAGE = 1000;
const MAX_PAGES = 50;
const ATTEMPTS = 3;
const TIMEOUT_MS = 30_000;
const BUSY = new Set([429, 502, 503, 504]);

export function createAleoScanner(options: AleoScannerOptions): AleoScannerClient {
  const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const wait = options.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const base = options.url.replace(/\/+$/, "");

  /** Every call here can be repeated, so a busy service is asked again. Returns null for an unknown registration. */
  async function call(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 1; ; attempt++) {
      let failure: AleoServiceError;
      try {
        const response = await send(`${base}${path}`, {
          ...(body === undefined
            ? { method: "GET" }
            : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
          signal: deadline(TIMEOUT_MS, signal),
        });
        if (response.ok) return await response.json();
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 422 && path !== "/register/encrypted") return null;
        failure = new AleoServiceError("scanner", response.status);
        if (!BUSY.has(response.status)) throw failure;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof AleoServiceError) throw error;
        failure = new AleoServiceError("scanner", null, { cause: error });
      }
      if (attempt === ATTEMPTS) throw failure;
      await wait(500 * 2 ** (attempt - 1));
      signal?.throwIfAborted();
    }
  }
  const malformed = () => new AleoServiceError("scanner", 200);

  return {
    async register(viewKey, start, signal) {
      const key = parseServiceKey(await call("/pubkey", undefined, signal));
      if (!key) throw malformed();
      const sealed = await options.signer.sealViewKey(key.publicKey, viewKey, start);
      signal?.throwIfAborted();
      const answer = await call("/register/encrypted", { key_id: key.keyId, ciphertext: toBase64(sealed) }, signal);
      const id = (answer as { uuid?: unknown } | null)?.uuid;
      if (typeof id !== "string" || id === "") throw malformed();
      return id;
    },
    async status(id, signal) {
      const answer = (await call("/status", id, signal)) as { synced?: unknown; percentage?: unknown } | null;
      if (answer === null) return null;
      const { synced, percentage } = answer;
      if (typeof synced !== "boolean") throw malformed();
      return { synced, percentage: typeof percentage === "number" ? percentage : synced ? 100 : 0 };
    },
    async unspent(id, program, record, signal) {
      const found = new Map<string, AleoScannedRecord>();
      for (let page = 0; page < MAX_PAGES; page++) {
        const filter = { programs: [program], records: [record], results_per_page: PAGE, page };
        const rows = await call("/records/owned", { uuid: id, unspent: true, filter }, signal);
        if (rows === null) return null;
        if (!Array.isArray(rows)) throw malformed();
        for (const row of rows as Array<Record<string, unknown> | null>) {
          const { record_ciphertext: ciphertext, commitment, spent, transaction_id: transaction, block_height: height } = row ?? {};
          if (typeof ciphertext !== "string" || typeof commitment !== "string") throw malformed();
          if (row!.program_name !== program || row!.record_name !== record || spent === true) continue;
          found.set(commitment, {
            ciphertext,
            commitment,
            transactionId: typeof transaction === "string" ? transaction : null,
            blockHeight: typeof height === "number" ? height : null,
          });
        }
        if (rows.length < PAGE) return [...found.values()];
      }
      // Part of a balance must not look like all of it.
      throw new Error("The scanner lists too many records");
    },
    async revoke(id, signal) {
      await call("/revoke", id, signal);
    },
  };
}
