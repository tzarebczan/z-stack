import assert from "node:assert/strict";
import { test } from "node:test";

import { AleoServiceError, AleoSignerStopped, createAleoProver, createAleoScanner, createAleoSigner, NOT_FORWARDED, transitionIds } from "./index.ts";
import type { SignerCall } from "./protocol.ts";

const KEY = { key_id: "k", public_key: Buffer.alloc(32, 7).toString("base64") };
const ID = `au1${"q".repeat(58)}`;
const TX = `at1${"q".repeat(58)}`;
const SIGNED = JSON.stringify({ requests: [], transitions: [{ id: ID }] });
const signer = {
  seal: async (_key: Uint8Array, message: Uint8Array) => message,
  sealViewKey: async (_key: Uint8Array, _viewKey: string, _start: number) => new Uint8Array([1, 2, 3]),
};

/** Answers in turn, and keeps what was asked. */
function service(...answers: Array<Response | Error | (() => Response)>) {
  const asked: Array<{ path: string; body: unknown }> = [];
  const send = (async (input: string, init?: RequestInit) => {
    asked.push({ path: new URL(input).pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const answer = answers.shift();
    if (!answer) throw new Error("not expected");
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer() : answer;
  }) as typeof fetch;
  return { asked, send };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });
const proven = (over: object = {}) => ({ transaction: { id: TX, execution: { transitions: [{ id: ID }] } }, broadcast_result: { status: "Accepted" }, ...over });

const submit = async (...answers: Parameters<typeof service>) => {
  const { asked, send } = service(json(KEY), ...answers);
  const prover = createAleoProver({ url: "https://relay.example/prove/mainnet/", signer, fetch: send });
  return { result: await prover.submit(SIGNED), asked };
};

test("submits a signed call once, sealed", async () => {
  const { result, asked } = await submit(json(proven()));
  assert.deepEqual(result, { kind: "submitted", transactionId: TX });
  assert.deepEqual(asked.map(({ path }) => path), ["/prove/mainnet/pubkey", "/prove/mainnet/prove"]);
  const { key_id, ciphertext } = asked[1]!.body as { key_id: string; ciphertext: string };
  assert.equal(key_id, "k");
  assert.deepEqual(JSON.parse(Buffer.from(ciphertext, "base64").toString()), {
    broadcast: true,
    payload: { type: "authorization", authorization: JSON.parse(SIGNED) },
  });
});

test("says that nothing was broadcast only if that is certain", async () => {
  const refused = async (answer: Response) => (await submit(answer)).result;
  assert.deepEqual(await refused(json({}, 429, { [NOT_FORWARDED]: "1" })), { kind: "refused", reason: "not-sent", status: 429 });
  assert.deepEqual(await refused(json({}, 503, { [NOT_FORWARDED]: "1" })), { kind: "refused", reason: "not-sent", status: 503 });
  assert.deepEqual(await refused(json({}, 429)), { kind: "refused", reason: "busy", status: 429 });
  assert.deepEqual(await refused(json({}, 400)), { kind: "refused", reason: "rejected", status: 400 });
  const unknown = [
    new Error("reset"),
    json({}, 500),
    json({}, 502),
    json({}, 503),
    json({}, 504),
    json({}, 408),
    new Response("cut off", { status: 200 }),
    json({}),
    json(proven({ transaction: { id: TX, execution: { transitions: [{ id: `au1${"p".repeat(58)}` }] } } })),
  ];
  for (const answer of unknown) assert.deepEqual((await submit(answer)).result, { kind: "unknown", transactionId: null });
  // The transaction exists, whatever a node said of it.
  for (const status of ["Rejected", "Failed", "Skipped"]) {
    const { result, asked } = await submit(json(proven({ broadcast_result: { status } })));
    assert.deepEqual(result, { kind: "unknown", transactionId: TX });
    assert.equal(asked.length, 2);
  }
});

test("sends nothing if the call cannot be saved, was cancelled or gets no key", async () => {
  const attempt = async (options: Parameters<ReturnType<typeof createAleoProver>["submit"]>[1], ...answers: Parameters<typeof service>) => {
    const { asked, send } = service(...answers);
    await assert.rejects(createAleoProver({ url: "https://relay.example/p", signer, fetch: send }).submit(SIGNED, options));
    assert.ok(asked.every(({ path }) => path === "/p/pubkey"));
    return asked.length;
  };
  assert.equal(await attempt({ beforeSend: () => Promise.reject(new Error("disk full")) }, json(KEY)), 1);
  const stop = new AbortController();
  assert.equal(await attempt({ signal: stop.signal, beforeSend: () => stop.abort() }, json(KEY)), 1);
  assert.equal(await attempt({ signal: stop.signal }), 0);
  assert.equal(await attempt({}, json({}, 503)), 1);
  assert.equal(await attempt({}, json({ key_id: "k", public_key: "AAAA" })), 1);
  assert.throws(() => transitionIds("{}"));
});

const scanner = (...answers: Parameters<typeof service>) => {
  const { asked, send } = service(...answers);
  return { asked, client: createAleoScanner({ url: "https://relay.example/s", signer, fetch: send, wait: async () => undefined }) };
};
const row = (over: object = {}) => ({ record_ciphertext: "record1a", commitment: "1field", program_name: "p.aleo", record_name: "Token", spent: false, ...over });

test("registers a view key without putting it into the request", async () => {
  const { asked, client } = scanner(json(KEY), json({ uuid: "7field", status: "accepted" }));
  assert.equal(await client.register("AViewKey1test", 5), "7field");
  assert.deepEqual(asked[1], { path: "/s/register/encrypted", body: { key_id: "k", ciphertext: "AQID" } });
  assert.ok(!JSON.stringify(asked).includes("AViewKey1"));
  await assert.rejects(scanner(json(KEY), json({}, 422)).client.register("AViewKey1test", 5), AleoServiceError);
});

test("asks a busy scanner again, and tells an unknown registration from a failure", async () => {
  const { asked, client } = scanner(json({}, 503), new Error("reset"), json({ synced: false, percentage: 40 }));
  assert.deepEqual(await client.status("7field"), { synced: false, percentage: 40 });
  assert.equal(asked.length, 3);
  assert.equal(await scanner(json({}, 422)).client.status("7field"), null);
  assert.equal(await scanner(json({}, 422)).client.unspent("7field", "p.aleo", "Token"), null);
  await scanner(json({}, 422)).client.revoke("7field");
  await assert.rejects(scanner(json({}, 500)).client.status("7field"), { status: 500 });
  await assert.rejects(scanner(json({}, 429), json({}, 429), json({}, 429)).client.status("7field"), { status: 429 });
  await assert.rejects(scanner(json({})).client.status("7field"), AleoServiceError);
});

test("lists every page of unspent records, and never part of them", async () => {
  const full = Array.from({ length: 1000 }, (_, index) => row({ commitment: `${index}field` }));
  const last = [row({ commitment: "999field" }), row({ commitment: "1000field", block_height: 9, transaction_id: TX }), row({ commitment: "2000field", spent: true }), row({ commitment: "2001field", record_name: "Other" })];
  const { asked, client } = scanner(json(full), json(last));
  const records = await client.unspent("7field", "p.aleo", "Token");
  assert.equal(records!.length, 1001);
  assert.deepEqual(records!.at(-1), { ciphertext: "record1a", commitment: "1000field", transactionId: TX, blockHeight: 9 });
  assert.deepEqual(asked.map(({ body }) => (body as { filter: { page: number } }).filter.page), [0, 1]);
  await assert.rejects(scanner(json(full), json({}, 500)).client.unspent("7field", "p.aleo", "Token"));
  await assert.rejects(scanner(json([{ commitment: "1field" }])).client.unspent("7field", "p.aleo", "Token"), AleoServiceError);
});

/** A worker that does what `answer` says. */
class FakeWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly seen: SignerCall["call"][] = [];
  ended = false;
  constructor(private readonly answer: (message: SignerCall) => object | null) {}
  postMessage(message: { id: number } & SignerCall) {
    this.seen.push(message.call);
    const answer = this.answer(message);
    if (answer) queueMicrotask(() => this.onmessage?.({ data: { id: message.id, ...answer } }));
  }
  terminate() {
    this.ended = true;
  }
}

