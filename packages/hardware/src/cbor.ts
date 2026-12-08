/**
 * The subset of CBOR (RFC 8949) Jade speaks: integers, byte and text strings,
 * arrays, text-keyed maps, booleans and null. Definite lengths only.
 */

export type CborValue =
  | number
  | bigint
  | string
  | boolean
  | null
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue };

const text = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true });

function head(major: number, value: number | bigint, out: number[]): void {
  const m = major << 5;
  const n = BigInt(value);
  if (n < 24n) out.push(m | Number(n));
  else if (n < 0x100n) out.push(m | 24, Number(n));
  else if (n < 0x1_0000n) out.push(m | 25, Number(n >> 8n), Number(n & 0xffn));
  else if (n < 0x1_0000_0000n) {
    out.push(m | 26);
    for (let shift = 24n; shift >= 0n; shift -= 8n) out.push(Number((n >> shift) & 0xffn));
  } else if (n < 0x1_0000_0000_0000_0000n) {
    out.push(m | 27);
    for (let shift = 56n; shift >= 0n; shift -= 8n) out.push(Number((n >> shift) & 0xffn));
  } else throw new RangeError("CBOR integer out of range");
}

function write(value: CborValue, out: number[]): void {
  if (value === null) out.push(0xf6);
  else if (typeof value === "boolean") out.push(value ? 0xf5 : 0xf4);
  else if (typeof value === "number" || typeof value === "bigint") {
    if (typeof value === "number" && !Number.isSafeInteger(value)) throw new RangeError("CBOR floats are not supported");
    if (value < 0) head(1, -BigInt(value) - 1n, out);
    else head(0, value, out);
  } else if (typeof value === "string") {
    const bytes = text.encode(value);
    head(3, bytes.length, out);
    for (const b of bytes) out.push(b);
  } else if (value instanceof Uint8Array) {
    head(2, value.length, out);
    for (const b of value) out.push(b);
  } else if (Array.isArray(value)) {
    head(4, value.length, out);
    for (const item of value) write(item, out);
  } else {
    const entries = Object.entries(value);
    head(5, entries.length, out);
    for (const [key, item] of entries) {
      write(key, out);
      write(item, out);
    }
  }
}

export function encodeCbor(value: CborValue): Uint8Array {
  const out: number[] = [];
  write(value, out);
  return Uint8Array.from(out);
}

/** Thrown while a value's bytes have not all arrived. */
class Incomplete extends Error {}

const MAX_DEPTH = 16;

function read(bytes: Uint8Array, at: number, depth: number): [CborValue, number] {
  if (depth > MAX_DEPTH) throw new RangeError("CBOR nesting too deep");
  if (at >= bytes.length) throw new Incomplete();
  const initial = bytes[at]!;
  const major = initial >> 5;
  const info = initial & 0x1f;
  let pos = at + 1;
  if (major === 7) {
    if (info === 20) return [false, pos];
    if (info === 21) return [true, pos];
    if (info === 22 || info === 23) return [null, pos];
    throw new RangeError(`unsupported CBOR simple value ${info}`);
  }
  let arg: bigint;
  if (info < 24) arg = BigInt(info);
  else if (info <= 27) {
    const width = 1 << (info - 24);
    if (pos + width > bytes.length) throw new Incomplete();
    arg = 0n;
    for (let i = 0; i < width; i++) arg = (arg << 8n) | BigInt(bytes[pos + i]!);
    pos += width;
  } else throw new RangeError("indefinite-length CBOR is not supported");
  const small = (n: bigint) => (n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n);
  if (major === 0) return [small(arg), pos];
  if (major === 1) return [arg < BigInt(Number.MAX_SAFE_INTEGER) ? -1 - Number(arg) : -1n - arg, pos];
  if (arg > 0x1000_0000n) throw new RangeError("CBOR length too large");
  const length = Number(arg);
  if (major === 2 || major === 3) {
    if (pos + length > bytes.length) throw new Incomplete();
    const slice = bytes.slice(pos, pos + length);
    return [major === 2 ? slice : utf8.decode(slice), pos + length];
  }
  if (major === 4) {
    const items: CborValue[] = [];
    for (let i = 0; i < length; i++) {
      const [item, next] = read(bytes, pos, depth + 1);
      items.push(item);
      pos = next;
    }
    return [items, pos];
  }
  if (major === 5) {
    const map: { [key: string]: CborValue } = {};
    for (let i = 0; i < length; i++) {
      const [key, afterKey] = read(bytes, pos, depth + 1);
      if (typeof key !== "string") throw new RangeError("CBOR map keys must be text");
      const [item, next] = read(bytes, afterKey, depth + 1);
      // Not an assignment: a `__proto__` key must stay an own property.
      Object.defineProperty(map, key, { value: item, enumerable: true, writable: true, configurable: true });
      pos = next;
    }
    return [map, pos];
  }
  throw new RangeError("CBOR tags are not supported");
}

/**
 * Decodes the value at the start of `bytes`. Returns `null` while the value is
 * still incomplete, so a caller can keep appending what a serial port delivers.
 */
export function decodeCborPrefix(bytes: Uint8Array): { value: CborValue; length: number } | null {
  try {
    const [value, length] = read(bytes, 0, 0);
    return { value, length };
  } catch (e) {
    if (e instanceof Incomplete) return null;
    throw e;
  }
}
