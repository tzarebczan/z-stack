/** Runs the signer's WebAssembly, which is loaded by URL and only when it is needed. */
import type { SignerCall, SignerMessage } from "./protocol.ts";

interface WasmSigner {
  addProgram(source: string, edition: number): void;
  authorize(privateKey: string, program: string, functionName: string, inputs: string[]): string;
}

interface WasmModule {
  default(options: { module_or_path: Promise<Response> }): Promise<unknown>;
  account(seed: Uint8Array): string;
  decryptRecord(record: string, viewKey: string): string | undefined;
  freezeListProof(address: string, tree: string[], root: string): string | undefined;
  seal(publicKey: Uint8Array, message: Uint8Array): Uint8Array;
  sealViewKey(publicKey: Uint8Array, viewKey: string, start: number): Uint8Array;
  AleoSigner: new () => WasmSigner;
}

const scope = globalThis as unknown as {
  postMessage(message: SignerMessage): void;
  onmessage: ((event: MessageEvent<{ id: number } & SignerCall>) => void) | null;
};

let wasm: WasmModule | undefined;
/** Made for the first signature: reading balances does not need it. */
let signer: WasmSigner | undefined;

async function start(assetsUrl: string): Promise<void> {
  // This code gets private keys. The page's CSP keeps the module's import from being redirected elsewhere.
  const assets = new URL(assetsUrl, self.location.href);
  if (!/^https?:$/.test(assets.protocol) || assets.origin !== self.origin) {
    throw new Error("The signer's files have to come from the page's own origin");
  }
  const directory = assets.href.replace(/\/$/, "");
  const loaded = (await import(/* @vite-ignore */ /* webpackIgnore: true */ `${directory}/aleo_signer.js`)) as WasmModule;
  await loaded.default({ module_or_path: fetch(`${directory}/aleo_signer_bg.wasm`, { redirect: "error" }) });
  wasm = loaded;
}

async function run(message: SignerCall): Promise<unknown> {
  if (message.call === "start") return start(message.assetsUrl);
  if (!wasm) throw new Error("The signer has not started");
  const { decryptRecord } = wasm;
  switch (message.call) {
    case "account":
      try {
        return JSON.parse(wasm.account(message.seed));
      } finally {
        message.seed.fill(0);
      }
    case "decrypt":
      return message.records.map((record) => decryptRecord(record, message.viewKey) ?? null);
    case "load":
      signer ??= new wasm.AleoSigner();
      for (const { source, edition } of message.programs) signer.addProgram(source, edition);
      return undefined;
    case "authorize": {
      signer ??= new wasm.AleoSigner();
      const { privateKey, program, function: name, inputs } = message.request;
      return signer.authorize(privateKey, program, name, [...inputs]);
    }
    case "freezeListProof":
      return wasm.freezeListProof(message.address, [...message.tree], message.root) ?? null;
    case "seal":
      return wasm.seal(message.publicKey, message.message);
    case "sealViewKey":
      return wasm.sealViewKey(message.publicKey, message.viewKey, message.start);
  }
}

/** Calls run one after the other. */
let queue: Promise<unknown> = Promise.resolve();

scope.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      scope.postMessage({ id: data.id, result: await run(data) });
    } catch (error) {
      // A call that Rust refuses throws a plain error. A trap, or memory that ran out, does not.
      const fatal = data.call === "start" || error instanceof WebAssembly.RuntimeError || error instanceof RangeError;
      scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error), fatal });
    }
  });
};
