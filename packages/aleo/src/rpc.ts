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

const READ_RETRIES = 2;
const READ_RETRY_BASE_MS = 250;
const RETRYABLE_READ_STATUSES = new Set([429, 502, 503, 504]);

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AleoError("cancelled"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AleoError("cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchJsonOrNull<T>(
  url: string,
  fetchFn: FetchLike,
  signal?: AbortSignal,
): Promise<T | null> {
  // Reads are idempotent, so a throttled or briefly unavailable endpoint is retried
  // a bounded number of times instead of failing a send that needs several lookups.
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });
    if (attempt >= READ_RETRIES || !RETRYABLE_READ_STATUSES.has(res.status)) break;
    await res.body?.cancel().catch(() => undefined);
    await abortableDelay(READ_RETRY_BASE_MS * 2 ** attempt, signal);
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new AleoError("rpc_unavailable", undefined, `HTTP ${res.status}`);
  }
  const text = await res.text();
  if (!text.trim() || text.trim() === "null") return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text.trim() as unknown as T;
  }
}

export class AleoRpcClient {
  readonly network: AleoNetworkConfig;
  private readonly fetchFn: FetchLike;

  constructor(options: AleoRpcOptions = {}) {
    this.network = freezeAleoNetwork(options.network ?? ALEO_MAINNET);
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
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
  ): Promise<string | null> {
    return aleoOperation(async () => {
      const value = await fetchJsonOrNull<string>(
        this.url(
          `/program/${encodeURIComponent(programId)}/mapping/${encodeURIComponent(mappingName)}/${encodeURIComponent(key)}`,
        ),
        this.fetchFn,
        signal,
      );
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

  /** Checks whether an Aleo transaction ID has been confirmed on-chain. */
  async getTransactionStatus(
    transactionId: string,
    signal?: AbortSignal,
  ): Promise<AleoTransactionStatus> {
    return aleoOperation(async () => {
      const confirmed = await fetchJsonOrNull<unknown>(
        this.url(`/transaction/confirmed/${encodeURIComponent(transactionId)}`),
        this.fetchFn,
        signal,
      );
      if (!confirmed || typeof confirmed !== "object" || Array.isArray(confirmed)) {
        return { transactionId, status: "pending" };
      }
      const record = confirmed as Record<string, unknown>;
      const statusStr = String(record.status ?? "").toLowerCase();
      if (statusStr === "rejected") {
        return { transactionId, status: "rejected" };
      }
      // Require an explicit accepted confirmation shape (status === "accepted" or transaction payload).
      const hasTxPayload =
        (typeof record.transaction === "object" && record.transaction !== null) ||
        (typeof record.execution === "object" && record.execution !== null);
      if (statusStr !== "accepted" && !hasTxPayload) {
        return { transactionId, status: "pending" };
      }
      const heightRaw =
        record.block_height ??
        (record.finalize as Record<string, unknown> | undefined)?.block_height;
      const blockHeight = typeof heightRaw === "number" ? heightRaw : undefined;
      return { transactionId, status: "confirmed", blockHeight };
    });
  }
}
