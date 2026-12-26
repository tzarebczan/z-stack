import { assertValidAleoAddress } from "./account";
import { AleoError, aleoOperation } from "./errors";
import {
  ALEO_MAINNET,
  EMPTY_FREEZELIST_ROOT,
  freezeAleoNetwork,
  networkEndpoint,
  USDCX_DECIMALS,
  type AleoNetworkConfig,
} from "./network";
import type { AleoProgramSource } from "./prover-protocol";

/** Attempts at broadcasting one transaction, and how long each may take. */
const BROADCAST_ATTEMPTS = 3;
const BROADCAST_MS = 30_000;
const READ_ATTEMPTS = 3;
const READ_MS = 30_000;
const READ_RETRY_BASE_MS = 250;
const RETRYABLE_READ_STATUSES = new Set([429, 502, 503, 504]);
/** Longer waits than this, in seconds, are for the caller to decide. */
const MAX_RETRY_AFTER = 10;
/** Answers that mean the network looked at a transaction and refused it. */
const DEFINITE_REFUSALS = new Set([400, 401, 403, 404, 405, 413, 422]);
const MAX_PROGRAMS = 32;

/** Waits, but not once `signal` is aborted. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal?.aborted) done();
    else signal?.addEventListener("abort", done, { once: true });
  });
}

function importsOf(source: string): string[] {
  return Array.from(source.matchAll(/^\s*import\s+([a-z][a-z0-9_]*\.aleo)\s*;/gm), (match) => match[1]!);
}

export type FetchLike = typeof fetch;

export interface AleoRpcOptions {
  network?: Partial<AleoNetworkConfig>;
  fetch?: FetchLike;
  signal?: AbortSignal;
}

export interface AleoTransactionStatus {
  readonly transactionId: string;
  readonly status: "confirmed" | "pending" | "rejected";
  readonly blockHeight?: number;
}

export interface AleoTransitionOutput {
  readonly type: string;
  readonly id?: string;
  readonly value?: string;
}

export interface AleoTransition {
  readonly id: string;
  readonly program: string;
  readonly function: string;
  readonly inputs?: readonly Record<string, unknown>[];
  readonly outputs?: readonly AleoTransitionOutput[];
}

export interface AleoConfirmedTransaction {
  readonly transactionId: string;
  readonly status: "confirmed" | "rejected";
  readonly blockHeight?: number;
  readonly transitions: readonly AleoTransition[];
}

/** Parses Aleo typed integer literals such as `"12345u128"`, `"0u64"`, or `"100u128.private"`. */
export function parseAleoUintLiteral(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  const cleaned = raw.trim().replace(/^"|"$/g, "");
  const match = cleaned.match(/^(\d+)u(?:8|16|32|64|128)(?:\.(?:public|private))?$/);
  if (!match) {
    throw new AleoError("invalid_response", undefined, `Unexpected Aleo integer literal: ${raw}`);
  }
  return BigInt(match[1]);
}

/** Formats micro-USDCx (`bigint`) as a human decimal string (e.g. `1_500_000n` -> `"1.50"`). */
export function formatUsdcx(microUnits: bigint, minFractionDigits = 2): string {
  const negative = microUnits < 0n;
  const abs = negative ? -microUnits : microUnits;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(USDCX_DECIMALS, "0");
  let trimmed = frac.replace(/0+$/, "");
  if (trimmed.length < minFractionDigits) {
    trimmed = trimmed.padEnd(minFractionDigits, "0");
  }
  return `${negative ? "-" : ""}${whole.toString()}${trimmed.length > 0 ? `.${trimmed}` : ""}`;
}

/** Parses a human decimal USDCx string (up to 6 decimals) into micro-USDCx (`bigint`). */
export function parseUsdcx(input: string): bigint {
  const trimmed = input.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(trimmed)) {
    throw new AleoError("invalid_amount");
  }
  const [wholePart, fracPart = ""] = trimmed.split(".");
  const micro = BigInt(wholePart) * 1_000_000n + BigInt(fracPart.padEnd(USDCX_DECIMALS, "0"));
  if (micro <= 0n) {
    throw new AleoError("invalid_amount");
  }
  return micro;
}

