import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  ALEO_MAINNET,
  AleoError,
  AleoRpcClient,
  consolidateUsdcxRecords,
  createAleoWallet,
  decryptJoinedUsdcxRecord,
  estimatedJoinStepFee,
  estimatedSelfConsolidationFee,
  executeUsdcxTransfer,
  withdrawUsdcx,
  getUsdcxWithdrawalLimits,
  encodeUsdcxWithdrawalRecipient,
  planUsdcxTransfer,
  usdcxRecordKey,
  waitForUsdcxJoinOutput,
  type AleoConfirmedTransaction,
  type AleoDerivedAccount,
  type AleoFeePayer,
  type AleoLocalProver,
  type AleoProgramPin,
  type AleoUsdcxTokenRecord,
  type ProvableSdkModule,
  type UsdcxTransferProgress,
} from "../src/index";

const ADDR = "aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px";
const RECIPIENT = "aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc";
const OTHER_ADDR = "aleo1s3ws5tra87fjycnjrwsjcrnw2qxr8jfqqdugnf0xzqqw29q9m5pqem2u4t";
const VIEW_KEY = "AViewKey1testviewkey000000000000000000000000000000000000000000";
const PRIV_KEY = "APrivateKey1testprivatekey00000000000000000000000000000000000";
const EMPTY_ROOT =
  "3642222252059314292809609689035560016959342421640560347114299934615987159853field";
const STATE_ROOT = "sr1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2s92n";

const txIdFor = (n: number) => `at1${String(n).padStart(58, "q")}`;

function makeRecord(index: number, amount: bigint, owner = ADDR): AleoUsdcxTokenRecord {
  return {
    programName: "usdcx_stablecoin.aleo",
    recordName: "Token",
    recordPlaintext: `{ owner: ${owner}.private, amount: ${amount}u128.private, _nonce: ${index + 100}group.public, _version: 1u8.public }`,
    commitment: `${index + 1000}field`,
    amount,
    owner,
    spent: false,
  };
}

function makeCiphertext(owner: string, amount: bigint, nonce: number): string {
  return `record1_cipher_${owner}_${amount}_${nonce}`;
}

function makeMockSdk(options?: {
  onProvingRequest?: (req: { programName: string; functionName: string; inputs: string[] }) => void;
  submitTxIds?: string[];
  wrongOwnerDecrypt?: boolean;
}): ProvableSdkModule {
  let txCounter = 1;
  const submitQueue = [...(options?.submitTxIds ?? [])];

  return {
    Account: class {
      privateKey() {
        return { to_string: () => PRIV_KEY };
      }
      viewKey() {
        return { to_string: () => VIEW_KEY };
      }
      address() {
        return { to_string: () => ADDR };
      }
    } as never,
    PrivateKey: {
      from_seed_unchecked: () => ({ to_string: () => PRIV_KEY }),
      from_string: () => ({
        to_view_key: () => ({ to_string: () => VIEW_KEY }),
        to_address: () => ({ to_string: () => ADDR }),
        to_string: () => PRIV_KEY,
      }),
    },
    ViewKey: {
      from_string: (key: string) => ({
        to_address: () => ({ to_string: () => ADDR }),
        to_string: () => key,
      }),
    },
    RecordCiphertext: {
      fromString(ciphertext: string) {
        const match = ciphertext.match(/^record1_cipher_(aleo1[a-z0-9]+)_(\d+)_(\d+)$/);
        if (!match) throw new Error("invalid ciphertext");
        const [, owner, amount, nonce] = match;
        return {
          isOwner: (vk: unknown) => {
            if (options?.wrongOwnerDecrypt) return false;
            return Boolean(vk);
          },
          decrypt: () => ({
            toString: () =>
              `{ owner: ${owner}.private, amount: ${amount}u128.private, _nonce: ${nonce}group.public, _version: 1u8.public }`,
          }),
        };
      },
    },
    SealanceMerkleTree: class {
      generateLeaves() {
        return [0n, 1n];
      }
      buildTree() {
        return [0n, 1n, BigInt(EMPTY_ROOT.slice(0, -5))];
      }
      convertAddressToField() {
        return 999n;
      }
      getLeafIndices() {
        return [0, 1] as [number, number];
      }
      getSiblingPath(_t: bigint[], leafIndex: number) {
        return { siblings: Array(16).fill(0n) as bigint[], leaf_index: leafIndex };
      }
      hashTwoElements() {
        return { toString: () => EMPTY_ROOT, free() {} };
      }
      formatMerkleProof() {
        return "[{ siblings: [0field], leaf_index: 0u32 }, { siblings: [0field], leaf_index: 1u32 }]";
      }
    } as never,
    ProgramManager: class {
      setAccount() {}
      async provingRequest(req: {
        programName: string;
        functionName: string;
        inputs: string[];
      }) {
        options?.onProvingRequest?.(req);
        return JSON.stringify(req);
      }
    } as never,
    AleoNetworkClient: class {
      async submitProvingRequestSafe() {
        const txId = submitQueue.shift() ?? txIdFor(txCounter++);
        return {
          ok: true as const,
          data: {
            transaction_id: txId,
            broadcast_result: { status: "Accepted" },
          },
        };
      }
    } as never,
  };
}

const TEST_ACCOUNT: AleoDerivedAccount = {
  privateKey: PRIV_KEY,
  viewKey: VIEW_KEY,
  address: ADDR,
  derivationPath: "m/44'/683'/0'/0'",
};

function makePinnedPrograms(): {
  pins: Readonly<Record<string, AleoProgramPin>>;
  sources: Record<string, string>;
} {
  const sources: Record<string, string> = {
    "usdcx_stablecoin.aleo": "program usdcx_stablecoin.aleo;\n",
  };
  const sha = createHash("sha256").update(sources["usdcx_stablecoin.aleo"]!).digest("hex");
  const pins: Record<string, AleoProgramPin> = {
    "usdcx_stablecoin.aleo": {
      edition: 1,
      sha256: sha,
      functions: {
        join: { verifyingKey: "vk_join", setupExponent: 17 },
        burn_public: { verifyingKey: "vk_token_burn", setupExponent: 16 },
        transfer_private: { verifyingKey: "vk_private", setupExponent: 19 },
        transfer_private_to_public: { verifyingKey: "vk_unshield", setupExponent: 19 },
      },
    },
  };
  const wrapper = "shielded_usdcx_wrapper.aleo";
  const bridge = "usdcx_bridge_v2.aleo";
  sources[bridge] = `import usdcx_stablecoin.aleo;\nprogram ${bridge};\n`;
  pins[bridge] = {
    edition: 0,
    sha256: createHash("sha256").update(sources[bridge]).digest("hex"),
    functions: { burn_public: { verifyingKey: "vk_public_burn", setupExponent: 17 } },
  };
  sources[wrapper] = `import usdcx_stablecoin.aleo;\nimport ${bridge};\nprogram ${wrapper};\n`;
  pins[wrapper] = {
    edition: 0,
    sha256: createHash("sha256").update(sources[wrapper]).digest("hex"),
    functions: { private_burn: { verifyingKey: "vk_burn", setupExponent: 19 } },
  };
  return { pins, sources };
}

