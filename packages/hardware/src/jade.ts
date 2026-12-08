/**
 * Blockstream Jade. Its RPC is CBOR messages over a serial port (USB or BLE);
 * this file speaks it directly. Stock firmware signs PSBTs, including P2WSH
 * inputs whose witness script names one of the device's keys.
 *
 * ```ts
 * const port = await navigator.serial.requestPort({ filters: JADE_USB_FILTERS });
 * const jade = jadeSigner(await webSerialJade(port), { network: "mainnet" });
 * const { psbt } = await jade.signPsbt({ network: "mainnet", psbt });
 * ```
 */

import { decodeCborPrefix, encodeCbor, type CborValue } from "./cbor";
import {
  compactSignature,
  HardwareError,
  parsePath,
  type BitcoinNetwork,
  type BitcoinSigner,
  type SignPsbtRequest,
  type SignPsbtResult,
  decodeXpub,
  toHex,
} from "./types";

/** A byte pipe to the device. `read` resolves with the next bytes to arrive, or an empty array at end of stream. */
export type JadeTransport = {
  write(bytes: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array>;
  close?(): Promise<void>;
};

/** An HTTP call the device asks its host to make (the blind PIN server, when unlocking). */
export type JadeHttpRequest = {
  urls: string[];
  method: "GET" | "POST";
  accept?: string;
  data?: CborValue;
};

export type JadeOptions = {
  network: BitcoinNetwork;
  /** Makes the device's PIN-server calls. Defaults to `fetch`. */
  http?: (request: JadeHttpRequest) => Promise<CborValue>;
};

/** USB serial bridges Jade units ship with, for `navigator.serial.requestPort`. */
export const JADE_USB_FILTERS = [
  { usbVendorId: 0x10c4, usbProductId: 0xea60 },
  { usbVendorId: 0x1a86, usbProductId: 0x55d4 },
  { usbVendorId: 0x0403, usbProductId: 0x6001 },
  { usbVendorId: 0x1a86, usbProductId: 0x7523 },
  { usbVendorId: 0x303a, usbProductId: 0x4001 },
  { usbVendorId: 0x303a, usbProductId: 0x1001 },
];

type SerialPortLike = {
  open(options: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
};

/** Opens a Web Serial port as a Jade transport. */
export async function webSerialJade(port: SerialPortLike): Promise<JadeTransport> {
  await port.open({ baudRate: 115_200 });
  if (!port.readable || !port.writable) throw new HardwareError("hardware_transport", "the serial port did not open");
  const reader = port.readable.getReader();
  const writer = port.writable.getWriter();
  return {
    write: (bytes) => writer.write(bytes),
    read: async () => (await reader.read()).value ?? new Uint8Array(),
    close: async () => {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
      await writer.close().catch(() => undefined);
      await port.close();
    },
  };
}

const JADE_NETWORK: Record<BitcoinNetwork, string> = { mainnet: "mainnet", testnet: "testnet", regtest: "localtest" };

// https://github.com/Blockstream/Jade/blob/master/docs/index.rst (error codes)
const USER_CANCELLED = -32000;
const HW_LOCKED = -32002;

type Reply = { id: string; result?: CborValue; error?: { code?: number; message?: string }; seqnum?: number; seqlen?: number };

const isRecord = (v: CborValue | undefined): v is { [key: string]: CborValue } =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

async function defaultHttp(request: JadeHttpRequest): Promise<CborValue> {
  // The device names the URL, so it is held to HTTPS and never sent this page's cookies.
  const url = request.urls.find((u) => {
    const parsed = new URL(u);
    return parsed.protocol === "https:" && !parsed.hostname.endsWith(".onion");
  });
  if (!url) throw new HardwareError("hardware_transport", "the device offered no reachable PIN server");
  const json = request.accept === "json" || request.accept === "application/json";
  const response = await fetch(url, {
    method: request.method,
    credentials: "omit",
    ...(request.method === "POST" ? { body: json ? JSON.stringify(request.data) : String(request.data) } : {}),
  });
  if (!response.ok) throw new HardwareError("hardware_transport", `PIN server answered ${response.status}`);
  return json ? ((await response.json()) as CborValue) : await response.text();
}

export type JadeClient = {
  call(method: string, params?: CborValue): Promise<CborValue>;
  /** A call whose result may arrive in several parts (`sign_psbt`). */
  callBytes(method: string, params: CborValue): Promise<Uint8Array>;
  close(): Promise<void>;
};

/** The request/reply layer. One call at a time; the device answers in order. */
export function jadeClient(transport: JadeTransport, http: (request: JadeHttpRequest) => Promise<CborValue> = defaultHttp): JadeClient {
  let pending = new Uint8Array();
  let counter = Math.floor(Math.random() * 800_000) + 100_000;
  let tail: Promise<unknown> = Promise.resolve();

  const nextMessage = async (): Promise<{ [key: string]: CborValue }> => {
    for (;;) {
      const decoded = decodeCborPrefix(pending);
      if (decoded) {
        pending = pending.slice(decoded.length);
        // Debug firmware interleaves `{ log }` messages; anything else without an id is noise.
        if (isRecord(decoded.value) && typeof decoded.value.id === "string") return decoded.value;
        continue;
      }
      const chunk = await transport.read();
      if (chunk.length === 0) throw new HardwareError("hardware_transport", "the Jade disconnected");
      const joined = new Uint8Array(pending.length + chunk.length);
      joined.set(pending);
      joined.set(chunk, pending.length);
      pending = joined;
    }
  };

  const exchange = async (method: string, params?: CborValue): Promise<Reply> => {
    const id = String(counter++);
    await transport.write(encodeCbor(params === undefined ? { method, id } : { method, id, params }));
    const reply = (await nextMessage()) as unknown as Reply;
    if (reply.id !== id && !(reply.id === "00" && reply.error)) {
      throw new HardwareError("hardware_transport", "the Jade answered a different request");
    }
    if (reply.error) {
      const message = reply.error.message ?? "the Jade refused the request";
      if (reply.error.code === USER_CANCELLED) throw new HardwareError("hardware_cancelled", message);
      if (reply.error.code === HW_LOCKED) throw new HardwareError("hardware_locked", message);
      throw new HardwareError("hardware_rejected", message);
    }
    return reply;
  };

  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(run);
    tail = next.catch(() => undefined);
    return next;
  };

  const call = (method: string, params?: CborValue) =>
    serialized(async () => {
      let reply = await exchange(method, params);
      // The device may answer with an HTTP call to make on its behalf, any number of times.
      for (let hop = 0; hop < 8; hop++) {
        const request = isRecord(reply.result) ? reply.result.http_request : undefined;
        if (!isRecord(request)) return reply.result ?? null;
        const body = await http(request.params as unknown as JadeHttpRequest);
        reply = await exchange(String(request["on-reply"]), body);
      }
      throw new HardwareError("hardware_transport", "the Jade kept asking for HTTP calls");
    });

  const callBytes = (method: string, params: CborValue) =>
    serialized(async () => {
      const first = String(counter);
      let reply = await exchange(method, params);
      const parts: Uint8Array[] = [];
      for (;;) {
        if (!(reply.result instanceof Uint8Array)) throw new HardwareError("hardware_transport", "the Jade did not return bytes");
        parts.push(reply.result);
        if (reply.seqnum === undefined || reply.seqlen === undefined || reply.seqnum >= reply.seqlen) break;
        reply = await exchange("get_extended_data", { origid: first, orig: method, seqnum: reply.seqnum + 1, seqlen: reply.seqlen });
      }
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const part of parts) {
        out.set(part, at);
        at += part.length;
      }
      return out;
    });

  return { call, callBytes, close: async () => transport.close?.() };
}

