import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AleoError,
  AleoRpcClient,
  aleoLocalProvingObstacle,
  aleoProvingThreads,
  createAleoLocalProver,
  executeUsdcxTransfer,
  joinUsdcxRecords,
  type AleoFeePayer,
  type AleoLocalProver,
  type AleoProofRequest,
  type AleoUsdcxTokenRecord,
  type ProvableSdkModule,
  type UsdcxSubmission,
} from "../src/index";

const SENDER = "aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px";
const RECIPIENT = "aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc";
const TRANSACTION = `at1${"q".repeat(58)}`;
const DEPLOYMENT = `at1${"p".repeat(58)}`;
const STATE_ROOT = `sr1${"z".repeat(58)}`;
const account = { privateKey: "APrivateKey1secret", viewKey: "AViewKey1secret", address: SENDER } as never;
const PROGRAMS: Record<string, string> = {
  "usdcx_stablecoin.aleo":
    "import usdcx_freezelist.aleo;\nimport merkle_tree.aleo;\nimport credits.aleo;\nprogram usdcx_stablecoin.aleo;\n",
  "usdcx_freezelist.aleo": "import merkle_tree.aleo;\nprogram usdcx_freezelist.aleo;\n",
  "merkle_tree.aleo": "program merkle_tree.aleo;\n",
};

/** A call that itself makes one in another program. */
const transitionsOf = (name: string) => [
  { id: "au1", program: "merkle_tree.aleo", function: "check" },
  { id: "au2", program: "usdcx_stablecoin.aleo", function: name },
];

type Answer = Response | Error;

/** A network whose answers a test can replace by path, and a log of the requests it got. */
function network(answers: Record<string, () => Answer> = {}) {
  const requests: Array<{ path: string; method: string; body?: string }> = [];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const path = String(input).split("/api/v2/mainnet")[1]!;
    requests.push({ path, method: init?.method ?? "GET", body: init?.body as string | undefined });
    const answer = Object.entries(answers).find(([prefix]) => path.startsWith(prefix))?.[1]();
    if (answer instanceof Error) throw answer;
    if (answer) return answer;
    const program = /^\/program\/([a-z_]+\.aleo)(\/latest_edition)?$/.exec(path);
    if (program) return json(program[2] ? 1 : PROGRAMS[program[1]!]);
    if (path.includes("/mapping/balances/")) return json("10000000u128");
    if (path.includes("/mapping/account/")) return json("5000u64");
    if (path.startsWith("/find/transactionID/deployment/")) return json(DEPLOYMENT);
    if (path === `/transaction/${DEPLOYMENT}`) {
      const keys = [
        ["join", ["verifier1join", "certificate1"]],
        ["transfer_public", ["verifier1public", "certificate1"]],
        ["check", ["verifier1check", "certificate1"]],
      ];
      return json({ type: "deploy", deployment: { verifying_keys: keys } });
    }
    if (path === "/block/height/latest") return json(22_500_000);
    if (path === "/stateRoot/latest") return json(STATE_ROOT);
    if (path.startsWith("/statePaths?")) return json(["path1a", "path1b"]);
    if (path === "/transaction/broadcast") return json(TRANSACTION);
    return json(null, 404);
  };
  return { requests, rpc: new AleoRpcClient({ fetch: fetch as typeof globalThis.fetch }) };
}

function sdk() {
  const authorizations: Array<Record<string, unknown>> = [];
  const fees: Array<{ deploymentOrExecutionId: string; baseFeeCredits: number }> = [];
  const module = {
    Account: class {
      free() {}
    },
    ProgramManager: class {
      setAccount() {}
      async provingRequest(): Promise<never> {
        throw new Error("The delegated prover was used");
      }
      async buildAuthorization(options: Record<string, unknown>) {
        authorizations.push(options);
        const transitions = transitionsOf(String(options.functionName));
        return JSON.stringify({ requests: [{ signer: SENDER, tvk: "secret" }], transitions });
      }
      async buildFeeAuthorization(options: (typeof fees)[number]) {
        fees.push(options);
        return "own fee";
      }
    },
  } as unknown as ProvableSdkModule;
  return { module, authorizations, fees };
}

