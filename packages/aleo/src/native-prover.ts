import { createAleoLocalProver, type AleoLocalProver } from "./local-prover";
import type { ProverCall, ProverMessage } from "./prover-protocol";

/**
 * How a page talks to the native app around it. This is the object that Android's `WebViewCompat.addWebMessageListener`
 * adds to a page. On iOS the app adds one like it.
 */
export interface AleoNativePort {
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
}

/** An app that proves for this page. */
export interface AleoNativeApp {
  readonly port: AleoNativePort;
  /** Threads that it proves with. */
  readonly threads: number;
  /** Why this device cannot prove, or `null` if it can. */
  readonly obstacle: "low_memory" | null;
}

/** The messages that this version understands. An app that speaks another one is not used. */
const PROTOCOL = 1;

/**
 * The app around this page, if it has a prover: a web view with the `AleoWebBridge` of `native/aleo`. Only the page itself
 * has one, not the frames in it.
 */
export function findAleoNativeApp(scope: object = globalThis): AleoNativeApp | null {
  const { aleoNativeProver: port, aleoNativeProverInfo: info } = scope as {
    aleoNativeProver?: AleoNativePort;
    aleoNativeProverInfo?: { protocol: number; threads: number; lowMemory: boolean };
  };
  if (!port || info?.protocol !== PROTOCOL) return null;
  return { port, threads: info.threads, obstacle: info.lowMemory ? "low_memory" : null };
}

export interface AleoNativeProverOptions extends Pick<AleoNativeApp, "port" | "threads"> {
  /** See `AleoLocalProverOptions`. */
  idleMs?: number;
}

/** What the page sends. A new session ends the one before it, so that a page that was reloaded leaves nothing behind. */
export type AleoNativeRequest = { readonly session: string } & (
  | ({ readonly id: number } & ProverCall)
  /** Stops what is running and frees the prover's memory. */
  | { readonly call: "close" }
);

/** What the app answers, in the shape that the browser's prover does. */
export type AleoNativeAnswer = { readonly session: string } & ProverMessage;

/** The session that each app works for, which has only one at a time. */
const current = new WeakMap<AleoNativePort, NativeWorker>();

/** As much of a `Worker` as a prover's session uses, with the app on the other side. */
class NativeWorker implements Pick<Worker, "postMessage" | "terminate" | "onmessage" | "onerror"> {
  onmessage: Worker["onmessage"] = null;
  onerror: Worker["onerror"] = null;
  readonly #session = crypto.randomUUID();
  /** The calls whose result needs more than JSON has. */
  readonly #quotes = new Set<number>();

  constructor(private readonly port: AleoNativePort) {
    const displaced = current.get(port);
    current.set(port, this);
    port.onmessage = ({ data }) => {
      const { session, ...message } = JSON.parse(data) as AleoNativeAnswer;
      if (session === this.#session && current.get(port) === this) this.#receive(message as ProverMessage);
    };
    displaced?.onerror?.call(displaced as never, { message: "Another prover took over the app" } as ErrorEvent);
  }

  postMessage(message: { id: number } & ProverCall): void {
    if (message.call === "quote") this.#quotes.add(message.id);
    this.#send({ session: this.#session, ...message });
  }

  terminate(): void {
    if (current.get(this.port) !== this) return;
    current.delete(this.port);
    try {
      this.#send({ session: this.#session, call: "close" });
    } catch {
      // Without a connection to the app there is nothing left to stop.
    }
  }

  #send(request: AleoNativeRequest): void {
    this.port.postMessage(JSON.stringify(request));
  }

  #receive(message: ProverMessage): void {
    let data = message;
    if ("result" in message && this.#quotes.delete(message.id)) {
      const quote = message.result as { microcredits: number };
      data = { id: message.id, result: { ...quote, microcredits: BigInt(quote.microcredits) } };
    }
    this.onmessage?.call(this as never, { data } as MessageEvent<ProverMessage>);
  }
}

/**
 * Creates a prover that runs in the native app around this page, with `crates/aleo-prover/native`. The app downloads and
 * keeps the setup files. Nothing is loaded before the first call.
 */
export function createAleoNativeProver({ port, threads, idleMs }: AleoNativeProverOptions): AleoLocalProver {
  const { authorize: _, ...prover } = createAleoLocalProver({
    // The app has its own.
    assetsUrl: "",
    setupUrl: "",
    threads,
    idleMs,
    gpu: "off",
    createWorker: () => new NativeWorker(port) as unknown as Worker,
  });
  // The private key stays in the page, where the SDK signs.
  return prover;
}
