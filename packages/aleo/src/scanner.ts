import { AleoError } from "./errors";
import { networkEndpoint, type AleoNetworkConfig } from "./network";
import { parseAleoUintLiteral, type FetchLike } from "./rpc";
import type { ProvableRecordScannerInstance, ProvableSdkModule } from "./sdk";

export interface AleoOwnedRecord {
  readonly programName: string;
  readonly recordName?: string;
  readonly recordPlaintext: string;
  readonly recordCiphertext?: string;
  readonly commitment?: string;
  readonly tag?: string;
  readonly spent?: boolean;
  readonly blockHeight?: number;
  readonly transactionId?: string;
}

export interface AleoUsdcxTokenRecord extends AleoOwnedRecord {
  readonly amount: bigint;
  readonly owner?: string;
}

/**
 * Extracts `amount: <N>u128` (and optional `owner: aleo1...`) from a decrypted
 * `usdcx_stablecoin.aleo` `Token` record plaintext.
 */
export function parseUsdcxTokenPlaintext(plaintext: string): {
  amount: bigint;
  owner?: string;
} | null {
  if (!plaintext || typeof plaintext !== "string") return null;
  const amountMatch = plaintext.match(/\bamount\s*:\s*(\d+u128(?:\.(?:private|public))?)/);
  if (!amountMatch) return null;
  const ownerMatch = plaintext.match(/\bowner\s*:\s*(aleo1[a-z0-9]{58})/);
  return {
    amount: parseAleoUintLiteral(amountMatch[1]),
    owner: ownerMatch?.[1],
  };
}

function mapRawRecord(
  raw: Record<string, unknown>,
  sdk: ProvableSdkModule,
  parsedViewKey: unknown,
): AleoOwnedRecord {
  const pick = (snake: string, camel: string): unknown => raw[snake] ?? raw[camel];
  const ciphertext = pick("record_ciphertext", "recordCiphertext") as string | undefined;
  let plaintext = (pick("record_plaintext", "recordPlaintext") as string | undefined) ?? "";

  if (!plaintext && ciphertext && sdk.RecordCiphertext) {
    try {
      const ct = sdk.RecordCiphertext.fromString(ciphertext);
      if (ct.isOwner(parsedViewKey)) {
        plaintext = ct.decrypt(parsedViewKey).toString();
      }
    } catch {
      // Leave empty if foreign or unreadable record
    }
  }

  return {
    programName: String(pick("program_name", "programName") ?? ""),
    recordName: pick("record_name", "recordName") as string | undefined,
    recordPlaintext: plaintext,
    recordCiphertext: ciphertext,
    commitment: raw.commitment as string | undefined,
    tag: raw.tag as string | undefined,
    spent: raw.spent as boolean | undefined,
    blockHeight: pick("block_height", "blockHeight") as number | undefined,
    transactionId: pick("transaction_id", "transactionId") as string | undefined,
  };
}

/**
 * A stable, non-secret identifier for one private record, used to keep a record that an
 * unconfirmed transfer already spent from being selected again. Prefers the on-chain
 * commitment or tag; falls back to the record nonce, which is unique per record.
 */
export function usdcxRecordKey(record: AleoOwnedRecord): string {
  if (record.commitment) return `c:${record.commitment}`;
  if (record.tag) return `t:${record.tag}`;
  const nonce = record.recordPlaintext.match(/\b_nonce\s*:\s*(\d+group)/);
  return nonce ? `n:${nonce[1]}` : `p:${record.recordPlaintext.replace(/\s+/g, "")}`;
}

export interface AleoScanProgress {
  readonly synced: boolean;
  readonly percentage?: number;
}

export class AleoRecordScanner {
  private readonly scanner: ProvableRecordScannerInstance;
  private readonly parsedViewKey: unknown;
  private readonly sdk: ProvableSdkModule;
  private readonly startBlock: number;
  private readonly onRegistered?: (uuid: string) => void;
  private registration: Promise<void> | null = null;
  private registeredUuid: string | null = null;
  /** Counts the times that {@link revoke} was called. What began before the last one must not register again. */
  private revocations = 0;

  constructor(options: {
    sdk: ProvableSdkModule;
    network: AleoNetworkConfig;
    viewKey: string;
    startBlock?: number;
    /** Invoked immediately once remote registration succeeds (before sync/pagination). */
    onRegistered?: (uuid: string) => void;
  }) {
    if (!options.sdk.RecordScanner) {
      throw new AleoError("sdk_unavailable", undefined, "RecordScanner export missing");
    }
    this.sdk = options.sdk;
    this.startBlock = options.startBlock ?? options.network.usdcxStartBlock;
    this.onRegistered = options.onRegistered;
    this.parsedViewKey = options.sdk.ViewKey.from_string(options.viewKey);
    // @provablehq/sdk's RecordScanner appends the network segment itself and
    // rejects URLs that already end in `/mainnet` or `/testnet`.
    const baseScannerUrl = options.network.scannerUrl
      .replace(/\/+$/, "")
      .replace(/\/(mainnet|testnet)$/, "");
    this.scanner = new options.sdk.RecordScanner({
      url: baseScannerUrl,
      viewKeys: [this.parsedViewKey],
      decryptEnabled: true,
      // Here instead, where it can be stopped.
      autoReRegister: false,
    });
  }