function prover(commitments: string[] = []) {
  const proofs: AleoProofRequest[] = [];
  const loaded: Array<{ sources: string[]; keys: readonly string[] }> = [];
  const instance: AleoLocalProver = {
    async warmUp(onProgress) {
      onProgress?.({ stage: "downloading", loadedBytes: 1, totalBytes: 2 });
    },
    async load(programs, keys = []) {
      loaded.push({ sources: programs.map((program) => program.source), keys });
    },
    async quote() {
      return { executionId: "7field", microcredits: 4199n, commitments };
    },
    async prove(request) {
      proofs.push(request);
      return JSON.stringify({ type: "execute", id: TRANSACTION });
    },
    async verifyingKey() {
      return "verifier1computed";
    },
    dispose() {},
  };
  return { instance, proofs, loaded };
}

const send = (
  options: Partial<Parameters<typeof executeUsdcxTransfer>[0]> &
    Pick<Parameters<typeof executeUsdcxTransfer>[0], "sdk" | "rpc" | "local">,
) => executeUsdcxTransfer({ account, mode: "public", recipient: RECIPIENT, amount: 1_000_000n, ...options });

const failsWith = (code: string, transactionId?: string) => (error: unknown) => {
  assert.ok(error instanceof AleoError);
  assert.equal(error.code, code);
  assert.equal(error.transactionId, transactionId);
  return true;
};

