import type { AleoAccount, AleoCall, AleoProgram, SignerCall, SignerMessage, SignerResults } from "./protocol.ts";

export type { AleoAccount, AleoCall, AleoProgram } from "./protocol.ts";

/** What an Aleo wallet needs its keys for. It runs in a worker, which is started by the first call. */
export interface AleoSigner {
  /** The account of a 32-byte seed. Overwrites `seed` with zeros. */
  account(seed: Uint8Array): Promise<AleoAccount>;
  /** The records' plaintexts, with null for those of someone else. */
  decrypt(viewKey: string, records: readonly string[]): Promise<ReadonlyArray<string | null>>;
  /** Adds programs whose hashes the caller has checked. Imports come first. */
  load(programs: readonly AleoProgram[]): Promise<void>;
  /** Signs a call without proving it. Returns an authorization as JSON. */
  authorize(call: AleoCall): Promise<string>;
  /** The proof that an address is not on USDCx's freeze list, or null if it is. */
  freezeListProof(address: string, tree: readonly string[], root: string): Promise<string | null>;
  seal(publicKey: Uint8Array, message: Uint8Array): Promise<Uint8Array>;
  sealViewKey(publicKey: Uint8Array, viewKey: string, start: number): Promise<Uint8Array>;
  /** Ends the worker, and with it everything it holds. Calls that still run fail. The next one starts another. */
  close(): void;
}

/** The signer failed as a whole: it could not start, crashed or was closed. Nothing was signed or sealed. */
export class AleoSignerStopped extends Error {
  override readonly name = "AleoSignerStopped";
}

export interface AleoSignerOptions {
  /** Where the output of `scripts/build-aleo-signer.mjs` is served. It has to be the page's own origin. */
  assetsUrl: string;
  /** Replaces the worker in tests. */
  createWorker?: () => Worker;
  /** How long a call may take, in milliseconds. */
  timeoutMs?: number;
}

interface Waiting {
  resolve(value: never): void;
  reject(error: Error): void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createAleoSigner(options: AleoSignerOptions): AleoSigner {
  const createWorker =
    options.createWorker ??
    (() => new Worker(new URL("./signer.worker.ts", import.meta.url), { type: "module", name: "aleo-signer" }));
  const timeoutMs = options.timeoutMs ?? 60_000;
  let current: { readonly worker: Worker; readonly waiting: Map<number, Waiting> } | null = null;
  let nextId = 0;
  /** What a worker that takes over has to know. */
  let programs: AleoProgram[] = [];

  const end = (session: NonNullable<typeof current>, reason: string) => {
    if (current === session) current = null;
    session.worker.terminate();
    for (const { reject, timer } of session.waiting.values()) {
      clearTimeout(timer);
      reject(new AleoSignerStopped(reason));
    }
    session.waiting.clear();
  };

  const post = <C extends SignerCall>(to: NonNullable<typeof current>, message: C): Promise<SignerResults[C["call"]]> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => end(to, "The signer stopped responding"), timeoutMs);
      to.waiting.set(id, { resolve, reject, timer });
      to.worker.postMessage({ id, ...message });
    });

  const open = () => {
    if (current) return current;
    const session = { worker: createWorker(), waiting: new Map<number, Waiting>() };
    session.worker.onmessage = ({ data }: MessageEvent<SignerMessage>) => {
      const waiting = session.waiting.get(data.id);
      if (!waiting) return;
      // A module that trapped may hold anything in its memory.
      if ("error" in data && data.fatal) return end(session, data.error);
      session.waiting.delete(data.id);
      clearTimeout(waiting.timer);
      if ("error" in data) waiting.reject(new Error(data.error));
      else waiting.resolve(data.result as never);
    };
    session.worker.onerror = (event) => {
      event.preventDefault();
      end(session, event.message || "The signer's worker failed");
    };
    current = session;
    // Failures end the session, which fails the call that wanted it.
    post(session, { call: "start", assetsUrl: options.assetsUrl }).catch(() => undefined);
    if (programs.length > 0) post(session, { call: "load", programs }).catch(() => undefined);
    return session;
  };
  const send = async <C extends SignerCall>(message: C) => post(open(), message);

  return {
    async account(seed) {
      const copy = seed.slice();
      seed.fill(0);
      return send({ call: "account", seed: copy });
    },
    decrypt: (viewKey, records) => send({ call: "decrypt", viewKey, records }),
    async load(added) {
      const fresh = added.filter((program) => !programs.some((known) => known.source === program.source));
      if (fresh.length === 0) return;
      await send({ call: "load", programs: fresh });
      programs = [...programs, ...fresh];
    },
    authorize: (request) => send({ call: "authorize", request }),
    freezeListProof: (address, tree, root) => send({ call: "freezeListProof", address, tree, root }),
    seal: (publicKey, message) => send({ call: "seal", publicKey, message }),
    sealViewKey: (publicKey, viewKey, start) => send({ call: "sealViewKey", publicKey, viewKey, start }),
    close() {
      if (current) end(current, "The signer was closed");
    },
  };
}
