import {
  formatZatoshis,
  zip321Uri,
  type WalletSnapshot
} from "@z-stack/core";

/** Full JSON.parse of the IndexedDB blob. Bigger wallets use a header peek so the UI thread does not freeze. */
export const PEEK_FULL_PARSE_MAX = 4 * 1024 * 1024;
const BINARY_PREFIX = new TextEncoder().encode("ZSTKCBR");
const BINARY_PREFIX_LENGTH = BINARY_PREFIX.byteLength + 1;
const MAX_BINARY_PREVIEW = 16 * 1024;

export type PeekFields = {
  magic?: string;
  network?: string;
  unifiedAddress?: string;
  transparentAddress?: string | null;
  birthday?: number;
  scannedHeight?: number;
  treesReady?: boolean;
  viewOnly?: boolean;
  hardware?: WalletSnapshot["hardware"] | null;
  ufvk?: string;
  saplingAvailable?: number;
  orchardAvailable?: number;
  ironwoodAvailable?: number;
  transparentAvailable?: number;
  totalAvailable?: number;
  totalPending?: number;
  /** Set while compact outputs are still queued. Peek must not recount those notes. */
  verificationPending?: boolean;
  deferredOutputs?: unknown[];
  notes?: Array<{ pool?: string; valueZat?: number; spent?: boolean }>;
  utxos?: Array<{ valueZat?: number; spent?: boolean }>;
};

function verificationQueued(snap: PeekFields): boolean {
  return snap.verificationPending === true
    || (Array.isArray(snap.deferredOutputs) && snap.deferredOutputs.length > 0);
}

export function jsonStringField(text: string, key: string): string | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`).exec(text);
  return m?.[1];
}

export function jsonNumField(text: string, key: string): number | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*(-?\\d+)`).exec(text);
  return m ? Number(m[1]) : undefined;
}

export function jsonHardwareField(text: string): WalletSnapshot["hardware"] {
  const m = /"hardware"\s*:\s*(\{[^{}]*\})/.exec(text);
  if (!m) return undefined;
  try {
    const h = JSON.parse(m[1]!) as WalletSnapshot["hardware"];
    return h && (h.device === "keystone" || h.device === "ledger") ? h : undefined;
  } catch {
    return undefined;
  }
}

