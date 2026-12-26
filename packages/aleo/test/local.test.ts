import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  AleoError,
  AleoRpcClient,
  aleoLocalProvingObstacle,
  aleoProvingThreads,
  aleoSetupCached,
  ALEO_TESTNET,
  DEFAULT_SELF_MAX_FEE_MICROCREDITS,
  createAleoLocalProver,
  executeUsdcxTransfer,
  joinUsdcxRecords,
  prepareUsdcxTransfer,
  USDCX_PROGRAMS,
  type AleoCall,
  type AleoFeePayer,
  type AleoLocalProver,
  type AleoProgramPin,
  type AleoProofRequest,
  type AleoUsdcxTokenRecord,
  type ProvableSdkModule,
  type UsdcxSubmission,
} from "../src/index";

const SENDER = "aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px";
const RECIPIENT = "aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc";
const TRANSACTION = `at1${"q".repeat(58)}`;
const STATE_ROOT = `sr1${"z".repeat(58)}`;
const account = { privateKey: "APrivateKey1secret", viewKey: "AViewKey1secret", address: SENDER } as never;
const PROGRAMS: Record<string, string> = {
  "usdcx_stablecoin.aleo":
    "import usdcx_freezelist.aleo;\nimport merkle_tree.aleo;\nimport credits.aleo;\nprogram usdcx_stablecoin.aleo;\n",
  "usdcx_freezelist.aleo": "import merkle_tree.aleo;\nprogram usdcx_freezelist.aleo;\n",
  "merkle_tree.aleo": "program merkle_tree.aleo;\n",
};

const programs: Record<string, AleoProgramPin> = Object.fromEntries(
  Object.entries(PROGRAMS).map(([id, source]) => {
    const sha256 = createHash("sha256").update(source).digest("hex");
    return [id, { ...USDCX_PROGRAMS[id]!, edition: 1, sha256 }];
  }),
);
const verifyingKeys = Object.values(programs["usdcx_stablecoin.aleo"]!.functions).map((pin) => pin.verifyingKey);

/** A call that itself makes one in another program. */
const transitionsOf = (name: string) => [
  { id: "au1", program: "merkle_tree.aleo", function: "check" },
  { id: "au2", program: "usdcx_stablecoin.aleo", function: name },
];

type Answer = Response | Error;