function makeLocalFixture(options?: {
  burnMappings?: Record<string, string>;
  wrongBurnInput?: number;
  publicCredits?: bigint;
  feePerJoin?: bigint;
  feePerTransfer?: bigint;
  statePathFailuresBeforeSuccess?: number;
  rejectTxIds?: ReadonlySet<string>;
  corruptOutputAmount?: bigint;
  corruptOutputOwner?: string;
}) {
  const { pins, sources } = makePinnedPrograms();
  let nextTxNum = 1;
  let nextNonce = 5000;
  const authorizedCalls: Array<{ program: string; function: string; inputs: string[] }> = [];
  const broadcasted: Array<{ id: string; body: string }> = [];
  const confirmedMap = new Map<string, Record<string, unknown>>();
  const statePathCalls = new Map<string, number>();

  const parseAmount = (rec: string) => BigInt(rec.match(/\bamount:\s*(\d+)u128/)?.[1] ?? "0");
  const parseNonce = (rec: string) => rec.match(/\b_nonce:\s*(\d+)group/)?.[1] ?? "0";

  const prover: AleoLocalProver = {
    async warmUp() {
      return { threads: 1, gpu: false, setupExponent: 19 };
    },
    async load() {},
    async authorize(call) {
      authorizedCalls.push({ program: call.program, function: call.function, inputs: call.inputs });
      if (call.program === "credits.aleo" && call.function === "fee_public") {
        return JSON.stringify({ fee: true, inputs: call.inputs });
      }
      const commitments =
        call.function === "join"
          ? call.inputs.map((inp) => `${parseNonce(inp)}999field`)
          : [`${parseNonce(call.inputs[call.function === "private_burn" ? 0 : 2] ?? "")}999field`];
      const total =
        call.function === "join"
          ? call.inputs.reduce((sum, inp) => sum + parseAmount(inp), 0n)
          : 0n;
      return JSON.stringify({
        program: call.program,
        function: call.function,
        commitments,
        total: total.toString(),
        transitions: [{ program: call.program, function: call.function }],
      });
    },
    async quote(authorization) {
      const parsed = JSON.parse(authorization) as {
        function: string;
        commitments: string[];
      };
      const microcredits =
        parsed.function === "join"
          ? (options?.feePerJoin ?? 2_123n)
          : (options?.feePerTransfer ?? 4_601n);
      return {
        executionId: `exec${nextTxNum}field`,
        microcredits,
        commitments: parsed.commitments,
      };
    },
    async prove(req) {
      const parsed = JSON.parse(req.authorization) as {
        program: string;
        function: string;
        total: string;
      };
      const id = txIdFor(nextTxNum++);
      const nonce = nextNonce++;
      const outAmount = options?.corruptOutputAmount ?? BigInt(parsed.total || "0");
      const outOwner = options?.corruptOutputOwner ?? ADDR;
      const commitment = `${nonce}777field`;
      const burn = parsed.function === "private_burn" ? authorizedCalls.find(c => c.function === "private_burn") : undefined;
      const execution = burn && { transitions: [{
        program: "usdcx_bridge_v2.aleo", function: "burn_public",
        inputs: burn.inputs.slice(1, 4).map((value, i) => ({ type: "public", value: i === options?.wrongBurnInput ? "0u8" : value })),
      }] };
      return JSON.stringify({
        execution,
        id,
        program: parsed.program,
        function: parsed.function,
        outCommitment: commitment,
        outCiphertext: makeCiphertext(outOwner, outAmount, nonce),
      });
    },
    async prepare() {},
    keep() {
      return () => {};
    },
    dispose() {},
  };

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const mapping = url.match(/\/mapping\/(minimum_burn_amount|maximum_burn_amount|bridge_pause|pause)\/true$/);
    if (mapping) return Response.json(options?.burnMappings?.[mapping[1]!] ?? (mapping[1] === "pause" ? "false" : null));
    if (url.endsWith("/program/usdcx_bridge_v2.aleo")) return Response.json(sources["usdcx_bridge_v2.aleo"]);
    if (url.endsWith("/program/usdcx_bridge_v2.aleo/latest_edition")) return Response.json(0);
    if (url.endsWith("/program/shielded_usdcx_wrapper.aleo")) return Response.json(sources["shielded_usdcx_wrapper.aleo"]);
    if (url.endsWith("/program/shielded_usdcx_wrapper.aleo/latest_edition")) return Response.json(0);
    if (url.endsWith("/block/height/latest")) return Response.json(14_300_000);
    if (url.endsWith("/stateRoot/latest")) return Response.json(STATE_ROOT);
    if (url.endsWith("/program/usdcx_stablecoin.aleo")) {
      return Response.json(sources["usdcx_stablecoin.aleo"]);
    }
    if (url.endsWith("/program/usdcx_stablecoin.aleo/latest_edition")) return Response.json(1);
    if (url.includes("/program/credits.aleo/mapping/account/")) {
      return Response.json(`${options?.publicCredits ?? 100_000n}u64`);
    }
    if (url.includes("/program/usdcx_freezelist.aleo/mapping/freeze_list_root/1u8")) {
      return Response.json(EMPTY_ROOT);
    }
    if (url.includes("/compliance/freeze-list-tree")) {
      return Response.json({ tree: [] });
    }
    if (url.includes("/statePaths?commitments=")) {
      const query = new URL(url).searchParams.get("commitments") ?? "";
      const commitments = query.split(",").filter(Boolean);
      const key = commitments.join(",");
      const count = (statePathCalls.get(key) ?? 0) + 1;
      statePathCalls.set(key, count);
      if (
        options?.statePathFailuresBeforeSuccess &&
        commitments.some((c) => c.endsWith("777field")) &&
        count <= options.statePathFailuresBeforeSuccess
      ) {
        return new Response("not indexed yet", { status: 404 });
      }
      return Response.json(commitments.map((c) => `path1_${c}`));
    }
    if (url.endsWith("/transaction/broadcast")) {
      const body = String(init?.body ?? "");
      const parsed = JSON.parse(body) as {
        id: string;
        program: string;
        function: string;
        outCommitment: string;
        outCiphertext: string;
      };
      broadcasted.push({ id: parsed.id, body });
      if (options?.rejectTxIds?.has(parsed.id)) {
        confirmedMap.set(parsed.id, {
          status: "rejected",
          block_height: 14_300_001,
          transaction: { id: parsed.id, type: "fee" },
        });
      } else {
        confirmedMap.set(parsed.id, {
          status: "accepted",
          block_height: 14_300_001,
          transaction: {
            id: parsed.id,
            type: "execute",
            execution: {
              transitions: [
                {
                  id: `au1${parsed.id.slice(3)}`,
                  program: parsed.program,
                  function: parsed.function,
                  outputs: [
                    {
                      type: "record",
                      id: parsed.outCommitment,
                      value: parsed.outCiphertext,
                    },
                  ],
                },
              ],
            },
          },
        });
      }
      return new Response(JSON.stringify(parsed.id), { status: 200 });
    }
    const confMatch = url.match(/\/transaction\/confirmed\/([^/?]+)$/);
    if (confMatch) {
      const txId = decodeURIComponent(confMatch[1]!);
      const found = confirmedMap.get(txId);
      if (!found) return new Response("not found", { status: 404 });
      return Response.json(found);
    }
    return new Response(`unexpected ${url}`, { status: 404 });
  };

  const rpc = new AleoRpcClient({ network: ALEO_MAINNET, fetch: fetchFn });
  const sponsorFeePayer: AleoFeePayer = {
    kind: "sponsor",
    authorizeFee: async () => JSON.stringify({ sponsored: true }),
  };

  return {
    rpc,
    fetchFn,
    prover,
    pins,
    sponsorFeePayer,
    authorizedCalls,
    broadcasted,
    confirmedMap,
    statePathCalls,
  };
}