describe("proving USDCx transfers on this device", () => {
  it("lets a sponsor pay without showing it anything private", async () => {
    const { requests, rpc } = network();
    const { module, authorizations } = sdk();
    const { instance, proofs, loaded } = prover();
    const asked: unknown[] = [];
    const feePayer: AleoFeePayer = {
      kind: "sponsor",
      async authorizeFee({ signal: _, ...request }) {
        asked.push(request);
        return "sponsored fee";
      },
    };
    const submissions: UsdcxSubmission[] = [];
    const stages: string[] = [];
    const result = await send({
      sdk: module,
      rpc,
      local: { prover: instance, feePayer },
      beforeSubmit: (submission) => {
        assert.ok(!requests.some(({ method }) => method === "POST"));
        submissions.push(submission);
      },
      onProgress: ({ stage }) => stages.push(stage),
    });

    assert.equal(result.transactionId, TRANSACTION);
    assert.deepEqual(submissions, [{ transactionId: TRANSACTION }]);
    const transitions = JSON.stringify(transitionsOf("transfer_public"));
    assert.deepEqual(asked, [{ executionId: "7field", microcredits: 4199n, transitions }]);
    assert.equal(proofs[0]!.fee, "sponsored fee");
    assert.equal(proofs[0]!.stateRoot, STATE_ROOT);
    assert.equal(proofs[0]!.height, 22_500_000);
    // Imports come first, and the program built into the prover not at all.
    const order = ["merkle_tree.aleo", "usdcx_freezelist.aleo", "usdcx_stablecoin.aleo"];
    const verifyingKeys = ["verifier1check", "verifier1public"];
    assert.deepEqual(loaded[0], { sources: order.map((id) => PROGRAMS[id]), keys: verifyingKeys });
    assert.equal(authorizations[0]!.functionName, "transfer_public");
    assert.deepEqual(Object.keys(authorizations[0]!.programImports as object), order.slice(0, 2));
    assert.equal(stages[0], "building_proof");
    assert.deepEqual(stages.slice(-3), ["proving", "broadcasting", "submitted"]);
    assert.ok(stages.includes("downloading"));
    const broadcast = requests.filter(({ method }) => method === "POST");
    assert.deepEqual(broadcast.map(({ path }) => path), ["/transaction/broadcast"]);
    // No request reveals a key.
    assert.ok(!JSON.stringify(requests).includes("secret"));
  });

  it("pays from the sender's public ALEO, and says so when there is not enough", async () => {
    const { module, fees } = sdk();
    const { instance, proofs } = prover();
    const local = { prover: instance, feePayer: { kind: "self" } } as const;
    await send({ sdk: module, rpc: network().rpc, local });
    assert.equal(fees[0]!.deploymentOrExecutionId, "7field");
    assert.equal(Math.floor(fees[0]!.baseFeeCredits * 1_000_000), 4199);
    assert.equal(proofs[0]!.fee, "own fee");

    const poor = network({ "/program/credits.aleo/mapping/account/": () => new Response('"4198u64"') });
    await assert.rejects(send({ sdk: module, rpc: poor.rpc, local }), failsWith("insufficient_fee_balance"));
    assert.equal(proofs.length, 1);
  });

  it("proves that spent records exist, and remembers verifying keys", async () => {
    const { requests, rpc } = network();
    const { instance, proofs, loaded } = prover(["11field", "12field"]);
    const store = new Map<string, string>();
    const keys = {
      get: async (id: string) => store.get(id),
      set: async (id: string, key: string) => void store.set(id, key),
    };
    const record = { amount: 1n, recordPlaintext: "{ secret }" } as unknown as AleoUsdcxTokenRecord;
    const join = () =>
      joinUsdcxRecords({
        sdk: sdk().module,
        rpc,
        account,
        firstRecord: record,
        secondRecord: record,
        local: { prover: instance, feePayer: { kind: "self" }, keys },
      });
    await join();
    assert.ok(requests.some(({ path }) => path === "/statePaths?commitments=11field,12field"));
    assert.deepEqual(proofs[0]!.statePaths, ["path1a", "path1b"]);
    assert.equal(proofs[0]!.stateRoot, undefined);
    assert.deepEqual([...store], [
      ["mainnet/merkle_tree.aleo/1/check", "verifier1computed"],
      ["mainnet/usdcx_stablecoin.aleo/1/join", "verifier1computed"],
    ]);

    requests.length = 0;
    await join();
    assert.deepEqual(loaded.at(-1)!.keys, ["verifier1computed", "verifier1computed"]);
    assert.ok(!requests.some(({ path }) => path.startsWith("/find/")));
  });

  it("sends nothing when a sponsor refuses, a proof fails or the caller objects", async () => {
    const { requests, rpc } = network();
    const { module } = sdk();
    const { instance } = prover();
    const refusing: AleoFeePayer = {
      kind: "sponsor",
      authorizeFee: async () => {
        throw new Error("over budget");
      },
    };
    const self: AleoFeePayer = { kind: "self" };
    const failing: AleoLocalProver = {
      ...instance,
      prove: async () => {
        throw new AleoError("local_proving_failed");
      },
    };
    const attempt = (prover: AleoLocalProver, feePayer: AleoFeePayer, beforeSubmit?: () => void) =>
      send({ sdk: module, rpc, local: { prover, feePayer }, beforeSubmit });
    await assert.rejects(attempt(instance, refusing), failsWith("fee_sponsor_unavailable"));
    await assert.rejects(attempt(failing, self), failsWith("local_proving_failed"));
    await assert.rejects(
      attempt(instance, self, () => {
        throw new AleoError("cancelled");
      }),
      failsWith("cancelled"),
    );
    assert.ok(!requests.some(({ method }) => method === "POST"));
  });

  it("rebroadcasts the same transaction, and never calls a possible success a failure", async () => {
    const { module } = sdk();
    const { instance, proofs } = prover();
    const local = { prover: instance, feePayer: { kind: "self" } } as const;
    const broadcasting = (...answers: Answer[]) => {
      const { requests, rpc } = network({ "/transaction/broadcast": () => answers.shift()! });
      return { sent: () => requests.filter(({ method }) => method === "POST"), result: send({ sdk: module, rpc, local }) };
    };

    const retried = broadcasting(new Error("reset"), new Response(`"${TRANSACTION}"`));
    assert.equal((await retried.result).transactionId, TRANSACTION);
    assert.equal(new Set(retried.sent().map(({ body }) => body)).size, 1);
    assert.equal(proofs.length, 1);

    const refused = broadcasting(new Response("invalid", { status: 422 }));
    await assert.rejects(refused.result, failsWith("broadcast_failed", TRANSACTION));
    assert.equal(refused.sent().length, 1);

    // The lost first attempt may be why the second is refused.
    const uncertain = broadcasting(new Error("reset"), new Response("duplicate", { status: 422 }));
    await assert.rejects(uncertain.result, failsWith("submission_unknown", TRANSACTION));
  });
});