/** Reads one answer, or fails if it takes too long. */
async function get(
  url: string,
  fetchFn: FetchLike,
  signal?: AbortSignal,
): Promise<{ response: Response; text: string }> {
  const limit = new AbortController();
  const abort = () => limit.abort();
  const timer = setTimeout(abort, READ_MS);
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const response = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: limit.signal,
    });
    if (response.ok) return { response, text: await response.text() };
    // Nobody reads it, and it would keep its connection.
    await response.body?.cancel().catch(() => undefined);
    return { response, text: "" };
  } catch (error) {
    if (limit.signal.aborted && !signal?.aborted) {
      throw new AleoError("rpc_unavailable", error, `No answer in ${READ_MS / 1000} seconds`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function fetchJsonOrNull<T>(
  url: string,
  fetchFn: FetchLike,
  signal?: AbortSignal,
  strict = false,
): Promise<T | null> {
  // Reads can be repeated, so a server that is busy or briefly away is asked again, when it says to if it does.
  let { response, text } = await get(url, fetchFn, signal);
  for (let attempt = 1; attempt < READ_ATTEMPTS && RETRYABLE_READ_STATUSES.has(response.status); attempt++) {
    const seconds = Number(response.headers.get("Retry-After") ?? Number.NaN);
    if (seconds > MAX_RETRY_AFTER) break;
    await pause(Math.max(seconds >= 0 ? 1000 * seconds : 0, READ_RETRY_BASE_MS * 2 ** (attempt - 1)), signal);
    if (signal?.aborted) throw new AleoError("cancelled");
    ({ response, text } = await get(url, fetchFn, signal));
  }
  if (response.status === 404 && !strict) return null;
  if (!response.ok) {
    throw new AleoError("rpc_unavailable", undefined, `HTTP ${response.status}`);
  }
  if (strict && !text.trim()) throw new AleoError("invalid_response");
  if (!text.trim() || text.trim() === "null") return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text.trim() as unknown as T;
  }
}

/** Package-private access to the configured RPC transport for SDK program reads. */
export const sdkRequest = Symbol("sdkRequest");

export class AleoRpcClient {
  readonly network: AleoNetworkConfig;
  private readonly fetchFn: FetchLike;

  constructor(options: AleoRpcOptions = {}) {
    this.network = freezeAleoNetwork(options.network ?? ALEO_MAINNET);
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  [sdkRequest](input: RequestInfo | URL, init: RequestInit): Promise<Response> {
    return this.fetchFn(input, init);
  }

  private url(path: string): string {
    return `${networkEndpoint(this.network.rpcUrl, this.network.name)}${path}`;
  }

  async getLatestHeight(signal?: AbortSignal): Promise<number> {
    return aleoOperation(async () => {
      const value = await fetchJsonOrNull<number | string>(
        this.url("/block/height/latest"),
        this.fetchFn,
        signal,
      );
      const height = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
      if (!Number.isFinite(height) || height < 0) {
        throw new AleoError("invalid_response", undefined, "Invalid latest block height");
      }
      return height;
    });
  }

  async getMappingValue(
    programId: string,
    mappingName: string,
    key: string,
    signal?: AbortSignal,
    /** Require an explicit null to use a program default, never a missing RPC route or an empty response. */
    strict = false,
  ): Promise<string | null> {
    return aleoOperation(async () => {
      const value = await fetchJsonOrNull<string>(
        this.url(
          `/program/${encodeURIComponent(programId)}/mapping/${encodeURIComponent(mappingName)}/${encodeURIComponent(key)}`,
        ),
        this.fetchFn,
        signal,
        strict,
      );
      if (strict && value !== null && typeof value !== "string") throw new AleoError("invalid_response");
      return value === null ? null : String(value);
    });
  }

  /** Returns the public `usdcx_stablecoin.aleo/balances` amount in micro-USDCx (6 decimals). */
  async getPublicUsdcxBalance(address: string, signal?: AbortSignal): Promise<bigint> {
    const validAddress = assertValidAleoAddress(address);
    const raw = await this.getMappingValue(
      this.network.usdcxProgram,
      "balances",
      validAddress,
      signal,
    );
    return parseAleoUintLiteral(raw);
  }

  /** Returns the public `credits.aleo/account` balance in microcredits (6 decimals). */
  async getPublicCreditsBalance(address: string, signal?: AbortSignal): Promise<bigint> {
    const validAddress = assertValidAleoAddress(address);
    const raw = await this.getMappingValue(
      this.network.creditsProgram,
      "account",
      validAddress,
      signal,
    );
    return parseAleoUintLiteral(raw);
  }

  /** Fetches the current Sealance freeze-list root (`freeze_list_root[1u8]`). */
  async getFreezelistRoot(signal?: AbortSignal): Promise<string> {
    const raw = await this.getMappingValue(
      this.network.freezelistProgram,
      "freeze_list_root",
      "1u8",
      signal,
    );
    return raw ? raw.replace(/^"|"$/g, "") : EMPTY_FREEZELIST_ROOT;
  }

  /**
   * Fetches the published compliance freeze-list tree from Provable's indexer:
   * `GET /programs/{freezelistProgram}/compliance/freeze-list` -> string[] of field decimals.
   */
  async getComplianceFreezeListTree(signal?: AbortSignal): Promise<string[]> {
    return aleoOperation(async () => {
      const value = await fetchJsonOrNull<string[]>(
        this.url(
          `/programs/${encodeURIComponent(this.network.freezelistProgram)}/compliance/freeze-list`,
        ),
        this.fetchFn,
        signal,
      );
      if (!Array.isArray(value)) return [];
      return value.map(String);
    });
  }

  /**
   * Returns all currently frozen Aleo addresses from `usdcx_freezelist.aleo`.
   * Checks `freeze_list_root[1u8]` first so the common empty-list case costs 1 request.
   */
  async getFrozenAddresses(signal?: AbortSignal): Promise<string[]> {
    return aleoOperation(async () => {
      const root = await this.getFreezelistRoot(signal);
      if (root === EMPTY_FREEZELIST_ROOT) {
        return [];
      }

      const lastIndexRaw = await this.getMappingValue(
        this.network.freezelistProgram,
        "freeze_list_last_index",
        "true",
        signal,
      );
      if (!lastIndexRaw) return [];
      const lastIndex = Number(parseAleoUintLiteral(lastIndexRaw));
      if (!Number.isFinite(lastIndex) || lastIndex < 0) return [];

      const zeroAddr = "aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc";
      const addresses: string[] = [];
      const BATCH_SIZE = 16;

      for (let start = 0; start <= lastIndex; start += BATCH_SIZE) {
        const end = Math.min(start + BATCH_SIZE - 1, lastIndex);
        const batch = await Promise.all(
          Array.from({ length: end - start + 1 }, (_, i) =>
            this.getMappingValue(
              this.network.freezelistProgram,
              "freeze_list_index",
              `${start + i}u32`,
              signal,
            ),
          ),
        );
        for (const item of batch) {
          if (!item) continue;
          const cleaned = item.replace(/^"|"$/g, "").trim();
          if (cleaned && cleaned !== zeroAddr) {
            addresses.push(cleaned);
          }
        }
      }
      return addresses;
    });
  }

  /** The latest edition of a deployed program, with its source. */
  async getProgram(programId: string, signal?: AbortSignal): Promise<AleoProgramSource> {
    return aleoOperation(async () => {
      const path = `/program/${encodeURIComponent(programId)}`;
      const [source, latest] = await Promise.all([
        fetchJsonOrNull<string>(this.url(path), this.fetchFn, signal),
        fetchJsonOrNull<number | string>(this.url(`${path}/latest_edition`), this.fetchFn, signal),
      ]);
      const edition = Number(latest);
      if (
        typeof source !== "string" ||
        !source.includes(`program ${programId};`) ||
        latest === null ||
        !Number.isInteger(edition) ||
        edition < 0 ||
        edition > 65_535
      ) {
        throw new AleoError("invalid_response", undefined, `Invalid program ${programId}`);
      }
      return { source, edition };
    });
  }

  /** A program and everything it imports, imports first. `credits.aleo` is built in and left out. */
  async getProgramWithImports(
    programId: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, AleoProgramSource>> {
    const loaded = new Map<string, Promise<AleoProgramSource>>();
    const load = async (id: string): Promise<void> => {
      if (id === this.network.creditsProgram || loaded.has(id)) return;
      if (loaded.size >= MAX_PROGRAMS) {
        throw new AleoError("invalid_response", undefined, "Too many imported programs");
      }
      const program = this.getProgram(id, signal);
      loaded.set(id, program);
      await Promise.all(importsOf((await program).source).map(load));
    };
    await load(programId);

    const sorted = new Map<string, AleoProgramSource>();
    const visiting = new Set<string>();
    const add = async (id: string): Promise<void> => {
      if (sorted.has(id) || !loaded.has(id)) return;
      if (visiting.has(id)) throw new AleoError("invalid_response", undefined, "Circular program imports");
      visiting.add(id);
      const program = await loaded.get(id)!;
      for (const imported of importsOf(program.source)) await add(imported);
      sorted.set(id, program);
    };
    await add(programId);
    return sorted;
  }

  /** The paths from records' commitments to the latest state root, in the given order. */
  async getStatePaths(commitments: readonly string[], signal?: AbortSignal): Promise<string[]> {
    return aleoOperation(async () => {
      if (!commitments.length || !commitments.every((value) => /^\d+field$/.test(value))) {
        throw new AleoError("invalid_response", undefined, "Invalid record commitment");
      }
      const value = await fetchJsonOrNull<unknown>(
        this.url(`/statePaths?commitments=${commitments.join(",")}`),
        this.fetchFn,
        signal,
      );
      if (
        !Array.isArray(value) ||
        value.length !== commitments.length ||
        !value.every((path) => typeof path === "string" && path.startsWith("path1"))
      ) {
        throw new AleoError("invalid_response", undefined, "Invalid state paths");
      }
      return value as string[];
    });
  }

  async getLatestStateRoot(signal?: AbortSignal): Promise<string> {
    return aleoOperation(async () => {
      const value = await fetchJsonOrNull<string>(this.url("/stateRoot/latest"), this.fetchFn, signal);
      if (typeof value !== "string" || !/^sr1[a-z0-9]{58}$/.test(value)) {
        throw new AleoError("invalid_response", undefined, "Invalid state root");
      }
      return value;
    });
  }

  /**
   * Broadcasts a proven transaction. Sending the same one again is harmless, so a lost answer is retried.
   *
   * Throws `broadcast_failed` only if the network definitely did not take it, and otherwise `submission_unknown`. Both
   * carry the transaction's ID.
   *
   * @param options.mayContinue Asked before every attempt. Once it says no, or `signal` is aborted, nothing more is sent.
   */
  async broadcastTransaction(
    transaction: string,
    transactionId: string,
    options: { signal?: AbortSignal; mayContinue?: () => boolean } = {},
  ): Promise<void> {
    const { signal, mayContinue } = options;
    const stopped = () => {
      try {
        return signal?.aborted === true || mayContinue?.() === false;
      } catch {
        // Whoever cannot tell should not send.
        return true;
      }
    };
    let failure: unknown;
    let seen = false;
    for (let attempt = 0; attempt < BROADCAST_ATTEMPTS; attempt++) {
      if (attempt > 0) await pause(1000 * 2 ** (attempt - 1), signal);
      if (stopped()) {
        if (seen) break;
        throw new AleoError("cancelled", failure);
      }
      let response: Response;
      let body: string;
      const timeout = new AbortController();
      const abort = () => timeout.abort();
      const timer = setTimeout(abort, BROADCAST_MS);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        response = await this.fetchFn(this.url("/transaction/broadcast"), {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: transaction,
          signal: timeout.signal,
        });
        body = await response.text();
      } catch (error) {
        failure = error;
        seen = true;
        continue;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      }
      if (response.ok) {
        // The network answers with the ID. Any other answer may come from something in between.
        if (body.trim().replace(/^"|"$/g, "") === transactionId) return;
        failure = `HTTP ${response.status} without the transaction's ID`;
        seen = true;
        continue;
      }
      const detail = body.slice(0, 300);
      failure = `HTTP ${response.status}: ${detail}`;
      if (DEFINITE_REFUSALS.has(response.status)) {
        // An earlier attempt may have got through, which makes this one a duplicate.
        if (seen) break;
        throw new AleoError("broadcast_failed", failure, detail, transactionId);
      }
      // Busy (429) means it was not taken; anything else may have been.
      if (response.status !== 429) seen = true;
    }
    throw new AleoError(
      seen ? "submission_unknown" : "broadcast_failed",
      failure,
      typeof failure === "string" ? failure : undefined,
      transactionId,
    );
  }

  /** Fetches a confirmed (accepted or rejected) Aleo transaction, or `null` while pending. */
  async getConfirmedTransaction(
    transactionId: string,
    signal?: AbortSignal,
  ): Promise<AleoConfirmedTransaction | null> {
    return aleoOperation(async () => {
      const confirmed = await fetchJsonOrNull<unknown>(
        this.url(`/transaction/confirmed/${encodeURIComponent(transactionId)}`),
        this.fetchFn,
        signal,
      );
      if (!confirmed || typeof confirmed !== "object" || Array.isArray(confirmed)) {
        return null;
      }
      const record = confirmed as Record<string, unknown>;
      if (typeof record.status !== "string") return null;
      const status = record.status.toLowerCase();
      if (status !== "accepted" && status !== "rejected") return null;
      const transaction = record.transaction as {
        id?: unknown;
        type?: unknown;
        execution?: { transitions?: unknown };
      } | null;
      // snarkVM can record a rejection under a separate fee ID. Provable's ConfirmedTransactionJSON
      // has no original ID field; recovering it requires the rejected payload and fee transition.
      // Until we can verify that binding, a different fee ID must stay pending, even on this URL.
      if (!transactionId.trim() || transaction?.id !== transactionId) return null;
      if (
        transaction.type !== "execute" &&
        transaction.type !== "deploy" &&
        !(status === "rejected" && transaction.type === "fee")
      ) {
        return null;
      }
      const heightRaw =
        record.block_height ??
        (record.finalize as Record<string, unknown> | undefined)?.block_height;
      const blockHeight = typeof heightRaw === "number" ? heightRaw : undefined;
      if (status === "rejected") {
        return { transactionId, status: "rejected", blockHeight, transitions: [] };
      }
      const rawTransitions = Array.isArray(transaction.execution?.transitions)
        ? transaction.execution.transitions
        : [];
      const transitions: AleoTransition[] = [];
      for (const item of rawTransitions) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const t = item as Record<string, unknown>;
        if (
          typeof t.id !== "string" ||
          typeof t.program !== "string" ||
          typeof t.function !== "string"
        ) {
          continue;
        }
        const outputs: AleoTransitionOutput[] = [];
        if (Array.isArray(t.outputs)) {
          for (const out of t.outputs) {
            if (!out || typeof out !== "object" || Array.isArray(out)) continue;
            const o = out as Record<string, unknown>;
            if (typeof o.type !== "string") continue;
            outputs.push({
              type: o.type,
              ...(typeof o.id === "string" ? { id: o.id } : {}),
              ...(typeof o.value === "string" ? { value: o.value } : {}),
            });
          }
        }
        transitions.push({
          id: t.id,
          program: t.program,
          function: t.function,
          ...(Array.isArray(t.inputs) ? { inputs: t.inputs as Record<string, unknown>[] } : {}),
          outputs,
        });
      }
      return { transactionId, status: "confirmed", blockHeight, transitions };
    });
  }

  /** Checks whether an Aleo transaction ID has been confirmed on-chain. */
  async getTransactionStatus(
    transactionId: string,
    signal?: AbortSignal,
  ): Promise<AleoTransactionStatus> {
    const confirmed = await this.getConfirmedTransaction(transactionId, signal);
    if (!confirmed) return { transactionId, status: "pending" };
    return {
      transactionId,
      status: confirmed.status,
      ...(confirmed.blockHeight !== undefined ? { blockHeight: confirmed.blockHeight } : {}),
    };
  }
}
