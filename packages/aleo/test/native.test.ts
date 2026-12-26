import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AleoError,
  createAleoNativeProver,
  findAleoNativeApp,
  type AleoLocalProver,
  type AleoNativePort,
  type AleoNativeRequest,
} from "../src/index";

type Call = AleoNativeRequest & { id?: number };

/** An app that answers what `answer` returns, a moment later. */
class FakeApp implements AleoNativePort {
  onmessage: AleoNativePort["onmessage"] = null;
  readonly calls: Call[] = [];
  constructor(private readonly answer: (call: Call) => object | undefined) {}
  postMessage(message: string) {
    const call = JSON.parse(message) as Call;
    this.calls.push(call);
    const answer = this.answer(call);
    if (answer) queueMicrotask(() => this.say({ session: call.session, id: call.id, ...answer }));
  }
  say(answer: object) {
    this.onmessage!({ data: JSON.stringify(answer) });
  }
  get names() {
    return this.calls.map(({ call }) => call);
  }
}

const setup = { threads: 8, gpu: false };

describe("a prover in a native app", () => {
  it("is found only in an app that speaks its language", () => {
    const aleoNativeProver = new FakeApp(() => undefined);
    const aleoNativeProverInfo = { protocol: 1, threads: 6, lowMemory: false };
    assert.equal(findAleoNativeApp({}), null);
    assert.equal(findAleoNativeApp({ aleoNativeProver }), null);
    const app = findAleoNativeApp({ aleoNativeProver, aleoNativeProverInfo });
    assert.deepEqual(app, { port: aleoNativeProver, threads: 6, obstacle: null });
    const small = findAleoNativeApp({ aleoNativeProver, aleoNativeProverInfo: { ...aleoNativeProverInfo, lowMemory: true } });
    assert.equal(small!.obstacle, "low_memory");
    const newer = { ...aleoNativeProverInfo, protocol: 2 };
    assert.equal(findAleoNativeApp({ aleoNativeProver, aleoNativeProverInfo: newer }), null);
  });

  it("passes calls to the app and its answers back", async () => {
    const quote = { executionId: "au1", microcredits: 4021, commitments: ["1field"] };
    const app = new FakeApp(({ call }) => ({
      result: call === "start" ? setup : call === "quote" ? quote : call === "prove" ? "{}" : null,
    }));
    const prover = createAleoNativeProver({ port: app, threads: 8 });
    assert.equal(prover.native, true);
    // It cannot sign, and would be sent the private key if it seemed to.
    assert.equal(prover.authorize, undefined);
    assert.deepEqual(await prover.warmUp({ setupExponent: 16 }), setup);
    assert.deepEqual(await prover.quote("{}", 1), { ...quote, microcredits: 4021n });
    assert.equal(await prover.prove({ authorization: "{}", fee: "{}", height: 1, statePaths: [] }), "{}");
    const [start] = app.calls as unknown as Array<{ options: { setupExponent: number; threads: number } }>;
    assert.deepEqual([start!.options.setupExponent, start!.options.threads], [16, 8]);
    prover.dispose();
    assert.deepEqual(app.names, ["start", "quote", "prove", "close"]);
    assert.equal(new Set(app.calls.map(({ session }) => session)).size, 1);
  });

  it("reports progress, and errors with what the app says", async () => {
    const app = new FakeApp(({ call }) => (call === "prepare" ? { error: "no memory", fatal: true } : undefined));
    const prover = createAleoNativeProver({ port: app, threads: 2 });
    const seen: unknown[] = [];
    const warm = prover.warmUp({ onProgress: (progress) => seen.push(progress) });
    const { session } = app.calls[0]!;
    const progress = { stage: "downloading", loadedBytes: 1, totalBytes: 2 };
    app.say({ session, id: 0, progress });
    app.say({ session: "another page's", id: 0, result: "wrong" });
    app.say({ session, id: 0, result: setup });
    assert.deepEqual(await warm, setup);
    assert.deepEqual(seen, [progress]);
    await assert.rejects(
      prover.prepare("inclusion"),
      (error) => error instanceof AleoError && error.code === "local_proving_failed" && error.detail === "no memory",
    );
    assert.deepEqual(app.names, ["start", "prepare", "close"]);
  });

  it("closes a session to cancel its proof, and goes on in a new one", async () => {
    const app = new FakeApp(({ call }) => (call === "prove" ? undefined : { result: null }));
    const prover = createAleoNativeProver({ port: app, threads: 2 });
    await prover.warmUp();
    const cancel = new AbortController();
    const proof = prover.prove(
      { authorization: "{}", fee: "{}", height: 1, statePaths: [] },
      { signal: cancel.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    cancel.abort();
    await assert.rejects(proof, (error) => error instanceof AleoError && error.code === "cancelled");
    const [first] = app.calls;
    // Too late to matter.
    app.say({ session: first!.session, id: 1, result: "{}" });
    await prover.prepare("inclusion");
    assert.deepEqual(app.names, ["start", "prove", "close", "start", "prepare"]);
    assert.notEqual(app.calls[4]!.session, first!.session);
    prover.dispose();
  });

  it("fails the calls of a prover that another one displaces", async () => {
    const app = new FakeApp(({ call }) => (call === "prove" ? undefined : { result: null }));
    const [first, second] = [1, 2].map(() => createAleoNativeProver({ port: app, threads: 2 })) as [AleoLocalProver, AleoLocalProver];
    await first.warmUp();
    const proof = first.prove({ authorization: "{}", fee: "{}", height: 1, statePaths: [] });
    const failed = assert.rejects(proof, (error) => error instanceof AleoError && error.code === "local_proving_failed");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await second.warmUp();
    await failed;
    first.dispose();
    await second.prepare("inclusion");
    second.dispose();
    assert.deepEqual(app.names, ["start", "prove", "start", "prepare", "close"]);
  });

  it("ends its calls even if the app is gone", async () => {
    const app = new FakeApp(({ call }) => (call === "prove" ? undefined : { result: null }));
    const prover = createAleoNativeProver({ port: app, threads: 2 });
    await prover.warmUp();
    const proof = prover.prove({ authorization: "{}", fee: "{}", height: 1, statePaths: [] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    app.postMessage = () => {
      throw new Error("detached");
    };
    const cancelled = assert.rejects(proof, (error) => error instanceof AleoError && error.code === "cancelled");
    prover.dispose();
    await cancelled;
  });
});