describe("planUsdcxTransfer", () => {
  it("picks the smallest single covering record with 0 joins when one record suffices", () => {
    const records = [makeRecord(0, 100n), makeRecord(1, 50n), makeRecord(2, 30n)];
    const plan = planUsdcxTransfer(records, 45n, { local: true });
    assert.equal(plan.joinCount, 0);
    assert.equal(plan.rounds, 0);
    assert.equal(plan.maxBatchSize, 5);
    assert.deepEqual(plan.steps, []);
    assert.deepEqual(
      plan.records.map((r) => r.amount),
      [50n],
    );
  });

  it("selects minimal-count subset and tightens the tail record to minimize dust", () => {
    // 60 + 40 = 100 covers 70, but 60 + 10 = 70 also uses 2 records with zero excess!
    const records = [
      makeRecord(0, 60n),
      makeRecord(1, 40n),
      makeRecord(2, 25n),
      makeRecord(3, 10n),
      makeRecord(4, 5n),
    ];
    const plan = planUsdcxTransfer(records, 70n, { local: true });
    assert.deepEqual(
      plan.records.map((r) => r.amount),
      [60n, 10n],
    );
    assert.equal(plan.joinCount, 1);
    assert.equal(plan.rounds, 1);
    assert.equal(plan.steps[0]?.programName, "usdcx_stablecoin.aleo");
    assert.equal(plan.steps[0]?.functionName, "join");
    assert.equal(plan.steps[0]?.recordCount, 2);
  });

  it("schedules pinned join_3..join_5 (batch=5) by default for local proving and aj_usdcx_stablecoin_2_10 (batch=10) for remote", () => {
    const recs4 = [makeRecord(0, 30n), makeRecord(1, 30n), makeRecord(2, 30n), makeRecord(3, 30n)];
    const localPlan = planUsdcxTransfer(recs4, 110n, { local: true });
    assert.equal(localPlan.maxBatchSize, 5);
    assert.equal(localPlan.joinCount, 1);
    assert.equal(localPlan.rounds, 1);
    assert.equal(localPlan.steps[0]?.programName, "aj_usdcx_stablecoin_2_10.aleo");
    assert.equal(localPlan.steps[0]?.functionName, "join_4");
    assert.equal(localPlan.steps[0]?.recordCount, 4);

    // Explicit maxBatchSize: 2 still schedules iterative bare usdcx_stablecoin.aleo/join
    const localBarePlan = planUsdcxTransfer(recs4, 110n, { local: true, maxBatchSize: 2 });
    assert.equal(localBarePlan.maxBatchSize, 2);
    assert.equal(localBarePlan.joinCount, 3);
    assert.equal(localBarePlan.rounds, 2);
    assert.ok(
      localBarePlan.steps.every(
        (s) => s.programName === "usdcx_stablecoin.aleo" && s.functionName === "join" && s.recordCount === 2,
      ),
    );

    const remotePlan = planUsdcxTransfer(recs4, 110n, { local: false });
    assert.equal(remotePlan.maxBatchSize, 10);
    assert.equal(remotePlan.joinCount, 1);
    assert.equal(remotePlan.rounds, 1);
    assert.equal(remotePlan.steps[0]?.programName, "aj_usdcx_stablecoin_2_10.aleo");
    assert.equal(remotePlan.steps[0]?.functionName, "join_4");

    // 2 records on local and remote both use bare usdcx_stablecoin.aleo/join (cheaper than join_2)
    const remote2 = planUsdcxTransfer(recs4.slice(0, 2), 50n, { local: false });
    assert.equal(remote2.joinCount, 1);
    assert.equal(remote2.steps[0]?.programName, "usdcx_stablecoin.aleo");
    assert.equal(remote2.steps[0]?.functionName, "join");

    // Carry two unspent records into the second round instead of needlessly joining them first.
    const recs12 = Array.from({ length: 12 }, (_, i) => makeRecord(i, 10n));
    const local12 = planUsdcxTransfer(recs12, 115n, { local: true });
    const remote12 = planUsdcxTransfer(recs12, 115n, { local: false });
    for (const plan of [local12, remote12]) {
      assert.equal(plan.joinCount, 3);
      assert.equal(plan.rounds, 2);
      assert.deepEqual(plan.steps.map((s) => s.functionName), ["join_5", "join_5", "join_4"]);
      assert.deepEqual(plan.steps.map((s) => s.round), [1, 1, 2]);
      assert.deepEqual(plan.steps[1]!.inputRecordKeys, recs12.slice(5, 10).map(usdcxRecordKey));
      assert.equal(plan.steps[2]!.inputRecordKeys, undefined);
    }

    // Explicit maxBatchSize > 5 with local: true is rejected unless join_N is pinned (even for 0-join plans)
    const recs6 = Array.from({ length: 6 }, (_, i) => makeRecord(i, 10n));
    assert.throws(
      () => planUsdcxTransfer(recs6, 55n, { local: true, maxBatchSize: 6 }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_configuration",
    );
    assert.throws(
      () => planUsdcxTransfer([makeRecord(0, 100n)], 50n, { local: true, maxBatchSize: 6 }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_configuration",
    );

    // Custom localPrograms without autojoin falls back to batch=2 by default, and rejects explicit > 2
    const recs5 = Array.from({ length: 5 }, (_, i) => makeRecord(i, 10n));
    const customNoAutojoin = planUsdcxTransfer(recs4, 110n, { local: true, localPrograms: {} });
    assert.equal(customNoAutojoin.maxBatchSize, 2);
    assert.equal(customNoAutojoin.joinCount, 3);
    assert.throws(
      () => planUsdcxTransfer(recs5, 45n, { local: true, maxBatchSize: 5, localPrograms: {} }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_configuration",
    );

    // When aj_usdcx_stablecoin_2_10.aleo is explicitly pinned in localPrograms, local maxBatchSize works
    const pinnedAutojoin5: Record<string, AleoProgramPin> = {
      "aj_usdcx_stablecoin_2_10.aleo": {
        edition: 0,
        sha256: "0".repeat(64),
        functions: {
          join_5: { verifyingKey: "vk_join_5", setupExponent: 18 },
        },
      },
    };
    const override5 = planUsdcxTransfer(recs5, 45n, {
      local: true,
      maxBatchSize: 5,
      localPrograms: pinnedAutojoin5,
    });
    assert.equal(override5.maxBatchSize, 5);
    assert.equal(override5.joinCount, 1);
    assert.equal(override5.rounds, 1);
    assert.equal(override5.steps[0]?.programName, "aj_usdcx_stablecoin_2_10.aleo");
    assert.equal(override5.steps[0]?.functionName, "join_5");

    // Scheduled function (join_4) missing from localPrograms pins -> rejected
    assert.throws(
      () =>
        planUsdcxTransfer(recs4, 110n, {
          local: true,
          maxBatchSize: 5,
          localPrograms: pinnedAutojoin5,
        }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_configuration",
    );

    // Deduplicates duplicate records by usdcxRecordKey (never double-counts or self-joins)
    const dup = makeRecord(0, 50n);
    assert.throws(
      () => planUsdcxTransfer([dup, { ...dup }], 80n),
      (err: unknown) => err instanceof AleoError && err.code === "insufficient_funds",
    );
    const dedupedPlan = planUsdcxTransfer([dup, { ...dup }, makeRecord(1, 40n)], 80n);
    assert.equal(dedupedPlan.records.length, 2);
    assert.equal(dedupedPlan.joinCount, 1);

    // estimatedSelfConsolidationFee scales by step recordCount (join_10 > join_4 > bare join)
    assert.ok(estimatedJoinStepFee(10) > estimatedJoinStepFee(4));
    assert.ok(estimatedJoinStepFee(4) > estimatedJoinStepFee(2));
    assert.equal(
      estimatedSelfConsolidationFee(remotePlan.steps, "private"),
      estimatedJoinStepFee(4) + 5_000n,
    );
    assert.equal(
      estimatedSelfConsolidationFee(remote12.steps, "unshield"),
      2n * estimatedJoinStepFee(5) + estimatedJoinStepFee(4) + 6_000n,
    );

    for (const bad of [1, 11, 2.5, NaN]) {
      assert.throws(
        () => planUsdcxTransfer(recs5, 45n, { maxBatchSize: bad }),
        (err: unknown) => err instanceof AleoError && err.code === "invalid_configuration",
      );
    }
  });

  it("balances ten records by backend, leaving the payment separate", () => {
    const records = Array.from({ length: 10 }, (_, i) => makeRecord(i, 1n));
    const sizes = (local: boolean | "native", joinStrategy?: "balanced" | "economy" | "fastest", amount = 10n) =>
      planUsdcxTransfer(records, amount, { local, joinStrategy }).steps.map((step) => step.recordCount);
    assert.equal(planUsdcxTransfer(records, 10n, { local: true }).joinBaseFeeMicrocredits, 14_418n);
    assert.equal(planUsdcxTransfer(records, 10n, { local: "native" }).joinBaseFeeMicrocredits, 15_727n);
    assert.deepEqual(sizes(true), [4, 4, 4]);
    assert.deepEqual(sizes("native"), [6, 5]);
    assert.deepEqual(sizes("native", "economy"), [4, 4, 4]);
    assert.deepEqual(sizes("native", "fastest", 9n), [9]);
    assert.deepEqual(sizes("native", "balanced", 9n), [5, 5]);
    assert.deepEqual(sizes(false, "fastest"), [10]);
    assert.deepEqual(sizes(false), [6, 5]);
    for (const opts of [{ local: "native" as const, maxBatchSize: 10 }, { joinStrategy: "unknown" as never }]) {
      assert.throws(() => planUsdcxTransfer(records, 10n, opts), (e: unknown) =>
        e instanceof AleoError && e.code === "invalid_configuration");
    }
  });

  it("matches exhaustive optimal costs and reduces exactly to one record under every ceiling", () => {
    const fees = [0, 0, 2123, 3842, 4806, 6658, 9069, 11851, 15006, 18531, 22433];
    for (const limit of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      for (let n = 2; n <= 16; n++) {
        const records = Array.from({ length: n }, (_, i) => makeRecord(i, 1n));
        const candidates: { fee: number; count: number }[] = [];
        function enumerate(left: number, max: number, fee = 0, count = 0) {
          if (left === 1) candidates.push({ fee, count });
          for (let k = 2; k <= Math.min(left, max); k++) enumerate(left - k + 1, k, fee + fees[k]!, count + 1);
        }
        enumerate(n, limit);
        for (const joinStrategy of ["balanced", "economy", "fastest"] as const) {
          const { steps } = planUsdcxTransfer(records, BigInt(n), { joinStrategy, maxBatchSize: limit });
          const score = ({ fee, count }: { fee: number; count: number }) =>
            fee + count * (joinStrategy === "economy" ? 0 : joinStrategy === "balanced" ? 2000 : 1_000_000);
          const fee = steps.reduce((sum, step) => sum + fees[step.recordCount]!, 0);
          assert.equal(score({ fee, count: steps.length }), Math.min(...candidates.map(score)));
          let pool = n, outputs = 0, round = 1;
          for (const step of steps) {
            if (step.round !== round) {
              assert.equal(step.round, ++round);
              pool += outputs;
              outputs = 0;
            }
            assert.ok(step.recordCount >= 2 && step.recordCount <= limit && step.recordCount <= pool);
            pool -= step.recordCount;
            outputs++;
          }
          assert.equal(pool + outputs, 1);
        }
      }
    }
  });

  it("enforces maxJoinRecords cap (default 16) and distinguishes record_pending vs insufficient_funds", () => {
    const recs17 = Array.from({ length: 17 }, (_, i) => makeRecord(i, 10n));
    assert.throws(
      () => planUsdcxTransfer(recs17, 170n),
      (err: unknown) =>
        err instanceof AleoError &&
        err.code === "record_fragmented" &&
        err.detail === "too_many_records",
    );

    const recs3 = [makeRecord(0, 100n), makeRecord(1, 20n), makeRecord(2, 20n)];
    assert.throws(
      () => planUsdcxTransfer(recs3, 80n, { excludeRecordKeys: [usdcxRecordKey(recs3[0]!)] }),
      (err: unknown) => err instanceof AleoError && err.code === "record_pending",
    );
    assert.throws(
      () => planUsdcxTransfer(recs3, 500n),
      (err: unknown) => err instanceof AleoError && err.code === "insufficient_funds",
    );
  });
});

describe("confirmed-tx record decryption & waitForUsdcxJoinOutput", () => {
  it("decrypts the final usdcx_stablecoin.aleo/join output from multi-transition aj_join_3 and verifies owner & amount", () => {
    const sdk = makeMockSdk();
    const confirmed: AleoConfirmedTransaction = {
      transactionId: txIdFor(1),
      status: "confirmed",
      blockHeight: 14_300_005,
      transitions: [
        {
          id: "au1first",
          program: "usdcx_stablecoin.aleo",
          function: "join",
          outputs: [{ type: "record", id: "111field", value: makeCiphertext(ADDR, 30n, 1) }],
        },
        {
          id: "au1second",
          program: "usdcx_stablecoin.aleo",
          function: "join",
          outputs: [{ type: "record", id: "222field", value: makeCiphertext(ADDR, 60n, 2) }],
        },
        {
          id: "au1outer",
          program: "aj_usdcx_stablecoin_2_10.aleo",
          function: "join_3",
          outputs: [{ type: "external_record", id: "333field" }],
        },
      ],
    };

    const rec = decryptJoinedUsdcxRecord(sdk, confirmed, VIEW_KEY, {
      owner: ADDR,
      amount: 60n,
    });
    assert.equal(rec.amount, 60n);
    assert.equal(rec.owner, ADDR);
    assert.equal(rec.commitment, "222field");
    assert.equal(rec.blockHeight, 14_300_005);
    assert.equal(rec.transactionId, txIdFor(1));

    // Owner or amount mismatch fails closed
    assert.throws(
      () => decryptJoinedUsdcxRecord(sdk, confirmed, VIEW_KEY, { owner: OTHER_ADDR, amount: 60n }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_response",
    );
    assert.throws(
      () => decryptJoinedUsdcxRecord(sdk, confirmed, VIEW_KEY, { owner: ADDR, amount: 61n }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_response",
    );
    // isOwner() false fails closed
    assert.throws(
      () =>
        decryptJoinedUsdcxRecord(makeMockSdk({ wrongOwnerDecrypt: true }), confirmed, VIEW_KEY, {
          owner: ADDR,
          amount: 60n,
        }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_response",
    );

    // ViewKey.from_string throwing an error that quotes viewKey must NEVER leak viewKey in message/detail/cause
    const leakyViewKeySdk: ProvableSdkModule = {
      ...sdk,
      ViewKey: {
        from_string: (vk: string) => {
          throw new Error(`Invalid view key string: ${vk}`);
        },
      },
    };
    assert.throws(
      () => decryptJoinedUsdcxRecord(leakyViewKeySdk, confirmed, VIEW_KEY, { owner: ADDR, amount: 60n }),
      (err: unknown) => {
        if (!(err instanceof AleoError) || err.code !== "invalid_response") return false;
        const leaked = [err.message, err.detail, err.cause, err.cause instanceof Error ? err.cause.message : ""];
        return leaked.every((v) => !String(v ?? "").includes(VIEW_KEY));
      },
    );

    // RecordCiphertext.decrypt throwing an error quoting viewKey must NEVER leak viewKey in message/detail/cause
    const leakyDecryptSdk: ProvableSdkModule = {
      ...sdk,
      RecordCiphertext: {
        fromString: () => ({
          isOwner: () => true,
          decrypt: () => {
            throw new Error(`decrypt failed for ${VIEW_KEY}`);
          },
        }),
      },
    };
    assert.throws(
      () => decryptJoinedUsdcxRecord(leakyDecryptSdk, confirmed, VIEW_KEY, { owner: ADDR, amount: 60n }),
      (err: unknown) => {
        if (!(err instanceof AleoError) || err.code !== "invalid_response") return false;
        const leaked = [err.message, err.detail, err.cause, err.cause instanceof Error ? err.cause.message : ""];
        return leaked.every((v) => !String(v ?? "").includes(VIEW_KEY));
      },
    );
  });

  it("retries state-path indexing with bounded backoff and fails cleanly on timeout or rejected tx", async () => {
    const sdk = makeMockSdk();
    const txOk = txIdFor(77);
    const fx = makeLocalFixture({ statePathFailuresBeforeSuccess: 2 });
    fx.confirmedMap.set(txOk, {
      status: "accepted",
      block_height: 14_300_010,
      transaction: {
        id: txOk,
        type: "execute",
        execution: {
          transitions: [
            {
              id: "au1ok",
              program: "usdcx_stablecoin.aleo",
              function: "join",
              outputs: [{ type: "record", id: "999777field", value: makeCiphertext(ADDR, 50n, 9) }],
            },
          ],
        },
      },
    });

    const rec = await waitForUsdcxJoinOutput({
      sdk,
      rpc: fx.rpc,
      transactionId: txOk,
      viewKey: VIEW_KEY,
      expectedOwner: ADDR,
      expectedAmount: 50n,
      requireStatePath: true,
      pollIntervalMs: 5,
      statePathAttempts: 4,
      statePathBackoffMs: 5,
    });
    assert.equal(rec.amount, 50n);
    assert.equal(fx.statePathCalls.get("999777field"), 3);

    // Exhausted state-path retries -> rpc_unavailable with transactionId preserved
    const fxExhaust = makeLocalFixture({ statePathFailuresBeforeSuccess: 10 });
    fxExhaust.confirmedMap.set(txOk, fx.confirmedMap.get(txOk)!);
    await assert.rejects(
      waitForUsdcxJoinOutput({
        sdk,
        rpc: fxExhaust.rpc,
        transactionId: txOk,
        viewKey: VIEW_KEY,
        expectedOwner: ADDR,
        expectedAmount: 50n,
        requireStatePath: true,
        pollIntervalMs: 5,
        statePathAttempts: 2,
        statePathBackoffMs: 5,
      }),
      (err: unknown) =>
        err instanceof AleoError &&
        err.code === "rpc_unavailable" &&
        err.transactionId === txOk,
    );

    // Rejected join -> broadcast_failed with transactionId preserved
    const txRej = txIdFor(88);
    fx.confirmedMap.set(txRej, {
      status: "rejected",
      transaction: { id: txRej, type: "fee" },
    });
    await assert.rejects(
      waitForUsdcxJoinOutput({
        sdk,
        rpc: fx.rpc,
        transactionId: txRej,
        viewKey: VIEW_KEY,
        expectedOwner: ADDR,
        expectedAmount: 50n,
        pollIntervalMs: 5,
      }),
      (err: unknown) =>
        err instanceof AleoError &&
        err.code === "broadcast_failed" &&
        err.transactionId === txRej,
    );

    // Missing output commitment when requireStatePath is true -> invalid_response (never skips state-path wait)
    const txNoComm = txIdFor(89);
    fx.confirmedMap.set(txNoComm, {
      status: "accepted",
      block_height: 14_300_011,
      transaction: {
        id: txNoComm,
        type: "execute",
        execution: {
          transitions: [
            {
              id: "au1nocomm",
              program: "usdcx_stablecoin.aleo",
              function: "join",
              outputs: [{ type: "record", value: makeCiphertext(ADDR, 50n, 10) }],
            },
          ],
        },
      },
    });
    await assert.rejects(
      waitForUsdcxJoinOutput({
        sdk,
        rpc: fx.rpc,
        transactionId: txNoComm,
        viewKey: VIEW_KEY,
        expectedOwner: ADDR,
        expectedAmount: 50n,
        requireStatePath: true,
        pollIntervalMs: 5,
      }),
      (err: unknown) =>
        err instanceof AleoError &&
        err.code === "invalid_response" &&
        err.transactionId === txNoComm,
    );

    // AbortSignal cancels mid-poll immediately
    const ac = new AbortController();
    const txPending = txIdFor(90);
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      waitForUsdcxJoinOutput({
        sdk,
        rpc: fx.rpc,
        transactionId: txPending,
        viewKey: VIEW_KEY,
        expectedOwner: ADDR,
        expectedAmount: 50n,
        signal: ac.signal,
        pollIntervalMs: 500,
        timeoutMs: 10_000,
      }),
      (err: unknown) => err instanceof AleoError && err.code === "cancelled",
    );
  });
});

describe("executeUsdcxTransfer & consolidateUsdcxRecords", () => {
  it("holds setup while confirming and treats speculative transfer preparation as optional", async () => {
    const fx = makeLocalFixture();
    let holds = 0;
    const events: string[] = [];
    fx.prover.keep = () => {
      holds++;
      return () => { holds--; };
    };
    fx.prover.prepare = async (circuit) => {
      events.push(circuit === "inclusion" ? circuit : circuit.function);
      throw new Error("cold prover");
    };
    const result = await executeUsdcxTransfer({
      sdk: makeMockSdk(), rpc: fx.rpc, account: TEST_ACCOUNT, mode: "private", recipient: RECIPIENT,
      amount: 30n, autoConsolidate: true,
      records: [makeRecord(0, 10n), makeRecord(1, 10n), makeRecord(2, 10n)],
      local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
      onJoinStep: {
        onSubmitted: () => { assert.equal(holds, 1); events.push("submitted"); },
        onConfirmed: () => { assert.equal(holds, 1); events.push("confirmed"); },
      },
    });
    assert.equal(result.joinTransactionIds?.length, 2);
    assert.equal(holds, 0);
    assert.deepEqual(events, ["submitted", "confirmed", "submitted", "transfer_private", "confirmed"]);
    assert.equal(fx.broadcasted.length, 3);
  });

  it("automatically runs multi-round local bare joins (3 records -> 2 joins + 1 transfer) with per-step hooks and zero scanner rescan", async () => {
    const sdk = makeMockSdk();
    const fx = makeLocalFixture();
    const records = [makeRecord(0, 40n), makeRecord(1, 35n), makeRecord(2, 30n)];
    const joinEvents: string[] = [];
    const progress: UsdcxTransferProgress[] = [];
    const finalSubmissions: Array<{ transactionId?: string }> = [];

    const res = await executeUsdcxTransfer({
      sdk,
      rpc: fx.rpc,
      account: TEST_ACCOUNT,
      mode: "private",
      recipient: RECIPIENT,
      amount: 100n,
      autoConsolidate: true,
      records,
      local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
      confirmPollIntervalMs: 5,
      statePathBackoffMs: 5,
      beforeSubmit: (s) => void finalSubmissions.push(s),
      onProgress: (p) => {
        progress.push(p);
        if (p.stage === "confirming") {
          // A UI progress callback throwing after broadcast must never fail an already-sent join.
          throw new Error("UI progress listener crashed");
        }
      },
      onJoinStep: {
        beforeSubmit: (info) => {
          assert.ok(info.transactionId);
          assert.ok(info.signed && info.signed.includes(info.transactionId));
          joinEvents.push(`before:${info.step.index}/${info.step.total}:${info.combinedAmount}`);
        },
        onSubmitted: (info) => {
          joinEvents.push(`sub:${info.step.index}/${info.step.total}:${info.transactionId}`);
        },
        onConfirmed: (info) => {
          joinEvents.push(`conf:${info.step.index}/${info.step.total}:${info.record.amount}`);
        },
      },
    });

    assert.equal(res.amount, 100n);
    assert.equal(res.joinTransactionIds?.length, 2);
    assert.equal(fx.broadcasted.length, 3);
    assert.deepEqual(
      fx.authorizedCalls.map((c) => `${c.program}/${c.function}`),
      [
        "usdcx_stablecoin.aleo/join",
        "usdcx_stablecoin.aleo/join",
        "usdcx_stablecoin.aleo/transfer_private",
      ],
    );
    assert.equal(finalSubmissions.length, 1);
    assert.equal(finalSubmissions[0]?.transactionId, res.transactionId);
    assert.equal(joinEvents.length, 6);
    assert.equal(joinEvents[0], "before:1/3:75");
    assert.equal(joinEvents[2], "conf:1/3:75");
    assert.equal(joinEvents[3], "before:2/3:105");
    assert.equal(joinEvents[5], "conf:2/3:105");
    assert.ok(progress.some((p) => p.stage === "confirming" && p.step?.kind === "consolidate"));
    assert.ok(progress.some((p) => p.stage === "submitted" && p.step?.kind === "transfer"));
  });

  it("uses aj_usdcx_stablecoin_2_10.aleo/join_N on Provable remote prover (single batch for 4 records, multi-round for 12)", async () => {
    // 1. 4 records -> single join_4 + transfer_private
    {
      const calls: Array<{ programName: string; functionName: string; inputs: string[] }> = [];
      const sdk = makeMockSdk({
        onProvingRequest: (r) => calls.push(r),
        submitTxIds: [txIdFor(10), txIdFor(11)],
      });
      const fx = makeLocalFixture();
      fx.confirmedMap.set(txIdFor(10), {
        status: "accepted",
        block_height: 14_300_020,
        transaction: {
          id: txIdFor(10),
          type: "execute",
          execution: {
            transitions: [
              {
                id: "au1j1",
                program: "usdcx_stablecoin.aleo",
                function: "join",
                outputs: [{ type: "record", id: "101field", value: makeCiphertext(ADDR, 120n, 42) }],
              },
              {
                id: "au1outer",
                program: "aj_usdcx_stablecoin_2_10.aleo",
                function: "join_4",
                outputs: [{ type: "external_record", id: "102field" }],
              },
            ],
          },
        },
      });
      const records = [makeRecord(0, 30n), makeRecord(1, 30n), makeRecord(2, 30n), makeRecord(3, 30n)];
      const res = await executeUsdcxTransfer({
        sdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 110n,
        autoConsolidate: true,
        records,
        confirmPollIntervalMs: 5,
      });
      assert.deepEqual(res.joinTransactionIds, [txIdFor(10)]);
      assert.equal(res.transactionId, txIdFor(11));
      assert.deepEqual(
        calls.map((c) => `${c.programName}/${c.functionName}(${c.inputs.length})`),
        ["aj_usdcx_stablecoin_2_10.aleo/join_4(4)", "usdcx_stablecoin.aleo/transfer_private(4)"],
      );
    }

    // 2. 12 records -> join_5, join_5, join_4, then unshield
    {
      const calls: Array<{ programName: string; functionName: string; inputs: string[] }> = [];
      const ids = [txIdFor(20), txIdFor(21), txIdFor(22), txIdFor(23)];
      const sdk = makeMockSdk({ onProvingRequest: (r) => calls.push(r), submitTxIds: ids });
      const fx = makeLocalFixture();
      const setConf = (id: string, amount: bigint, nonce: number) =>
        fx.confirmedMap.set(id, {
          status: "accepted",
          block_height: 14_300_021,
          transaction: {
            id,
            type: "execute",
            execution: {
              transitions: [
                {
                  id: `au1${nonce}`,
                  program: "usdcx_stablecoin.aleo",
                  function: "join",
                  outputs: [
                    { type: "record", id: `${nonce}field`, value: makeCiphertext(ADDR, amount, nonce) },
                  ],
                },
              ],
            },
          },
        });
      setConf(ids[0]!, 50n, 1);
      setConf(ids[1]!, 50n, 2);
      setConf(ids[2]!, 120n, 3);
      const records = Array.from({ length: 12 }, (_, i) => makeRecord(i, 10n));
      const res = await executeUsdcxTransfer({
        sdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "unshield",
        recipient: RECIPIENT,
        amount: 115n,
        autoConsolidate: true,
        records,
        confirmPollIntervalMs: 5,
      });
      assert.deepEqual(res.joinTransactionIds, ids.slice(0, 3));
      assert.equal(res.transactionId, ids[3]);
      assert.deepEqual(calls[0]!.inputs, records.slice(0, 5).map((r) => r.recordPlaintext));
      assert.deepEqual(calls[1]!.inputs, records.slice(5, 10).map((r) => r.recordPlaintext));
      assert.deepEqual(calls[2]!.inputs.slice(2), records.slice(10).map((r) => r.recordPlaintext));
      assert.deepEqual(
        calls.map((c) => `${c.programName}/${c.functionName}`),
        [
          "aj_usdcx_stablecoin_2_10.aleo/join_5",
          "aj_usdcx_stablecoin_2_10.aleo/join_5",
          "aj_usdcx_stablecoin_2_10.aleo/join_4",
          "usdcx_stablecoin.aleo/transfer_private_to_public",
        ],
      );
    }
  });

  it("preserves legacy record_fragmented error by default (autoConsolidate opt-in) and when autoConsolidate is false", async () => {
    const sdk = makeMockSdk();
    const fx = makeLocalFixture();
    const records = [makeRecord(0, 40n), makeRecord(1, 40n)];
    // Default (autoConsolidate omitted) must throw record_fragmented and broadcast nothing!
    await assert.rejects(
      executeUsdcxTransfer({
        sdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 70n,
        records,
        local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
      }),
      (err: unknown) => err instanceof AleoError && err.code === "record_fragmented",
    );
    assert.equal(fx.broadcasted.length, 0);

    // Explicit autoConsolidate: false also throws record_fragmented
    await assert.rejects(
      executeUsdcxTransfer({
        sdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 70n,
        records,
        autoConsolidate: false,
        local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
      }),
      (err: unknown) => err instanceof AleoError && err.code === "record_fragmented",
    );
    assert.equal(fx.broadcasted.length, 0);

    // Wallet wrapper defaults to autoConsolidate: false as well
    const wallet = createAleoWallet({
      network: ALEO_MAINNET,
      fetch: fx.rpc.fetchFn,
      loadSdk: async () => sdk,
      getMnemonic: async () => "abandon ".repeat(11) + "about",
    });
    await assert.rejects(
      wallet.transferUsdcx({
        mode: "private",
        recipient: RECIPIENT,
        amount: 70n,
        records,
        local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
      }),
      (err: unknown) => err instanceof AleoError && err.code === "record_fragmented",
    );
    assert.equal(fx.broadcasted.length, 0);
  });

  it("checks total self-paid ALEO fee up front before broadcasting any join (local self-paid and delegated without FeeMaster)", async () => {
    const sdk = makeMockSdk();
    // Local self-paid: 2 joins (~5_000) + 1 transfer_private (~5_000) = ~10_000 needed; only 4_000 available!
    const fx = makeLocalFixture({ publicCredits: 4_000n });
    const records = [makeRecord(0, 40n), makeRecord(1, 35n), makeRecord(2, 30n)];
    await assert.rejects(
      executeUsdcxTransfer({
        sdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 100n,
        autoConsolidate: true,
        records,
        local: { prover: fx.prover, feePayer: { kind: "self" }, programs: fx.pins },
        confirmPollIntervalMs: 5,
      }),
      (err: unknown) => err instanceof AleoError && err.code === "insufficient_fee_balance",
    );
    assert.equal(fx.broadcasted.length, 0);
    assert.equal(fx.authorizedCalls.length, 0);

    // Delegated without FeeMaster: reserve join_6 + join_5 + transfer before broadcasting anything.
    const calls: Array<{ programName: string; functionName: string; inputs: string[] }> = [];
    const sdkDelegated = makeMockSdk({ onProvingRequest: (r) => calls.push(r) });
    const fxDelegatedPoor = makeLocalFixture({ publicCredits: 10_000n });
    const recs10 = Array.from({ length: 10 }, (_, i) => makeRecord(i, 10n));
    await assert.rejects(
      executeUsdcxTransfer({
        sdk: sdkDelegated,
        rpc: fxDelegatedPoor.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 95n,
        autoConsolidate: true,
        useFeeMaster: false,
        records: recs10,
        confirmPollIntervalMs: 5,
        confirmTimeoutMs: 25,
      }),
      (err: unknown) => err instanceof AleoError && err.code === "insufficient_fee_balance",
    );
    assert.equal(calls.length, 0);
  });

  it("stops cleanly before beforeSubmit / final recipient transfer when maySubmit becomes false (local and delegated)", async () => {
    const sdk = makeMockSdk();
    const fx = makeLocalFixture();
    const records = [makeRecord(0, 50n), makeRecord(1, 50n)];
    let allowed = true;
    const submittedJoins: string[] = [];
    let finalBeforeSubmitCalled = false;
    let selectedFinalRecord = false;

    await assert.rejects(
      executeUsdcxTransfer({
        sdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 90n,
        autoConsolidate: true,
        records,
        local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
        maySubmit: () => allowed,
        onRecordSelected: () => {
          selectedFinalRecord = true;
        },
        confirmPollIntervalMs: 5,
        statePathBackoffMs: 5,
        onJoinStep: {
          onSubmitted: ({ transactionId }) => {
            submittedJoins.push(transactionId);
          },
          onConfirmed: () => {
            // Simulate wallet lock right after join confirms, before final send starts!
            allowed = false;
          },
        },
        beforeSubmit: () => {
          finalBeforeSubmitCalled = true;
        },
      }),
      (err: unknown) => err instanceof AleoError && err.code === "cancelled",
    );

    // Join was recorded, and final recipient transfer NEVER ran (not even record selection / freezelist proof)!
    assert.equal(submittedJoins.length, 1);
    assert.equal(selectedFinalRecord, false);
    assert.equal(finalBeforeSubmitCalled, false);
    assert.equal(fx.broadcasted.length, 1);
    assert.deepEqual(
      fx.authorizedCalls.map((c) => c.function),
      ["join"],
    );

    // Delegated proving: if wallet locks DURING provingRequest, beforeSubmit MUST NOT fire (no phantom journal entry)
    let delegatedAllowed = true;
    let joinBeforeSubmitCalls = 0;
    let delegatedSubmits = 0;
    const lockDuringProveSdk = makeMockSdk({
      onProvingRequest: () => {
        delegatedAllowed = false;
      },
      submitTxIds: [txIdFor(60)],
    });
    const baseClient = lockDuringProveSdk.AleoNetworkClient;
    lockDuringProveSdk.AleoNetworkClient = class extends baseClient {
      override async submitProvingRequestSafe(args: unknown) {
        delegatedSubmits += 1;
        return super.submitProvingRequestSafe(args);
      }
    };
    await assert.rejects(
      executeUsdcxTransfer({
        sdk: lockDuringProveSdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 90n,
        autoConsolidate: true,
        records,
        maySubmit: () => delegatedAllowed,
        onJoinStep: {
          beforeSubmit: () => {
            joinBeforeSubmitCalls += 1;
          },
        },
      }),
      (err: unknown) => err instanceof AleoError && err.code === "cancelled",
    );
    assert.equal(joinBeforeSubmitCalls, 0, "beforeSubmit must not fire after wallet locks during provingRequest");
    assert.equal(delegatedSubmits, 0, "submitProvingRequestSafe must not run after wallet locks");
  });

  it("rejects mismatched decrypted output owner/amount during consolidation before sending to recipient", async () => {
    const sdk = makeMockSdk();
    const fx = makeLocalFixture({ corruptOutputAmount: 999n });
    const records = [makeRecord(0, 50n), makeRecord(1, 50n)];

    await assert.rejects(
      executeUsdcxTransfer({
        sdk,
        rpc: fx.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 90n,
        autoConsolidate: true,
        records,
        local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
        confirmPollIntervalMs: 5,
        statePathBackoffMs: 5,
      }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_response",
    );
    assert.equal(fx.broadcasted.length, 1);
  });

  it("consolidateUsdcxRecords and wallet.consolidateUsdcxRecords consolidate up to maxRecords down to 1", async () => {
    const sdk = makeMockSdk();
    const fx = makeLocalFixture({ publicCredits: 50_000n });
    const records = [makeRecord(0, 40n), makeRecord(1, 30n), makeRecord(2, 20n), makeRecord(3, 10n)];

    const result = await consolidateUsdcxRecords({
      sdk,
      rpc: fx.rpc,
      account: TEST_ACCOUNT,
      records,
      maxRecords: 3,
      local: { prover: fx.prover, feePayer: { kind: "self" }, programs: fx.pins },
      confirmPollIntervalMs: 5,
      statePathBackoffMs: 5,
    });
    assert.equal(result.recordsJoined, 3);
    assert.equal(result.combinedAmount, 90n);
    assert.equal(result.transactionIds.length, 2);
    assert.equal(result.record.amount, 90n);

    // Wallet wrapper works identically
    const wallet = createAleoWallet({
      network: ALEO_MAINNET,
      fetch: fx.rpc.fetchFn,
      loadSdk: async () => sdk,
      getMnemonic: async () => "abandon ".repeat(11) + "about",
    });
    const wRes = await wallet.consolidateUsdcxRecords({
      records: [makeRecord(10, 25n), makeRecord(11, 35n)],
      local: { prover: fx.prover, feePayer: fx.sponsorFeePayer, programs: fx.pins },
      confirmPollIntervalMs: 5,
      statePathBackoffMs: 5,
    });
    assert.equal(wRes.recordsJoined, 2);
    assert.equal(wRes.combinedAmount, 60n);
    assert.equal(wRes.transactionIds.length, 1);

    // 0-join transfer leaves joinTransactionIds undefined and omits step on progress
    const progress0: UsdcxTransferProgress[] = [];
    const fx0 = makeLocalFixture();
    const r0 = await executeUsdcxTransfer({
      sdk,
      rpc: fx0.rpc,
      account: TEST_ACCOUNT,
      mode: "private",
      recipient: RECIPIENT,
      amount: 50n,
      records: [makeRecord(0, 60n), makeRecord(1, 30n)],
      local: { prover: fx0.prover, feePayer: fx0.sponsorFeePayer, programs: fx0.pins },
      onProgress: (p) => progress0.push(p),
    });
    assert.equal(r0.joinTransactionIds, undefined);
    assert.equal(fx0.broadcasted.length, 1);
    assert.ok(progress0.every((p) => p.step === undefined));

    // onJoinStep.beforeSubmit rejecting aborts before broadcasting anything
    const fxAbort = makeLocalFixture();
    await assert.rejects(
      executeUsdcxTransfer({
        sdk,
        rpc: fxAbort.rpc,
        account: TEST_ACCOUNT,
        mode: "private",
        recipient: RECIPIENT,
        amount: 70n,
        autoConsolidate: true,
        records: [makeRecord(0, 40n), makeRecord(1, 40n)],
        local: { prover: fxAbort.prover, feePayer: fxAbort.sponsorFeePayer, programs: fxAbort.pins },
        onJoinStep: {
          beforeSubmit: () => {
            throw new Error("journal unavailable");
          },
        },
      }),
      /journal unavailable/,
    );
    assert.equal(fxAbort.broadcasted.length, 0);

    // consolidateUsdcxRecords rejects duplicate records (cannot self-join)
    const dupRec = makeRecord(40, 50n);
    await assert.rejects(
      consolidateUsdcxRecords({
        sdk,
        rpc: fx0.rpc,
        account: TEST_ACCOUNT,
        records: [dupRec, { ...dupRec }],
      }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_amount",
    );

    // consolidateUsdcxRecords rejects local maxBatchSize > 2 unless autojoin program is pinned
    await assert.rejects(
      consolidateUsdcxRecords({
        sdk,
        rpc: fx0.rpc,
        account: TEST_ACCOUNT,
        records: [makeRecord(41, 10n), makeRecord(42, 10n), makeRecord(43, 10n)],
        maxBatchSize: 3,
        local: { prover: fx0.prover, feePayer: fx0.sponsorFeePayer, programs: fx0.pins },
      }),
      (err: unknown) => err instanceof AleoError && err.code === "invalid_configuration",
    );

    // consolidateUsdcxRecords distinguishes record_pending when excluded records drop usable below 2
    await assert.rejects(
      consolidateUsdcxRecords({
        sdk,
        rpc: fx0.rpc,
        account: TEST_ACCOUNT,
        records: [makeRecord(20, 40n), makeRecord(21, 30n)],
        excludeRecordKeys: [usdcxRecordKey(makeRecord(20, 40n))],
      }),
      (err: unknown) => err instanceof AleoError && err.code === "record_pending",
    );

    // consolidateUsdcxRecords self-paid up-front fee check fails before first join
    // (3 records = 2 joins -> ~5_000 needed; 3_000 would cover join 1 in local.ts, so only the up-front check catches it!)
    const fxPoor = makeLocalFixture({ publicCredits: 3_000n });
    await assert.rejects(
      consolidateUsdcxRecords({
        sdk,
        rpc: fxPoor.rpc,
        account: TEST_ACCOUNT,
        records: [makeRecord(30, 40n), makeRecord(31, 30n), makeRecord(32, 20n)],
        local: { prover: fxPoor.prover, feePayer: { kind: "self" }, programs: fxPoor.pins },
      }),
      (err: unknown) => err instanceof AleoError && err.code === "insufficient_fee_balance",
    );
    assert.equal(fxPoor.broadcasted.length, 0);
    assert.equal(fxPoor.authorizedCalls.length, 0);
  });
});

describe("private USDCx Circle withdrawals", () => {
  const recipient = "0x00112233445566778899aabbccddeeff01020304";
  const encoded = `[${[...Array(12).fill(0), 0, 17, 34, 51, 68, 85, 102, 119, 136, 153, 170, 187, 204, 221, 238, 255, 1, 2, 3, 4].map(n => `${n}u8`).join(", ")}]`;
  const error = (code: string) => (err: unknown) => err instanceof AleoError && err.code === code;
  const request = (fx: ReturnType<typeof makeLocalFixture>) => ({
    sdk: makeMockSdk(), rpc: fx.rpc, account: TEST_ACCOUNT, amount: 7_000_000n, recipient,
    destination: "ethereum" as const, local: { prover: fx.prover, programs: fx.pins, feePayer: fx.sponsorFeePayer },
    records: [makeRecord(0, 4_000_000n), makeRecord(1, 6_000_000n)], autoConsolidate: true,
  });

  it("left-pads 20 unmodified bytes and rejects zero, malformed and mistyped mixed-case addresses", () => {
    assert.equal(encodeUsdcxWithdrawalRecipient(recipient), encoded);
    const valid = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    assert.equal(encodeUsdcxWithdrawalRecipient(valid), encodeUsdcxWithdrawalRecipient(valid.toLowerCase()));
    for (const invalid of [valid.replace("5a", "5A"), `0x${"0".repeat(40)}`, recipient + "00", recipient.slice(2),
      recipient.slice(0, -1), recipient + " ", recipient.replace("1", "g"), "[0u8]", RECIPIENT]) {
      assert.throws(() => encodeUsdcxWithdrawalRecipient(invalid), error("invalid_evm_address"));
    }
  });

  it("reads live limits, distinguishes the mint and burn pause bits and validates the RPC shape", async () => {
    assert.deepEqual(await getUsdcxWithdrawalLimits(makeLocalFixture().rpc), {
      minimum: 2_000_000n, maximum: 10_000_000_000_000n, paused: false,
    });
    const burnMappings = { minimum_burn_amount: "5u128", maximum_burn_amount: "10u128", bridge_pause: "[true, false]" };
    const fx = makeLocalFixture({ burnMappings });
    assert.deepEqual(await getUsdcxWithdrawalLimits(fx.rpc), { minimum: 5n, maximum: 10n, paused: false });
    burnMappings.bridge_pause = "[false,true]";
    assert.equal((await getUsdcxWithdrawalLimits(fx.rpc)).paused, true);
    burnMappings.bridge_pause = "false";
    await assert.rejects(getUsdcxWithdrawalLimits(fx.rpc), error("invalid_response"));
    for (const maximum_burn_amount of ["1u64", "0u128", `${1n << 128n}u128`]) {
      await assert.rejects(getUsdcxWithdrawalLimits(makeLocalFixture({ burnMappings: { maximum_burn_amount } }).rpc), error("invalid_response"));
    }
  });

  it("does not interpret a missing RPC route or malformed limits as contract defaults", async () => {
    for (const [body, status, code] of [["", 404, "rpc_unavailable"], ["", 200, "invalid_response"],
      ["{}", 200, "invalid_response"]] as const) {
      const rpc = new AleoRpcClient({ fetch: async (input) => String(input).includes("/minimum_burn_amount/")
        ? new Response(body, { status }) : Response.json(String(input).includes("/pause/") ? "false" : null) });
      await assert.rejects(getUsdcxWithdrawalLimits(rpc), error(code));
    }
  });

  it("journals a confirmed join, spends its exact output and returns only a burn submission", async () => {
    const fx = makeLocalFixture({ feePerTransfer: 19_818n });
    const events: string[] = [];
    let output: AleoUsdcxTokenRecord | undefined;
    const result = await withdrawUsdcx({ ...request(fx),
      onJoinStep: {
        beforeSubmit: ({ transactionId }) => { events.push(`join:${transactionId}`); },
        onConfirmed: ({ record }) => { output = record; events.push("confirmed"); },
      },
      onRecordSelected: (key) => { assert.equal(key, usdcxRecordKey(output!)); events.push("selected"); },
      beforeSubmit: ({ transactionId }) => { events.push(`burn:${transactionId}`); },
    });
    assert.deepEqual(events, [`join:${txIdFor(1)}`, "confirmed", "selected", `burn:${txIdFor(2)}`]);
    assert.equal(result.status, "burn_submitted");
    assert.equal(result.transactionId, txIdFor(2));
    assert.deepEqual(result.joinTransactionIds, [txIdFor(1)]);
    const burn = fx.authorizedCalls.at(-1)!;
    assert.equal(burn.program, "shielded_usdcx_wrapper.aleo");
    assert.equal(burn.function, "private_burn");
    assert.deepEqual(burn.inputs.slice(0, 4), [output!.recordPlaintext, "7000000u128", "0u32", encoded]);
    assert.match(burn.inputs[4]!, /leaf_index/);
    assert.equal(fx.broadcasted.length, 2);
  });

  it("prepares the nested transfer before the wrapper on constrained browsers only", async () => {
    for (const native of [false, true]) {
      const fx = makeLocalFixture();
      const prepared: string[] = [];
      const reclaimed: boolean[] = [];
      Object.assign(fx.prover, { native });
      fx.prover.warmUp = async (opts) => {
        reclaimed.push(!!opts?.reclaimMemory);
        return { threads: 7, gpu: false, lowMemory: true };
      };
      fx.prover.prepare = async (circuit) => {
        prepared.push(circuit === "inclusion" ? circuit : `${circuit.program}/${circuit.function}`);
      };
      await withdrawUsdcx(request(fx));
      assert.deepEqual(reclaimed, [false, !native]);
      assert.deepEqual(prepared, native ? [] : [
        "credits.aleo/fee_public", "usdcx_stablecoin.aleo/transfer_private_to_public",
        "shielded_usdcx_wrapper.aleo/private_burn", "inclusion",
      ]);
    }
  });

  it("stops before authorizing the burn if preparation is cancelled after a confirmed join", async () => {
    const fx = makeLocalFixture();
    const controller = new AbortController();
    fx.prover.warmUp = async () => ({ threads: 7, gpu: false, lowMemory: true });
    fx.prover.prepare = async () => controller.abort();
    await assert.rejects(withdrawUsdcx({ ...request(fx), signal: controller.signal }), error("cancelled"));
    assert.deepEqual(fx.authorizedCalls.map(c => c.function), ["join"]);
    assert.equal(fx.broadcasted.length, 1);
  });

  it("routes a single covering record through the wallet to Arc without joins or delegated proving", async () => {
    const fx = makeLocalFixture();
    const wallet = createAleoWallet({ fetch: fx.fetchFn, loadSdk: async () => makeMockSdk(),
      getMnemonic: async () => "abandon ".repeat(11) + "about" });
    const result = await wallet.withdrawUsdcx({ recipient, amount: 7_000_000n, destination: "arc",
      records: [makeRecord(0, 9_000_000n)], local: request(fx).local });
    assert.equal(result.destination, "arc");
    assert.equal(result.joinTransactionIds, undefined);
    assert.equal(fx.authorizedCalls.length, 1);
    assert.equal(fx.authorizedCalls[0]!.inputs[2], "26u32");
  });

  it("blocks bad destinations, stale programs, unsupported networks and unsafe plans before signing", async () => {
    const fx = makeLocalFixture();
    const opt = request(fx);
    for (const [overrides, code] of [
      [{ destination: "base" }, "invalid_withdrawal_destination"], [{ recipient: ADDR }, "invalid_evm_address"],
      [{ amount: 1n }, "withdrawal_out_of_range"], [{ amount: 0n }, "invalid_amount"],
      [{ rpc: new AleoRpcClient({ network: { name: "testnet" } }) }, "unsupported_program"],
      [{ local: undefined }, "local_proving_unavailable"], [{ local: { ...opt.local, programs: {} } }, "unsupported_program"],
      [{ local: { ...opt.local, feePayer: { kind: "self", maxFeeMicrocredits: 10_000n } } }, "fee_exceeds_limit"],
      [{ autoConsolidate: false }, "record_fragmented"], [{ excludeRecordKeys: [usdcxRecordKey(opt.records[0]!)] }, "record_pending"],
      [{ records: [makeRecord(1, 9_000_000n, OTHER_ADDR)] }, "invalid_response"],
      [{ maySubmit: () => false }, "cancelled"],
    ] as const) {
      await assert.rejects(withdrawUsdcx({ ...opt, ...overrides } as typeof opt), error(code));
    }
    const bridge = "usdcx_bridge_v2.aleo";
    const partial = { ...fx.pins, [bridge]: { ...fx.pins[bridge]!, functions: {} } };
    await assert.rejects(withdrawUsdcx({ ...opt, local: { ...opt.local, programs: partial } }), error("unsupported_program"));
    const programs = { ...fx.pins, "shielded_usdcx_wrapper.aleo": { ...fx.pins["shielded_usdcx_wrapper.aleo"]!, sha256: "00" } };
    await assert.rejects(withdrawUsdcx({ ...opt, local: { ...opt.local, programs } }), error("unsupported_program"));
    assert.equal(fx.authorizedCalls.length, 0);
    assert.equal(fx.broadcasted.length, 0);
  });

  it("rejects discrepancies in each public burn argument before journaling or broadcasting", async () => {
    for (const wrongBurnInput of [0, 1, 2]) {
      const fx = makeLocalFixture({ wrongBurnInput });
      let journaled = false;
      await assert.rejects(withdrawUsdcx({ ...request(fx), records: [makeRecord(0, 9_000_000n)],
        beforeSubmit: () => { journaled = true; } }), error("local_proving_failed"));
      assert.equal(journaled, false);
      assert.equal(fx.broadcasted.length, 0);
    }
  });

  it("does not retry a declined sponsored burn as self-paid or delegated", async () => {
    const fx = makeLocalFixture();
    const opt = request(fx);
    const feePayer = { kind: "sponsor" as const, async authorizeFee() { throw Error("declined"); } };
    await assert.rejects(withdrawUsdcx({
      ...opt, records: [makeRecord(0, 8_000_000n)], local: { ...opt.local, feePayer },
    }), error("fee_sponsor_unavailable"));
    assert.deepEqual(fx.authorizedCalls.map((call) => call.function), ["private_burn"]);
    assert.equal(fx.broadcasted.length, 0);
  });

  it("keeps the burn local if submission permission is revoked after proving", async () => {
    const fx = makeLocalFixture();
    let allowed = true;
    await assert.rejects(withdrawUsdcx({ ...request(fx), records: [makeRecord(0, 9_000_000n)],
      beforeSubmit: () => { allowed = false; }, maySubmit: () => allowed }), error("cancelled"));
    assert.equal(fx.broadcasted.length, 0);
  });

  it("budgets joins plus burn, enforces the actual fee cap and rechecks pause after confirmation", async () => {
    const poor = makeLocalFixture({ publicCredits: 21_000n });
    const paid = (fx: typeof poor) => ({ ...request(fx).local, feePayer: { kind: "self" as const } });
    await assert.rejects(withdrawUsdcx({ ...request(poor), local: paid(poor) }), error("insufficient_fee_balance"));
    assert.equal(poor.authorizedCalls.length, 0);
    const expensive = makeLocalFixture({ feePerTransfer: 20_001n });
    await assert.rejects(withdrawUsdcx({ ...request(expensive), local: paid(expensive), records: [makeRecord(0, 8_000_000n)] }), error("fee_exceeds_limit"));
    assert.equal(expensive.broadcasted.length, 0);
    const burnMappings = { pause: "false" };
    const fx = makeLocalFixture({ burnMappings });
    await assert.rejects(withdrawUsdcx({ ...request(fx), onJoinStep: { onConfirmed: () => { burnMappings.pause = "true"; } } }), error("withdrawal_paused"));
    assert.equal(fx.broadcasted.length, 1);
    assert.equal(fx.authorizedCalls.length, 1);
  });
});