  /** Returns the scanner registration UUID once registered (for revocation on disable/logout). */
  getUuid(): string | null {
    return this.registeredUuid ?? (typeof this.scanner.uuid === "string" ? this.scanner.uuid : null);
  }

  /** Revokes the scanner registration if supported by the underlying SDK. */
  async revoke(): Promise<boolean> {
    this.revocations++;
    this.registration = null;
    this.registeredUuid = null;
    if (typeof this.scanner.revoke === "function") {
      try {
        const res = await this.scanner.revoke();
        return Boolean(res?.ok);
      } catch {
        return false;
      }
    }
    return false;
  }

  /** @param since `revocations` when the caller began. */
  private async ensureRegistered(since: number): Promise<void> {
    if (this.revocations !== since) throw new AleoError("cancelled");
    if (!this.registration) {
      const registration = (async () => {
        const res = await this.scanner.registerEncrypted(this.parsedViewKey, this.startBlock);
        if (!res.ok) {
          throw new AleoError(
            "scanner_failed",
            undefined,
            `HTTP ${res.status ?? "error"}: ${res.error?.message ?? "registration failed"}`,
          );
        }
        if (this.revocations !== since) {
          // Revoked before there was anything to revoke.
          await this.scanner.revoke?.().catch(() => undefined);
          throw new AleoError("cancelled");
        }
        const uuid =
          res.data?.uuid ?? (typeof this.scanner.uuid === "string" ? this.scanner.uuid : null);
        if (uuid) {
          this.registeredUuid = uuid;
          this.onRegistered?.(uuid);
        }
      })();
      this.registration = registration;
      // The next call tries again.
      registration.catch(() => {
        if (this.registration === registration) this.registration = null;
      });
    }
    return this.registration;
  }