describe("the prover's worker", () => {
  class FakeWorker {
    static all: FakeWorker[] = [];
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: { message: string }) => void) | null = null;
    calls: Array<{ id: number; call: string }> = [];
    terminated = false;
    constructor(private readonly answer: (call: { id: number; call: string }) => object | undefined) {
      FakeWorker.all.push(this);
    }
    postMessage(message: { id: number; call: string }) {
      this.calls.push(message);
      const answer = this.answer(message);
      if (answer) queueMicrotask(() => this.onmessage?.({ data: { id: message.id, ...answer } }));
    }
    terminate() {
      this.terminated = true;
    }
  }
  const create = (answer: (call: { id: number; call: string }) => object | undefined, idleMs?: number) => {
    FakeWorker.all = [];
    return createAleoLocalProver({
      assetsUrl: "/aleo-prover",
      setupUrl: "/setup",
      threads: 2,
      idleMs,
      createWorker: () => new FakeWorker(answer) as unknown as Worker,
    });
  };

  it("starts once, loads each program once and frees its memory when idle", async () => {
    const local = create(() => ({ result: "done" }), 5);
    const program = { source: "program a.aleo;", edition: 0 };
    await Promise.all([local.warmUp(), local.warmUp()]);
    await local.load([program], ["verifier1a"]);
    await local.load([program], ["verifier1a"]);
    assert.deepEqual(FakeWorker.all[0]!.calls.map(({ call }) => call), ["start", "load"]);
    await local.load([program], ["verifier1b"]);
    const added = FakeWorker.all[0]!.calls[2] as unknown as { programs: unknown[]; verifyingKeys: string[] };
    assert.deepEqual([added.programs, added.verifyingKeys], [[], ["verifier1b"]]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(FakeWorker.all[0]!.terminated);

    await local.load([program]);
    assert.deepEqual(FakeWorker.all[1]!.calls.map(({ call }) => call), ["start", "load"]);
    local.dispose();
  });

  it("ends a proof that is cancelled, and starts over after a crash or a failed start", async () => {
    const request = { authorization: "", fee: "", height: 1, statePaths: [] };
    const local = create(({ call }) => (call === "prove" ? undefined : { result: null }));
    const cancel = new AbortController();
    const proof = local.prove(request, { signal: cancel.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    cancel.abort();
    await assert.rejects(proof, failsWith("cancelled"));
    assert.ok(FakeWorker.all[0]!.terminated);

    const crashed = local.prove(request);
    await new Promise((resolve) => setTimeout(resolve, 5));
    FakeWorker.all[1]!.onerror!({ message: "out of memory" });
    await assert.rejects(crashed, failsWith("local_proving_failed"));
    assert.equal(FakeWorker.all.length, 2);
    local.dispose();

    const failing = create(() => ({ error: "HTTP 503" }));
    await assert.rejects(failing.warmUp(), failsWith("local_proving_unavailable"));
    await assert.rejects(failing.warmUp(), failsWith("local_proving_unavailable"));
    assert.equal(FakeWorker.all.length, 2);
  });

  it("says why a browser cannot prove", () => {
    globalThis.Worker ??= class {} as never;
    assert.equal(aleoLocalProvingObstacle({}), null);
    assert.equal(aleoLocalProvingObstacle({ navigator: { deviceMemory: 8 } }), null);
    assert.equal(aleoLocalProvingObstacle({ navigator: { deviceMemory: 2 } }), "low_memory");

    const isolated = { crossOriginIsolated: true, SharedArrayBuffer, navigator: { hardwareConcurrency: 8 } };
    assert.equal(aleoProvingThreads(isolated), 8);
    assert.equal(aleoProvingThreads({ ...isolated, navigator: { hardwareConcurrency: 64 } }), 16);
    // Without isolation there are no threads.
    assert.equal(aleoProvingThreads({ ...isolated, crossOriginIsolated: false }), 1);
    assert.equal(aleoProvingThreads({ ...isolated, SharedArrayBuffer: undefined }), 1);
  });
});