/** A network whose answers a test can replace by path, and a log of the requests it got. */
function network(answers: Record<string, (init?: RequestInit) => Answer | Promise<Response>> = {}) {
  const requests: Array<{ path: string; method: string; body?: string }> = [];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const path = String(input).split("/api/v2/mainnet")[1]!;
    requests.push({ path, method: init?.method ?? "GET", body: init?.body as string | undefined });
    const answer = Object.entries(answers).find(([prefix]) => path.startsWith(prefix))?.[1](init);
    if (answer instanceof Error) throw answer;
    if (answer) return answer;
    const program = /^\/program\/([a-z_]+\.aleo)(\/latest_edition)?$/.exec(path);
    if (program) return json(program[2] ? 1 : PROGRAMS[program[1]!]);
    if (path.includes("/mapping/balances/")) return json("10000000u128");
    if (path.includes("/mapping/account/")) return json("5000u64");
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
  /** What was prepared, and whether the memory is kept. */
  const prepared: unknown[] = [];
  const exponents: unknown[] = [];
  let keepers = 0;
  const instance: AleoLocalProver = {
    async warmUp({ onProgress, setupExponent } = {}) {
      exponents.push(setupExponent);
      onProgress?.({ stage: "downloading", loadedBytes: 1, totalBytes: 2 });
      return { threads: 2, gpu: false };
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
    async prepare(circuit) {
      prepared.push(circuit);
    },
    keep() {
      keepers++;
      return () => void keepers--;
    },
    dispose() {},
  };
  return { instance, proofs, loaded, prepared, exponents, kept: () => keepers > 0 };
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
    const { instance, proofs, loaded, exponents, kept } = prover();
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
      local: { prover: instance, feePayer, programs },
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
    assert.deepEqual(loaded[0], { sources: order.map((id) => PROGRAMS[id]), keys: verifyingKeys });
    assert.equal(authorizations[0]!.functionName, "transfer_public");
    assert.deepEqual(Object.keys(authorizations[0]!.programImports as object), order.slice(0, 2));
    assert.equal(stages[0], "building_proof");
    assert.deepEqual(stages.slice(-3), ["proving", "broadcasting", "submitted"]);
    assert.ok(stages.includes("downloading"));
    const broadcast = requests.filter(({ method }) => method === "POST");
    assert.deepEqual(broadcast.map(({ path }) => path), ["/transaction/broadcast"]);
    assert.deepEqual(exponents, [16]);
    assert.ok(!kept());
    // No request reveals a key.
    assert.ok(!JSON.stringify(requests).includes("secret"));
  });

  it("pays from the sender's public ALEO, and says so when there is not enough", async () => {
    const { module, fees } = sdk();
    const { instance, proofs } = prover();
    const local = { prover: instance, feePayer: { kind: "self" }, programs } as const;
    await send({ sdk: module, rpc: network().rpc, local });
    assert.equal(fees[0]!.deploymentOrExecutionId, "7field");
    assert.equal(Math.floor(fees[0]!.baseFeeCredits * 1_000_000), 4199);
    assert.equal(proofs[0]!.fee, "own fee");

    const poor = network({ "/program/credits.aleo/mapping/account/": () => new Response('"4198u64"') });
    await assert.rejects(send({ sdk: module, rpc: poor.rpc, local }), failsWith("insufficient_fee_balance"));
    assert.equal(proofs.length, 1);
  });

  for (const stop of ["lock", "deadline"] as const) {
    it(`aborts SDK transport on ${stop} without waiting for a late authorization`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const controller = new AbortController();
      const started = Promise.withResolvers<RequestInit>();
      const late = Promise.withResolvers<Response>();
      const path = "/program/usdcx_stablecoin.aleo/amendment_count";
      const { rpc, requests } = network({
        [path]: (init) => {
          started.resolve(init!);
          return late.promise; // Deliberately ignores abort.
        },
      });
      const { instance, proofs, kept } = prover();
      const local = { prover: { ...instance, native: true }, feePayer: { kind: "self" }, programs } as const;
      const { module, fees } = sdk();
      const disposed = Promise.withResolvers<void>();
      module.Account = class extends module.Account {
        destroy() { disposed.resolve(); }
      };
      let retried = false;
      module.ProgramManager = class extends module.ProgramManager {
        networkClient = {
          headers: { "X-Aleo-SDK-Version": "0.13.2" },
          ctx: { "X-ALEO-METHOD": "getProgramAmendmentCount" },
        };
        constructor(...args: ConstructorParameters<ProvableSdkModule["ProgramManager"]>) {
          super(...args);
          const transport = args[3]!.transport!;
          const url = args[0] + "/mainnet" + path;
          this.buildAuthorization = async () => {
            await transport(url, { headers: { Accept: "application/json" } }).catch(() => undefined);
            // Like the SDK, try another import and fall back even after an aborted read.
            await transport(url).catch(() => { retried = true; });
            return "late authorization";
          };
        }
      };
      let submissions = 0;
      const attempt = send({ sdk: module, rpc, local, signal: controller.signal, beforeSubmit: () => { submissions++; } });
      const init = await started.promise;
      const headers = new Headers(init.headers);
      assert.equal(headers.get("X-Aleo-SDK-Version"), "0.13.2");
      assert.equal(headers.get("X-ALEO-METHOD"), "getProgramAmendmentCount");
      assert.equal(headers.get("Accept"), "application/json");
      assert.equal(init.signal?.aborted, false);
      if (stop === "lock") controller.abort();
      else t.mock.timers.tick(30_000);
      await assert.rejects(attempt, failsWith(stop === "lock" ? "cancelled" : "rpc_unavailable"));
      assert.ok(init.signal?.aborted);
      assert.ok(!kept());
      assert.ok(!retried);
      late.resolve(new Response("{}"));
      await disposed.promise;
      assert.ok(retried);
      assert.equal(requests.filter((r) => r.path === path).length, 1);
      assert.equal(fees.length, 0);
      assert.equal(proofs.length, 0);
      assert.equal(submissions, 0);
      assert.ok(!requests.some(({ method }) => method === "POST"));
    });
  }

  it("stops waiting for SDK fee authorization without proving a late signature", async () => {
    const controller = new AbortController();
    const { module } = sdk();
    const { rpc, requests } = network();
    const { instance, proofs, kept } = prover();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<string>();
    module.ProgramManager = class extends module.ProgramManager {
      async buildFeeAuthorization() {
        started.resolve();
        return late.promise;
      }
    };
    const local = { prover: instance, feePayer: { kind: "self" }, programs } as const;
    const attempt = send({ sdk: module, rpc, local, signal: controller.signal });
    await started.promise;
    controller.abort();
    await assert.rejects(attempt, failsWith("cancelled"));
    assert.ok(!kept());
    late.resolve("late fee");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(proofs.length, 0);
    assert.ok(!requests.some(({ method }) => method === "POST"));
  });

  it("caps self-paid fees before signing the fee authorization", async () => {
    const { module, fees } = sdk();
    const { instance, proofs } = prover();
    const rich = () => network({ "/program/credits.aleo/mapping/account/": () => new Response('"1000000u64"') }).rpc;

    // 1. Default cap (20_000n microcredits) rejects an unexpected high quote before signing any fee.
    const highQuote: AleoLocalProver = {
      ...instance,
      async quote() {
        return { executionId: "7field", microcredits: DEFAULT_SELF_MAX_FEE_MICROCREDITS + 1n, commitments: [] };
      },
    };
    await assert.rejects(
      send({ sdk: module, rpc: rich(), local: { prover: highQuote, feePayer: { kind: "self" }, programs } }),
      failsWith("fee_exceeds_limit"),
    );
    assert.equal(fees.length, 0);
    assert.equal(proofs.length, 0);

    // 2. Caller-provided maxFeeMicrocredits rejects a quote above the user-approved ceiling before signing.
    await assert.rejects(
      send({
        sdk: module,
        rpc: rich(),
        local: { prover: instance, feePayer: { kind: "self", maxFeeMicrocredits: 4198n }, programs },
      }),
      failsWith("fee_exceeds_limit"),
    );
    assert.equal(fees.length, 0);
    assert.equal(proofs.length, 0);

    // 3. Exact match with caller-provided maxFeeMicrocredits succeeds (including raising above the default cap for large joins).
    await send({
      sdk: module,
      rpc: rich(),
      local: {
        prover: highQuote,
        feePayer: { kind: "self", maxFeeMicrocredits: DEFAULT_SELF_MAX_FEE_MICROCREDITS + 1n },
        programs,
      },
    });
    assert.equal(fees.length, 1);
    assert.equal(proofs.length, 1);

    // 4. Non-positive maxFeeMicrocredits fails early with invalid_configuration before proving.
    for (const bad of [0n, -1n]) {
      await assert.rejects(
        send({
          sdk: module,
          rpc: rich(),
          local: { prover: instance, feePayer: { kind: "self", maxFeeMicrocredits: bad }, programs },
        }),
        failsWith("invalid_configuration"),
      );
    }
    assert.equal(fees.length, 1);
  });

  it("signs with the prover where it can, without the SDK or a request", async () => {
    const { requests, rpc } = network();
    const { instance, proofs, loaded } = prover();
    const signed: AleoCall[] = [];
    const signing: AleoLocalProver = {
      ...instance,
      async authorize(call) {
        assert.equal(loaded.length, 1);
        signed.push(call);
        return JSON.stringify({ requests: [], transitions: transitionsOf(call.function) });
      },
    };
    const local = { prover: signing, feePayer: { kind: "self" }, programs } as const;
    await send({ sdk: {} as ProvableSdkModule, rpc, local });
    const { privateKey } = account as { privateKey: string };
    assert.deepEqual(signed, [
      {
        privateKey,
        program: "usdcx_stablecoin.aleo",
        function: "transfer_public",
        inputs: [RECIPIENT, "1000000u128"],
      },
      { privateKey, program: "credits.aleo", function: "fee_public", inputs: ["4199u64", "0u64", "7field"] },
    ]);
    assert.equal(proofs[0]!.fee, JSON.stringify({ requests: [], transitions: transitionsOf("fee_public") }));
    assert.ok(!JSON.stringify(requests).includes("secret"));

    const refusing = { ...signing, authorize: () => Promise.reject(new AleoError("local_proving_failed")) };
    await assert.rejects(
      send({ sdk: sdk().module, rpc, local: { ...local, prover: refusing } }),
      failsWith("local_proving_failed"),
    );
    assert.equal(proofs.length, 1);
  });

  it("proves that spent records exist", async () => {
    const { requests, rpc } = network();
    const { instance, proofs, exponents } = prover(["11field", "12field"]);
    const record = { amount: 1n, recordPlaintext: "{ secret }" } as unknown as AleoUsdcxTokenRecord;
    await joinUsdcxRecords({
      sdk: sdk().module,
      rpc,
      account,
      firstRecord: record,
      secondRecord: record,
      local: { prover: instance, feePayer: { kind: "self" }, programs },
    });
    assert.ok(requests.some(({ path }) => path === "/statePaths?commitments=11field,12field"));
    assert.deepEqual(proofs[0]!.statePaths, ["path1a", "path1b"]);
    assert.equal(proofs[0]!.stateRoot, undefined);
    assert.deepEqual(exponents, [19]);
  });

  it("proves only with the programs it was reviewed with, and only for mainnet", async () => {
    const { module, authorizations } = sdk();
    const { instance } = prover();
    const local = { prover: instance, feePayer: { kind: "self" } } as const;
    const id = "merkle_tree.aleo";
    const others = [{ sha256: "00" }, { edition: 2 }].map((change) => ({ ...programs, [id]: { ...programs[id]!, ...change } }));
    const { [id]: _, ...unknown } = programs;
    for (const pins of [undefined, ...others, unknown]) {
      const attempt = send({ sdk: module, rpc: network().rpc, local: { ...local, programs: pins } });
      await assert.rejects(attempt, failsWith("unsupported_program"));
    }
    assert.equal(authorizations.length, 0);

    const testnet = new AleoRpcClient({ network: ALEO_TESTNET, fetch: () => assert.fail("a request was sent") });
    const attempt = send({ sdk: module, rpc: testnet, local: { ...local, programs } });
    await assert.rejects(attempt, failsWith("local_proving_unavailable"));
  });

  it("prepares a transfer ahead, and stops when it is no longer wanted", async () => {
    const { requests, rpc } = network();
    const { instance, proofs, loaded, prepared, kept } = prover();
    const local = { prover: instance, programs: { ...programs } };
    const open = new AbortController();
    await prepareUsdcxTransfer({ rpc, mode: "public", local, signal: open.signal });
    const [fee, transfer] = [
      { program: "credits.aleo", function: "fee_public" },
      { program: "usdcx_stablecoin.aleo", function: "transfer_public" },
    ];
    assert.deepEqual([...prepared], [fee, transfer]);
    assert.equal(loaded.length, 1);
    assert.equal(proofs.length, 0);
    assert.ok(!requests.some(({ path, method }) => method === "POST" || path.includes(SENDER)));
    assert.ok(kept());
    open.abort();
    assert.ok(!kept());

    // The transfer itself does not fetch the programs again for a while, unless it goes by other pins.
    const fetched = () => requests.filter(({ path }) => path.startsWith("/program/usdcx") && !path.includes("/mapping/")).length;
    const before = fetched();
    const feePayer = { kind: "self" } as const;
    await send({ sdk: sdk().module, rpc, local: { ...local, feePayer } });
    assert.equal(fetched(), before);
    await send({ sdk: sdk().module, rpc, local: { ...local, programs: { ...programs }, feePayer } });
    assert.equal(fetched(), 2 * before);

    // Spending a record takes another proof. Closing the form skips what has not begun.
    prepared.length = 0;
    const closing = new AbortController();
    const prepare = async (circuit: unknown) => {
      prepared.push(circuit);
      closing.abort();
    };
    const spending = { rpc, mode: "private", signal: closing.signal } as const;
    await assert.rejects(
      prepareUsdcxTransfer({ ...spending, local: { prover: { ...instance, prepare }, programs } }),
      failsWith("cancelled"),
    );
    assert.deepEqual(prepared, ["inclusion"]);
    assert.ok(!kept());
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
      send({ sdk: module, rpc, local: { prover, feePayer, programs }, beforeSubmit });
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
    const local = { prover: instance, feePayer: { kind: "self" }, programs } as const;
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

    // A node that answers with another ID did something else.
    const wrong = () => new Response(`"at1${"p".repeat(58)}"`);
    const other = broadcasting(wrong(), wrong(), wrong());
    await assert.rejects(other.result, failsWith("submission_unknown", TRANSACTION));
  });

  it("stops when it may no longer submit, but not once it has", async () => {
    const { module } = sdk();
    const { instance } = prover();
    const local = { prover: instance, feePayer: { kind: "self" }, programs } as const;
    let allowed = true;
    const before = network();
    const stopped = send({
      sdk: module,
      rpc: before.rpc,
      local,
      maySubmit: () => allowed,
      beforeSubmit: () => void (allowed = false),
    });
    await assert.rejects(stopped, failsWith("cancelled"));
    assert.ok(!before.requests.some(({ method }) => method === "POST"));

    allowed = true;
    const lost = network({
      "/transaction/broadcast": () => {
        allowed = false;
        return new Error("reset");
      },
    });
    const uncertain = send({ sdk: module, rpc: lost.rpc, local, maySubmit: () => allowed });
    await assert.rejects(uncertain, failsWith("submission_unknown", TRANSACTION));
    assert.equal(lost.requests.filter(({ method }) => method === "POST").length, 1);

    // A listener's mistake is not the transaction's.
    const onProgress = ({ stage }: { stage: string }) => {
      if (stage === "submitted") throw new Error("listener");
    };
    assert.equal((await send({ sdk: module, rpc: network().rpc, local, onProgress })).transactionId, TRANSACTION);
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

  it("signs only in this package's own worker", () => {
    const urls = { assetsUrl: "/aleo-prover", setupUrl: "/setup" };
    assert.equal(typeof createAleoLocalProver(urls).authorize, "function");
    assert.equal(create(() => undefined).authorize, undefined);
  });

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

  it("reclaims only an idle low-memory heap, replaying public pins but not private calls", async () => {
    for (const lowMemory of [true, false, undefined]) {
      const local = create(({ call }) => call === "quote" ? undefined : { result: { threads: 2, gpu: false, lowMemory } });
      const release = local.keep();
      const program = { source: "program a.aleo;", edition: 1 };
      await local.load([program], ["vk"]);
      const old = FakeWorker.all[0]!;
      const quoted = local.quote("signed", 1);
      await local.warmUp({ reclaimMemory: true });
      assert.equal(old.terminated, false);
      assert.equal(old.calls.at(-1)!.call, "quote");
      old.onmessage!({ data: { id: old.calls.at(-1)!.id, result: {} } });
      await quoted;
      await assert.rejects(local.warmUp({ reclaimMemory: true, signal: AbortSignal.abort() }), failsWith("cancelled"));
      await local.warmUp();
      assert.equal(old.terminated, false);
      await local.warmUp({ reclaimMemory: true });
      await local.load([program], ["vk"]);
      assert.equal(old.terminated, !!lowMemory);
      assert.equal(FakeWorker.all.length, lowMemory ? 2 : 1);
      if (lowMemory) {
        const fresh = FakeWorker.all[1]!;
        assert.deepEqual(fresh.calls.map(({ call }) => call), ["start", "load"]);
        assert.deepEqual(fresh.calls[1], { id: fresh.calls[1]!.id, call: "load", programs: [program], verifyingKeys: ["vk"] });
      }
      release();
      local.dispose();
    }
  });

  it("passes only the built-in worker's compiled code to its replacement, never the public warmUp result", async () => {
    const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    const compiled = { module, url: "https://example.test/prover.wasm", sha256: "a".repeat(64) };
    const result = { threads: 2, gpu: false, lowMemory: true };
    const answer = () => ({ result, compiled });
    class Builtin extends FakeWorker {
      constructor() {
        super(answer);
      }
    }
    const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: Builtin });
    try {
      for (const builtin of [true, false]) {
        FakeWorker.all = [];
        const local = builtin
          ? createAleoLocalProver({ assetsUrl: "/aleo-prover", setupUrl: "/setup", threads: 2 })
          : create(answer);
        const startup = (i: number) => FakeWorker.all[i]!.calls[0] as unknown as { options: { compiled?: unknown } };
        try {
          assert.deepEqual(await local.warmUp(), result);
          assert.equal(startup(0).options.compiled, undefined);
          assert.deepEqual(await local.warmUp({ reclaimMemory: true }), result);
          assert.equal(startup(1).options.compiled, builtin ? compiled : undefined);
          local.dispose();
          await local.warmUp();
          assert.equal(startup(2).options.compiled, undefined);
        } finally {
          local.dispose();
        }
      }
    } finally {
      if (original) Object.defineProperty(globalThis, "Worker", original);
      else Reflect.deleteProperty(globalThis, "Worker");
    }
  });

  it("fetches the files for larger circuits only when they are needed", async () => {
    const local = create(() => ({ result: "done" }));
    await local.warmUp({ setupExponent: 16 });
    await local.warmUp({ setupExponent: 16 });
    await local.warmUp({ setupExponent: 19 });
    await local.warmUp({ setupExponent: 17 });
    const [worker] = FakeWorker.all;
    assert.deepEqual(worker!.calls.map(({ call }) => call), ["start", "setup"]);
    assert.equal((worker!.calls[0] as never as { options: { setupExponent: number } }).options.setupExponent, 16);
    assert.equal((worker!.calls[1] as never as { setupExponent: number }).setupExponent, 19);
    local.dispose();
  });

  it("runs calls in turn, skips cancelled ones and replaces a module that trapped", async () => {
    const local = create(({ call }) => (call === "start" ? { result: null } : undefined));
    await local.warmUp();
    const [worker] = FakeWorker.all;
    const cancel = new AbortController();
    const first = local.quote("a", 1);
    const second = local.quote("b", 1, { signal: cancel.signal });
    const third = local.quote("c", 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(worker!.calls.length, 2);
    cancel.abort();
    await assert.rejects(second, failsWith("cancelled"));
    worker!.onmessage!({ data: { id: 1, error: "no such function", fatal: false } });
    await assert.rejects(first, failsWith("local_proving_failed"));
    assert.equal(worker!.calls.length, 3);
    assert.ok(!worker!.terminated);
    worker!.onmessage!({ data: { id: 2, error: "unreachable", fatal: true } });
    await assert.rejects(third, failsWith("local_proving_failed"));
    assert.ok(worker!.terminated);
    await local.warmUp();
    assert.equal(FakeWorker.all.length, 2);
    local.dispose();
  });

  it("gives up on a worker that says nothing", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const local = create(() => undefined);
    const start = local.warmUp();
    t.mock.timers.tick(119_000);
    FakeWorker.all[0]!.onmessage!({ data: { id: 0, progress: { stage: "downloading" } } });
    t.mock.timers.tick(119_000);
    assert.ok(!FakeWorker.all[0]!.terminated);
    t.mock.timers.tick(2_000);
    await assert.rejects(start, failsWith("local_proving_unavailable"));
    assert.ok(FakeWorker.all[0]!.terminated);
  });

  it("keeps its memory while asked to", async () => {
    const local = create(() => ({ result: "done" }), 5);
    const [first, second] = [local.keep(), local.keep()];
    await local.warmUp();
    first();
    first();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(!FakeWorker.all[0]!.terminated);
    second();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(FakeWorker.all[0]!.terminated);
  });

  it("shares a start, its progress and not its cancellation", async () => {
    const local = create(() => undefined);
    const ahead = local.warmUp();
    const [worker] = FakeWorker.all;
    const progress = { stage: "downloading", loadedBytes: 1, totalBytes: 2 };
    worker!.onmessage!({ data: { id: 0, progress } });
    const seen: unknown[] = [];
    const cancel = new AbortController();
    const waiting = local.warmUp({ onProgress: (step) => seen.push(step), signal: cancel.signal });
    worker!.onmessage!({ data: { id: 0, progress: { ...progress, loadedBytes: 2 } } });
    cancel.abort();
    await assert.rejects(waiting, failsWith("cancelled"));
    assert.deepEqual(seen, [progress, { ...progress, loadedBytes: 2 }]);
    assert.ok(!worker!.terminated);
    worker!.onmessage!({ data: { id: 0, result: { threads: 2, gpu: false } } });
    assert.deepEqual(await ahead, { threads: 2, gpu: false });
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

  it("hands the calls that wait to a new worker when a running proof is cancelled", async () => {
    const request = { authorization: "", fee: "", height: 1, statePaths: [] };
    const local = create(({ call }) => (call === "prove" ? undefined : { result: { of: call } }));
    await local.warmUp({ setupExponent: 17 });
    await local.load([{ source: "program a.aleo;", edition: 0 }], ["verifier1a"]);
    const [cancel, other] = [new AbortController(), new AbortController()];
    const proof = local.prove(request, { signal: cancel.signal });
    const waiting = local.quote("a", 1);
    const alsoCancelled = local.quote("b", 1, { signal: other.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    cancel.abort();
    other.abort();
    await assert.rejects(proof, failsWith("cancelled"));
    await assert.rejects(alsoCancelled, failsWith("cancelled"));
    assert.deepEqual(await waiting, { of: "quote" });
    const [old, fresh] = FakeWorker.all;
    assert.ok(old!.terminated);
    assert.deepEqual(fresh!.calls.map(({ call }) => call), ["start", "load", "quote"]);
    assert.equal((fresh!.calls[0] as never as { options: { setupExponent: number } }).options.setupExponent, 17);
    await local.load([{ source: "program a.aleo;", edition: 0 }], ["verifier1a"]);
    assert.equal(fresh!.calls.length, 3);

    // The same for calls that come later, and for files that a call in between fetched.
    await local.warmUp({ setupExponent: 19 });
    const again = new AbortController();
    const second = local.prove(request, { signal: again.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    again.abort();
    await assert.rejects(second, failsWith("cancelled"));
    assert.equal(FakeWorker.all.length, 2);
    await local.quote("c", 1);
    const [start, load, quote] = FakeWorker.all[2]!.calls as unknown as Record<string, any>[];
    assert.deepEqual([start!.call, load!.call, quote!.call], ["start", "load", "quote"]);
    assert.equal(start!.options.setupExponent, 19);
    assert.deepEqual(load!.programs, [{ source: "program a.aleo;", edition: 0 }]);

    // Nothing is left of it after the prover was disposed of.
    local.dispose();
    await local.quote("d", 1);
    assert.deepEqual(FakeWorker.all[3]!.calls.map(({ call }) => call), ["start", "quote"]);
    local.dispose();
  });

  it("tells whether setup files are on this device", async (t) => {
    const scope = globalThis as { caches?: unknown };
    t.after(() => delete scope.caches);
    const urls = { assetsUrl: "https://page/prover", setupUrl: "https://setup" };
    assert.equal(await aleoSetupCached(urls), false);
    const setup = [
      { name: "small", exponent: 16 },
      { name: "large", exponent: 19 },
    ];
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ setup })));
    const has = async (name: string) => name === "aleo-setup-v1";
    const holds = (...files: string[]) => {
      const match = async (url: string) => (files.includes(url) ? new Response() : undefined);
      scope.caches = { has, open: async () => ({ match }) };
    };
    // A download that was cancelled leaves an empty cache.
    holds();
    assert.equal(await aleoSetupCached(urls), false);
    holds("https://setup/small");
    assert.equal(await aleoSetupCached(urls), false);
    assert.equal(await aleoSetupCached(urls, 16), true);
    holds("https://setup/small", "https://setup/large");
    assert.equal(await aleoSetupCached(urls), true);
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