  /**
   * Polls `scanner.status()` until the remote scanner has caught up to tip
   * so freshly registered accounts never return partial/empty balances.
   * Retries transient 429/5xx responses with bounded backoff.
   */
  async waitForSync(options: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    signal?: AbortSignal;
    onProgress?: (progress: AleoScanProgress) => void;
  } = {}): Promise<void> {
    return this.waitUntilSynced(this.revocations, options);
  }

  private async waitUntilSynced(
    since: number,
    options: Parameters<AleoRecordScanner["waitForSync"]>[0] & object,
  ): Promise<void> {
    const deadline = Date.now() + (options.timeoutMs ?? 90_000);
    await this.ensureRegistered(since);
    if (typeof this.scanner.status !== "function") return;

    const pollMs = options.pollIntervalMs ?? 1500;
    let reregistered = false;
    let transientRetries = 0;

    while (true) {
      if (options.signal?.aborted) {
        throw new AleoError("cancelled");
      }
      const status = await this.scanner.status();
      // Registering again would hand the view key over once more.
      if (options.signal?.aborted || this.revocations !== since) throw new AleoError("cancelled");
      if (!status.ok && status.status === 422 && !reregistered && Date.now() < deadline) {
        this.registration = null;
        await this.ensureRegistered(since);
        reregistered = true;
        continue;
      }
      if (!status.ok && (status.status === 429 || (status.status && status.status >= 500))) {
        transientRetries += 1;
        if (transientRetries <= 4 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, pollMs * Math.min(transientRetries, 3)));
          continue;
        }
      }
      if (!status.ok) {
        throw new AleoError(
          "scanner_failed",
          undefined,
          `HTTP ${status.status ?? "error"}: ${status.error?.message ?? "status check failed"}`,
        );
      }
      transientRetries = 0;
      const synced = Boolean(status.data?.synced);
      options.onProgress?.({ synced, percentage: status.data?.percentage });
      if (synced) return;
      if (Date.now() >= deadline) {
        throw new AleoError("scanner_failed", undefined, "Record scanner sync timed out");
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async findUnspentRecords(
    programName: string,
    recordName?: string,
    options: {
      waitForSync?: boolean;
      syncTimeoutMs?: number;
      signal?: AbortSignal;
      onScanProgress?: (progress: AleoScanProgress) => void;
    } = {},
  ): Promise<AleoOwnedRecord[]> {
    // Registering hands over the view key.
    if (options.signal?.aborted) throw new AleoError("cancelled");
    const since = this.revocations;
    await this.ensureRegistered(since);
    if (options.waitForSync) {
      await this.waitUntilSynced(since, {
        timeoutMs: options.syncTimeoutMs,
        signal: options.signal,
        onProgress: options.onScanProgress,
      });
    }

    const PAGE_SIZE = 1000;
    const MAX_PAGES = 20;
    const MAX_ATTEMPTS = 3;
    const MIN_PLAUSIBLE_PAGE_CAP = 20;
    const allRecords: AleoOwnedRecord[] = [];
    const seen = new Set<string>();

    for (let page = 0; page < MAX_PAGES; page++) {
      if (options.signal?.aborted) {
        throw new AleoError("cancelled");
      }
      let pageRows: Array<Record<string, unknown>> | null = null;
      let lastError = "unknown error";

      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (options.signal?.aborted) {
          throw new AleoError("cancelled");
        }
        try {
          const res = await this.scanner.owned({
            unspent: true,
            filter: {
              programs: [programName],
              ...(recordName ? { records: [recordName] } : {}),
              results_per_page: PAGE_SIZE,
              page,
            },
          });
          if (res.ok) {
            pageRows = res.data ?? [];
            break;
          }
          lastError = `HTTP ${res.status ?? "error"}: ${res.error?.message ?? "scan failed"}`;
          if (options.signal?.aborted || this.revocations !== since) throw new AleoError("cancelled");
          if (res.status === 422 && attempt === 0) {
            // The scanner forgot the registration.
            this.registration = null;
            await this.ensureRegistered(since);
            continue;
          }
          if (res.status && res.status < 500 && res.status !== 429) {
            break;
          }
        } catch (err) {
          if (err instanceof AleoError && err.code === "cancelled") throw err;
          lastError = err instanceof Error ? err.message : String(err);
        }
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
        }
      }

      if (pageRows === null) {
        throw new AleoError("scanner_failed", undefined, lastError);
      }
      let added = 0;
      for (const row of pageRows) {
        const mapped = mapRawRecord(row, this.sdk, this.parsedViewKey);
        const key = usdcxRecordKey(mapped);
        if (seen.has(key)) continue;
        seen.add(key);
        allRecords.push(mapped);
        added += 1;
      }
      // A short page normally ends the listing. A service that caps pages below the
      // requested size would look the same, so a page that is short but still large is
      // followed by one more request; a page that adds nothing new always stops.
      if (added === 0 || pageRows.length < MIN_PLAUSIBLE_PAGE_CAP) break;
    }

    return allRecords;
  }

  async findUnspentUsdcxRecords(
    usdcxProgram: string,
    options: {
      waitForSync?: boolean;
      syncTimeoutMs?: number;
      signal?: AbortSignal;
      onScanProgress?: (progress: AleoScanProgress) => void;
    } = {},
  ): Promise<AleoUsdcxTokenRecord[]> {
    const records = await this.findUnspentRecords(usdcxProgram, "Token", options);
    const tokens: AleoUsdcxTokenRecord[] = [];
    for (const rec of records) {
      if (rec.spent) continue;
      const parsed = parseUsdcxTokenPlaintext(rec.recordPlaintext);
      if (!parsed || parsed.amount <= 0n) continue;
      tokens.push({
        ...rec,
        amount: parsed.amount,
        owner: parsed.owner,
      });
    }
    // Sort largest first so single-record selection covers transfers cleanly
    tokens.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
    return tokens;
  }
}

/**
 * Picks the smallest unspent Token record that covers `requiredAmount`, minimizing
 * record fragmentation while avoiding unnecessary change.
 */
export function selectUsdcxRecord(
  records: readonly AleoUsdcxTokenRecord[],
  requiredAmount: bigint,
): AleoUsdcxTokenRecord {
  if (requiredAmount <= 0n) {
    throw new AleoError("invalid_amount");
  }
  const total = records.reduce((sum, r) => sum + r.amount, 0n);
  if (total < requiredAmount) {
    throw new AleoError("insufficient_funds");
  }

  let best: AleoUsdcxTokenRecord | null = null;
  for (const rec of records) {
    if (rec.amount >= requiredAmount) {
      if (!best || rec.amount < best.amount) {
        best = rec;
      }
    }
  }
  if (!best) {
    throw new AleoError("record_fragmented");
  }
  return best;
}

/**
 * Revokes a previously registered Record Scanner UUID directly over HTTPS without
 * needing WASM or the user's mnemonic. Returns `true` if the server acknowledged
 * revocation (HTTP 2xx or 404/422 already gone).
 */
export async function revokeAleoScannerUuid(options: {
  network: AleoNetworkConfig;
  uuid: string;
  fetch?: FetchLike;
  signal?: AbortSignal;
}): Promise<boolean> {
  const uuid = options.uuid.trim();
  if (!uuid) return false;
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const url = `${networkEndpoint(options.network.scannerUrl, options.network.name)}/revoke`;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(uuid),
      signal: options.signal,
    });
    return res.ok || res.status === 404 || res.status === 422;
  } catch {
    return false;
  }
}