test("replaces a signer that crashed, which knows the same programs", async () => {
  const workers: FakeWorker[] = [];
  let crash = true;
  const client = createAleoSigner({
    assetsUrl: "/signer",
    createWorker: () => {
      const worker = new FakeWorker(({ call }) =>
        call !== "authorize" ? { result: undefined } : crash ? { error: "unreachable", fatal: true } : { result: "signed" });
      workers.push(worker);
      return worker as never;
    },
  });
  await client.load([{ source: "program a.aleo;", edition: 0 }]);
  const request = { privateKey: "k", program: "a.aleo", function: "f", inputs: [] };
  await assert.rejects(client.authorize(request), AleoSignerStopped);
  assert.ok(workers[0]!.ended);
  crash = false;
  assert.equal(await client.authorize(request), "signed");
  assert.deepEqual(workers[1]!.seen, ["start", "load", "authorize"]);
  client.close();
  assert.ok(workers[1]!.ended);
});

test("a refusal leaves the signer running, and silence ends it", async () => {
  const worker = new FakeWorker(({ call }) => (call === "start" ? { result: undefined } : call === "decrypt" ? { error: "malformed", fatal: false } : null));
  const client = createAleoSigner({ assetsUrl: "/signer", createWorker: () => worker as never, timeoutMs: 20 });
  await assert.rejects(client.decrypt("v", ["r"]), { message: "malformed" });
  assert.ok(!worker.ended);
  const seed = new Uint8Array(32).fill(1);
  await assert.rejects(client.account(seed), AleoSignerStopped);
  assert.ok(worker.ended);
  assert.deepEqual(seed, new Uint8Array(32));
});