/** A Jade signer. Unlocks the device (PIN entry on the unit) on first use. */
export function jadeSigner(transport: JadeTransport, options: JadeOptions): BitcoinSigner & { close(): Promise<void> } {
  const client = jadeClient(transport, options.http);
  let unlocked: Promise<void> | null = null;
  const unlock = () =>
    (unlocked ??= (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const ok = await client.call("auth_user", { network: JADE_NETWORK[options.network], epoch: Math.floor(Date.now() / 1000) });
        if (ok === true) return;
      }
      throw new HardwareError("hardware_locked", "the Jade stayed locked");
    })().catch((e: unknown) => {
      unlocked = null;
      throw e;
    }));

  // A unit that locked itself since the last call (timeout, on-device logout) is unlocked again, once.
  const unlockedCall = async <T>(run: () => Promise<T>): Promise<T> => {
    await unlock();
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof HardwareError) || e.code !== "hardware_locked") throw e;
      unlocked = null;
      await unlock();
      return run();
    }
  };

  const xpub = async (path: string, network: BitcoinNetwork) => {
    const result = await unlockedCall(() => client.call("get_xpub", { network: JADE_NETWORK[network], path: parsePath(path) }));
    if (typeof result !== "string") throw new HardwareError("hardware_transport", "the Jade did not return an xpub");
    return result;
  };

  return {
    device: "jade",
    xpub,
    // Jade has no fingerprint call: a child xpub carries its parent's fingerprint.
    fingerprint: async () => {
      return toHex((await decodeXpub(await xpub("m/0'", options.network))).parentFingerprint);
    },
    // No anti-exfil commitment is sent, so the Jade signs with the RFC 6979 nonce.
    signMessage: async (path, message) => {
      const result = await unlockedCall(() => client.call("sign_message", { path: parsePath(path), message }));
      if (typeof result !== "string") throw new HardwareError("hardware_transport", "the Jade did not return a signature");
      return compactSignature(result);
    },
    signPsbt: async (request: SignPsbtRequest): Promise<SignPsbtResult> => {
      const psbt = await unlockedCall(() => client.callBytes("sign_psbt", { network: JADE_NETWORK[request.network], psbt: request.psbt }));
      return { psbt };
    },
    close: client.close,
  };
}