export function jsonBoolField(text: string, key: string): boolean | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*(true|false)`).exec(text);
  if (!m) return undefined;
  return m[1] === "true";
}

export function extractJsonArray(text: string, start: number): string | null {
  if (text[start] !== "[") return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "[") depth += 1;
    else if (c === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function jsonNamedArray(text: string, key: string): unknown[] | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*\\[`).exec(text);
  if (!m || m.index == null) return undefined;
  const start = text.indexOf("[", m.index);
  if (start < 0) return undefined;
  const slice = extractJsonArray(text, start);
  if (!slice) return undefined;
  try {
    const parsed: unknown = JSON.parse(slice);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function walletFromPeek(snap: PeekFields, binary = false): WalletSnapshot | null {
  if (snap.magic !== "zstk1" || !snap.unifiedAddress) return null;
  const queued = verificationQueued(snap);
  let sapling = binary || queued ? snap.saplingAvailable ?? 0 : 0;
  let orchard = 0;
  let ironwood = binary || queued ? snap.ironwoodAvailable ?? 0 : 0;
  // A queued receipt is already in the engine totals. Adding its note row
  // again paints the same zatoshis as both spendable and pending.
  if (!queued) {
    for (const n of snap.notes ?? []) {
      if (n.spent) continue;
      const v = Number(n.valueZat) || 0;
      if (n.pool === "sapling") sapling += v;
      else if (n.pool === "ironwood") ironwood += v;
      else orchard += v;
    }
  }
  let transparent = binary || queued ? snap.transparentAvailable ?? 0 : 0;
  if (!queued) {
    for (const u of snap.utxos ?? []) {
      if (!u.spent) transparent += Number(u.valueZat) || 0;
    }
  }
  if (queued || !(snap.notes && snap.notes.length)) {
    orchard = Number(snap.orchardAvailable) || orchard;
  }
  const headerAvailable = Number(snap.totalAvailable) || 0;
  const summed = sapling + orchard + ironwood + transparent;
  const total = queued
    ? (typeof snap.totalAvailable === "number" ? snap.totalAvailable : summed)
    : summed || headerAvailable;
  const pending = Number(snap.totalPending) || 0;
  const ua = snap.unifiedAddress;
  return {
    network: snap.network || "",
    server: "",
    birthdayHeight: snap.birthday ?? 1,
    unifiedAddress: ua,
    transparentAddress: snap.transparentAddress ?? null,
    zip321: zip321Uri(ua),
    scannedHeight: snap.scannedHeight,
    treesReady: !!snap.treesReady,
    spendReady: false,
    // A hardware wallet spends through its device.
    viewOnly: !!snap.viewOnly && !snap.hardware,
    ...(snap.hardware ? { hardware: snap.hardware } : {}),
    ufvk: snap.ufvk,
    balance: {
      saplingAvailable: sapling,
      orchardAvailable: orchard,
      ironwoodAvailable: ironwood,
      transparentAvailable: transparent,
      totalAvailable: total,
      totalPending: pending,
      ...(queued ? { verificationPending: true } : {}),
      saplingZec: formatZatoshis(BigInt(sapling)),
      orchardZec: formatZatoshis(BigInt(orchard)),
      ironwoodZec: formatZatoshis(BigInt(ironwood)),
      transparentZec: formatZatoshis(BigInt(transparent)),
      totalZec: formatZatoshis(BigInt(total)),
      pendingZec: formatZatoshis(BigInt(pending)),
    },
  };
}

/** UA + keys + notes from the start of a zstk1 blob. Works on truncated JSON (full parse not required). */
export function peekSnapshotHeader(bytes: Uint8Array): WalletSnapshot | null {
  const text = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.byteLength, 512 * 1024)));
  if (!/"magic"\s*:\s*"zstk1"/.test(text)) return null;
  const unifiedAddress = jsonStringField(text, "unifiedAddress");
  if (!unifiedAddress) return null;
  const notes = jsonNamedArray(text, "notes") as PeekFields["notes"];
  const utxos = jsonNamedArray(text, "utxos") as PeekFields["utxos"];
  return walletFromPeek({
    magic: "zstk1",
    network: jsonStringField(text, "network"),
    unifiedAddress,
    transparentAddress: jsonStringField(text, "transparentAddress") ?? null,
    birthday: jsonNumField(text, "birthday"),
    scannedHeight: jsonNumField(text, "scannedHeight"),
    treesReady: jsonBoolField(text, "treesReady"),
    viewOnly: jsonBoolField(text, "viewOnly"),
    hardware: jsonHardwareField(text),
    ufvk: jsonStringField(text, "ufvk"),
    saplingAvailable: jsonNumField(text, "saplingAvailable"),
    orchardAvailable: jsonNumField(text, "orchardAvailable"),
    ironwoodAvailable: jsonNumField(text, "ironwoodAvailable"),
    transparentAvailable: jsonNumField(text, "transparentAvailable"),
    totalAvailable: jsonNumField(text, "totalAvailable"),
    totalPending: jsonNumField(text, "totalPending"),
    verificationPending: jsonBoolField(text, "verificationPending"),
    notes,
    utxos,
  });
}

export function peekSnapshotJson(bytes: Uint8Array): WalletSnapshot | null {
  try {
    return walletFromPeek(JSON.parse(new TextDecoder().decode(bytes)) as PeekFields);
  } catch {
    return null;
  }
}

function peekBinarySnapshot(bytes: Uint8Array): WalletSnapshot | null {
  const start = BINARY_PREFIX_LENGTH + 4;
  if (bytes.byteLength <= start) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, start)
    .getUint32(BINARY_PREFIX_LENGTH, true);
  if (length === 0 || length > MAX_BINARY_PREVIEW || start + length >= bytes.byteLength) return null;
  try {
    const preview = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(start, start + length))) as PeekFields;
    if (!preview || !["mainnet", "testnet", "regtest"].includes(preview.network ?? "") ||
        typeof preview.unifiedAddress !== "string" || typeof preview.ufvk !== "string" ||
        ![preview.birthday, preview.scannedHeight, preview.saplingAvailable, preview.orchardAvailable,
          preview.ironwoodAvailable, preview.transparentAvailable, preview.totalAvailable, preview.totalPending]
          .every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
        preview.notes !== undefined || preview.utxos !== undefined) return null;
    return walletFromPeek(preview, true);
  } catch {
    return null;
  }
}

/** Last-known UA and balances from a wallet checkpoint. No wasm, no trees, no network. */
export function peekSnapshotBytes(bytes: Uint8Array): WalletSnapshot | null {
  if (BINARY_PREFIX.every((byte, index) => bytes[index] === byte)) {
    return bytes[BINARY_PREFIX.byteLength] === 0x31 ? peekBinarySnapshot(bytes) : null;
  }
  if (bytes.byteLength > PEEK_FULL_PARSE_MAX) {
    return peekSnapshotHeader(bytes) ?? peekSnapshotJson(bytes);
  }
  return peekSnapshotJson(bytes) ?? peekSnapshotHeader(bytes);
}
