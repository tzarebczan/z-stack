import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ALEO_DEFAULT_DERIVATION_PATH,
  ALEO_MAINNET,
  ALEO_TESTNET,
  AleoError,
  AleoRecordScanner,
  AleoRpcClient,
  EMPTY_FREEZELIST_ROOT,
  buildAleoDerivationPath,
  createAleoWallet,
  deriveAleoAccountWithSdk,
  deriveAleoSeed,
  executeUsdcxTransfer,
  formatUsdcx,
  freezeAleoNetwork,
  generateFreezelistProof,
  isValidAleoAddress,
  networkEndpoint,
  parseAleoUintLiteral,
  parseUsdcx,
  parseUsdcxTokenPlaintext,
  revokeAleoScannerUuid,
  scanUsdcxBalanceWithViewKey,
  selectUsdcxRecord,
  usdcxRecordKey,
  waitForUsdcxJoinOutput,
  ALEO_PROXY_NOT_FORWARDED_HEADER,
  type AleoUsdcxTokenRecord,
  type ProvableSdkModule,
} from "../src/index";

const TEST_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const VALID_ALEO_ADDRESS =
  "aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px";
const SECOND_ALEO_ADDRESS =
  "aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc";

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function createMockSdk(overrides: Partial<ProvableSdkModule> = {}): ProvableSdkModule {
  const capturedProvingCalls: Array<Record<string, unknown>> = [];
  const capturedHosts: { programManager?: string; scanner?: string; dps?: string } = {};
  const mock: ProvableSdkModule & {
    _provingCalls?: typeof capturedProvingCalls;
    _hosts?: typeof capturedHosts;
  } = {
    Account: class {
      private pk: string;
      constructor(opts: { privateKey?: string }) {
        this.pk = opts.privateKey ?? "APrivateKey1mock";
      }
      privateKey() {
        return { to_string: () => this.pk };
      }
      viewKey() {
        return { to_string: () => "AViewKey1mockviewkey" };
      }
      address() {
        return { to_string: () => VALID_ALEO_ADDRESS };
      }
    },
    PrivateKey: {
      from_seed_unchecked(seed: Uint8Array) {
        const hex = toHex(seed);
        return { to_string: () => `APrivateKey1seed_${hex.slice(0, 16)}` };
      },
      from_string(key: string) {
        return {
          to_view_key: () => ({ to_string: () => "AViewKey1mockviewkey" }),
          to_address: () => ({ to_string: () => VALID_ALEO_ADDRESS }),
          to_string: () => key,
        };
      },
    },
    ViewKey: {
      from_string(key: string) {
        return {
          to_address: () => ({ to_string: () => VALID_ALEO_ADDRESS }),
          to_string: () => key,
        };
      },
    },
    AleoKeyProvider: class {
      useCache(_enabled: boolean) {}
    },
    ProgramManager: class {
      constructor(host?: string) {
        if (host && /\/(mainnet|testnet)\/?$/.test(host)) {
          throw new Error(`ProgramManager host must NOT include network segment: ${host}`);
        }
        capturedHosts.programManager = host;
      }
      setAccount() {}
      async provingRequest(opts: Record<string, unknown>) {
        capturedProvingCalls.push(opts);
        return { toString: () => JSON.stringify(opts) };
      }
    },
    AleoNetworkClient: class {
      constructor(host: string) {
        capturedHosts.dps = host;
      }
      async submitProvingRequestSafe() {
        return {
          ok: true as const,
          data: {
            transaction: { id: "at1mocktxid000000000000000000000000000000000000000000000000" },
            broadcast_result: { status: "Accepted" },
          },
        };
      }
    },
    RecordScanner: class {
      constructor(opts: { url: string }) {
        if (/\/(mainnet|testnet)\/?$/.test(opts.url)) {
          throw new Error(
            `The record scanning url should not include the specific network: ${opts.url}`,
          );
        }
        capturedHosts.scanner = opts.url;
      }
      async registerEncrypted() {
        return { ok: true as const, data: { uuid: "mock-uuid" } };
      }
      async revoke() {
        return { ok: true as const };
      }
      async owned() {
        return {
          ok: true as const,
          data: [
            {
              program_name: "usdcx_stablecoin.aleo",
              record_name: "Token",
              record_plaintext: `{ owner: ${VALID_ALEO_ADDRESS}.private, amount: 2500000u128.private, _nonce: 1group.public }`,
              spent: false,
              block_height: 123456,
              transaction_id: "at1rec1",
            },
          ],
        };
      }
    },
    SealanceMerkleTree: class {
      generateLeaves(_addresses: string[], _depth = 16) {
        return [0n, 0n];
      }
      convertAddressToField(address: string) {
        return address === SECOND_ALEO_ADDRESS ? 99n : 42n;
      }
      buildTree() {
        return [0n, 0n, BigInt(EMPTY_FREEZELIST_ROOT.slice(0, -5))];
      }
      getLeafIndices() {
        return [0, 1] as [number, number];
      }
      getSiblingPath(_tree: bigint[], leafIndex: number) {
        return {
          siblings: [0n, 0n, ...Array(14).fill(0n)],
          leaf_index: leafIndex,
        };
      }
      hashTwoElements() {
        return {
          toString: () => EMPTY_FREEZELIST_ROOT,
          free() {},
        };
      }
      formatMerkleProof() {
        return "[{ siblings: [0field], leaf_index: 0u32 }, { siblings: [0field], leaf_index: 1u32 }]";
      }
    },
    ...overrides,
  };
  mock._provingCalls = capturedProvingCalls;
  mock._hosts = capturedHosts;
  return mock;
}

describe("@z-stack/aleo derivation & validation", () => {
  it("builds standard SLIP-0010 derivation paths", () => {
    assert.equal(buildAleoDerivationPath(), ALEO_DEFAULT_DERIVATION_PATH);
    assert.equal(buildAleoDerivationPath(1, 2), "m/44'/683'/1'/2'");
    assert.throws(() => buildAleoDerivationPath(-1, 0), AleoError);
  });

  it("derives deterministic 32-byte BLS12-377 seeds from BIP-39 mnemonics", async () => {
    const first = await deriveAleoSeed(TEST_MNEMONIC);
    const second = await deriveAleoSeed(TEST_MNEMONIC);
    const otherAccount = await deriveAleoSeed(TEST_MNEMONIC, { accountIndex: 1 });

    assert.equal(first.seed.length, 32);
    assert.equal(first.derivationPath, ALEO_DEFAULT_DERIVATION_PATH);
    assert.equal(toHex(first.seed), toHex(second.seed));
    assert.notEqual(toHex(first.seed), toHex(otherAccount.seed));

    first.seed.fill(0);
    second.seed.fill(0);
    otherAccount.seed.fill(0);
  });

  it("rejects invalid mnemonics and unhardened paths", async () => {
    await assert.rejects(() => deriveAleoSeed("not a valid mnemonic phrase"), AleoError);
    await assert.rejects(
      () => deriveAleoSeed(TEST_MNEMONIC, { derivationPath: "m/44/683/0/0" }),
      AleoError,
    );
  });

  it("validates Aleo Bech32m checksums and USDCx formatting/parsing", () => {
    assert.equal(isValidAleoAddress(VALID_ALEO_ADDRESS), true);
    assert.equal(isValidAleoAddress(SECOND_ALEO_ADDRESS), true);
    // Flip last character — same length & charset, invalid Bech32m checksum
    const badChecksum = VALID_ALEO_ADDRESS.slice(0, -1) + "q";
    assert.equal(isValidAleoAddress(badChecksum), false);
    assert.equal(isValidAleoAddress("0x1111111111111111111111111111111111111111"), false);
    assert.equal(isValidAleoAddress("aleo1short"), false);

    assert.equal(parseUsdcx("1"), 1_000_000n);
    assert.equal(parseUsdcx("12.345678"), 12_345_678n);
    assert.throws(() => parseUsdcx("0"), AleoError);
    assert.throws(() => parseUsdcx("1.1234567"), AleoError);
    assert.throws(() => parseUsdcx("-5"), AleoError);

    assert.equal(formatUsdcx(0n), "0.00");
    assert.equal(formatUsdcx(1_500_000n), "1.50");
    assert.equal(formatUsdcx(1_234_567n), "1.234567");
  });

  it("validates network URLs and appends network segment cleanly", () => {
    const net = freezeAleoNetwork();
    assert.equal(net.name, "mainnet");
    assert.equal(networkEndpoint("https://edge.provable.com/api/v2", "mainnet"), "https://edge.provable.com/api/v2/mainnet");
    assert.equal(networkEndpoint("https://edge.provable.com/api/v2/mainnet/", "mainnet"), "https://edge.provable.com/api/v2/mainnet");
    assert.equal(networkEndpoint("https://edge.provable.com/api/v2/mainnet", "testnet"), "https://edge.provable.com/api/v2/testnet");
    assert.throws(() => freezeAleoNetwork({ rpcUrl: "http://evil.example.com" }), AleoError);
    assert.equal(freezeAleoNetwork({ rpcUrl: "http://127.0.0.1:3030" }).rpcUrl, "http://127.0.0.1:3030");
    assert.equal(ALEO_TESTNET.usdcxProgram, "test_usdcx_stablecoin.aleo");
  });
});

describe("@z-stack/aleo RPC, records & transfers", () => {
  it("parses Aleo uint literals and Token record plaintexts", () => {
    assert.equal(parseAleoUintLiteral('"1250000u128"'), 1_250_000n);
    assert.equal(parseAleoUintLiteral("500u64.private"), 500n);
    assert.equal(parseAleoUintLiteral(null), 0n);

    const parsed = parseUsdcxTokenPlaintext(
      `{ owner: ${VALID_ALEO_ADDRESS}.private, amount: 42000000u128.private, _nonce: 123group.public }`,
    );
    assert.deepEqual(parsed, { amount: 42_000_000n, owner: VALID_ALEO_ADDRESS });
  });

  it("selects the smallest covering private USDCx record and detects fragmentation", () => {
    const records: AleoUsdcxTokenRecord[] = [
      { programName: "usdcx_stablecoin.aleo", recordPlaintext: "r10", amount: 10_000_000n },
      { programName: "usdcx_stablecoin.aleo", recordPlaintext: "r3", amount: 3_000_000n },
      { programName: "usdcx_stablecoin.aleo", recordPlaintext: "r2", amount: 2_000_000n },
    ];
    assert.equal(selectUsdcxRecord(records, 2_500_000n).recordPlaintext, "r3");
    assert.throws(
      () => selectUsdcxRecord(records, 12_000_000n),
      (err: unknown) => err instanceof AleoError && err.code === "record_fragmented",
    );
    assert.throws(
      () => selectUsdcxRecord(records, 20_000_000n),
      (err: unknown) => err instanceof AleoError && err.code === "insufficient_funds",
    );
  });

  it("queries public balance and freeze-list from Provable REST API", async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/mapping/balances/")) {
        return new Response('"5000000u128"', { status: 200 });
      }
      if (url.includes("/mapping/freeze_list_root/1u8")) {
        return new Response(`"${EMPTY_FREEZELIST_ROOT}"`, { status: 200 });
      }
      if (url.includes("/compliance/freeze-list")) {
        return new Response(
          JSON.stringify(["0", "0", EMPTY_FREEZELIST_ROOT.slice(0, -5)]),
          { status: 200 },
        );
      }
      return new Response("null", { status: 404 });
    };

    const rpc = new AleoRpcClient({ network: ALEO_MAINNET, fetch: mockFetch });
    const bal = await rpc.getPublicUsdcxBalance(VALID_ALEO_ADDRESS);
    assert.equal(bal, 5_000_000n);

    const frozen = await rpc.getFrozenAddresses();
    assert.deepEqual(frozen, []);

    const tree = await rpc.getComplianceFreezeListTree();
    assert.equal(tree.length, 3);
    assert.equal(calls.length, 3);
  });

  it("executes private, shield, and public USDCx transfers with delegated proving + FeeMaster", async () => {
    const sdk = createMockSdk() as ProvableSdkModule & {
      _provingCalls?: Array<Record<string, unknown>>;
    };
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/mapping/balances/")) {
        return new Response('"10000000u128"', { status: 200 });
      }
      if (url.includes("/mapping/freeze_list_root/1u8")) {
        return new Response(`"${EMPTY_FREEZELIST_ROOT}"`, { status: 200 });
      }
      if (url.includes("/compliance/freeze-list")) {
        return new Response(
          JSON.stringify(["0", "0", EMPTY_FREEZELIST_ROOT.slice(0, -5)]),
          { status: 200 },
        );
      }
      return new Response("null", { status: 404 });
    };

    const rpc = new AleoRpcClient({ network: ALEO_MAINNET, fetch: mockFetch });
    const account = await deriveAleoAccountWithSdk(TEST_MNEMONIC, sdk);

    const privRes = await executeUsdcxTransfer({
      sdk,
      rpc,
      account,
      mode: "private",
      recipient: SECOND_ALEO_ADDRESS,
      amount: 1_500_000n,
    });
    assert.equal(privRes.mode, "private");
    assert.equal(privRes.transactionId, "at1mocktxid000000000000000000000000000000000000000000000000");

    const shieldRes = await executeUsdcxTransfer({
      sdk,
      rpc,
      account,
      mode: "shield",
      recipient: VALID_ALEO_ADDRESS,
      amount: 4_000_000n,
    });
    assert.equal(shieldRes.mode, "shield");

    assert.equal(sdk._provingCalls?.length, 2);
    assert.equal(sdk._provingCalls?.[0]?.functionName, "transfer_private");
    assert.equal(sdk._provingCalls?.[0]?.useFeeMaster, true);
    assert.equal(sdk._provingCalls?.[1]?.functionName, "transfer_public_to_private");
    // Contract checks: ProgramManager & RecordScanner get bare URLs; DPS gets /{network}.
    const hosts = (sdk as { _hosts?: { programManager?: string; scanner?: string; dps?: string } })._hosts;
    assert.equal(hosts?.programManager, "https://edge.provable.com/api/v2");
    assert.equal(hosts?.scanner, "https://edge.provable.com/api/scanner");
    assert.equal(hosts?.dps, "https://edge.provable.com/api/prove/mainnet");
  });

  it("aborts submission when beforeSubmit throws and classifies network drop as submission_unknown", async () => {
    const sdk = createMockSdk({
      AleoNetworkClient: class {
        async submitProvingRequestSafe(): Promise<never> {
          throw new Error("socket hang up");
        }
      },
    });
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/mapping/balances/")) {
        return new Response('"10000000u128"', { status: 200 });
      }
      return new Response("null", { status: 404 });
    };
    const rpc = new AleoRpcClient({ network: ALEO_MAINNET, fetch: mockFetch });
    const account = await deriveAleoAccountWithSdk(TEST_MNEMONIC, sdk);

    await assert.rejects(
      () =>
        executeUsdcxTransfer({
          sdk,
          rpc,
          account,
          mode: "public",
          recipient: SECOND_ALEO_ADDRESS,
          amount: 1_000_000n,
          beforeSubmit: () => {
            throw new AleoError("cancelled");
          },
        }),
      (err: unknown) => err instanceof AleoError && err.code === "cancelled",
    );

    await assert.rejects(
      () =>
        executeUsdcxTransfer({
          sdk,
          rpc,
          account,
          mode: "public",
          recipient: SECOND_ALEO_ADDRESS,
          amount: 1_000_000n,
        }),
      (err: unknown) => err instanceof AleoError && err.code === "submission_unknown",
    );
  });

  it("classifies SDK ok:false 500/502/504/200 as submission_unknown, 400/422 as proving_failed, and preserves txId on broadcast Failed", async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).includes("/mapping/balances/")) {
        return new Response('"10000000u128"', { status: 200 });
      }
      return new Response("null", { status: 404 });
    };
    const rpc = new AleoRpcClient({ network: ALEO_MAINNET, fetch: mockFetch });

    for (const status of [500, 502, 504, 200]) {
      const sdk = createMockSdk({
        AleoNetworkClient: class {
          async submitProvingRequestSafe() {
            return { ok: false as const, status, error: { message: `HTTP ${status}` } };
          }
        },
      });
      const account = await deriveAleoAccountWithSdk(TEST_MNEMONIC, sdk);
      await assert.rejects(
        () =>
          executeUsdcxTransfer({
            sdk,
            rpc,
            account,
            mode: "public",
            recipient: SECOND_ALEO_ADDRESS,
            amount: 1_000_000n,
          }),
        (err: unknown) => err instanceof AleoError && err.code === "submission_unknown",
      );
    }

    for (const status of [400, 422]) {
      const sdk = createMockSdk({
        AleoNetworkClient: class {
          async submitProvingRequestSafe() {
            return { ok: false as const, status, error: { message: "bad request" } };
          }
        },
      });
      const account = await deriveAleoAccountWithSdk(TEST_MNEMONIC, sdk);
      await assert.rejects(
        () =>
          executeUsdcxTransfer({
            sdk,
            rpc,
            account,
            mode: "public",
            recipient: SECOND_ALEO_ADDRESS,
            amount: 1_000_000n,
          }),
        (err: unknown) => err instanceof AleoError && err.code === "proving_failed",
      );
    }

    const failedBroadcastSdk = createMockSdk({
      AleoNetworkClient: class {
        async submitProvingRequestSafe() {
          return {
            ok: true as const,
            data: {
              transaction: { id: "at1preservedtxid0000000000000000000000000000000000000000000" },
              broadcast_result: { status: "Failed", message: "timeout" },
            },
          };
        }
      },
    });
    const acct = await deriveAleoAccountWithSdk(TEST_MNEMONIC, failedBroadcastSdk);
    await assert.rejects(
      () =>
        executeUsdcxTransfer({
          sdk: failedBroadcastSdk,
          rpc,
          account: acct,
          mode: "public",
          recipient: SECOND_ALEO_ADDRESS,
          amount: 1_000_000n,
        }),
      (err: unknown) =>
        err instanceof AleoError &&
        err.code === "submission_unknown" &&
        err.transactionId === "at1preservedtxid0000000000000000000000000000000000000000000",
    );
  });

  it("scans balance with read-only view key and revokes scanner UUID directly", async () => {
    const sdk = createMockSdk();
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/mapping/balances/")) {
        return new Response('"1000000u128"', { status: 200 });
      }
      if (url.endsWith("/mainnet/revoke")) {
        return new Response("{}", { status: 200 });
      }
      return new Response("null", { status: 404 });
    };

    const bal = await scanUsdcxBalanceWithViewKey({
      sdk,
      address: VALID_ALEO_ADDRESS,
      viewKey: "AViewKey1mockviewkey",
      fetch: mockFetch,
    });
    assert.equal(bal.publicUsdcx, 1_000_000n);
    assert.equal(bal.privateUsdcx, 2_500_000n);
    assert.equal(bal.totalUsdcx, 3_500_000n);
    assert.equal(bal.scannerUuid, "mock-uuid");

    const revoked = await revokeAleoScannerUuid({
      network: ALEO_MAINNET,
      uuid: bal.scannerUuid!,
      fetch: mockFetch,
    });
    assert.equal(revoked, true);
  });

  it("rejects frozen addresses during freezelist proof generation", () => {
    const sdk = createMockSdk({
      SealanceMerkleTree: class {
        generateLeaves() {
          return [42n, 100n];
        }
        convertAddressToField() {
          return 42n;
        }
        buildTree() {
          return [42n, 100n, BigInt(EMPTY_FREEZELIST_ROOT.slice(0, -5))];
        }
        getLeafIndices() {
          return [0, 1] as [number, number];
        }
        getSiblingPath() {
          return { siblings: [0n], leaf_index: 0 };
        }
        hashTwoElements() {
          return { toString: () => EMPTY_FREEZELIST_ROOT, free() {} };
        }
        formatMerkleProof() {
          return "";
        }
      },
    });
    assert.throws(
      () =>
        generateFreezelistProof(sdk, {
          address: VALID_ALEO_ADDRESS,
          tree: ["42", "100", EMPTY_FREEZELIST_ROOT.slice(0, -5)],
          root: EMPTY_FREEZELIST_ROOT,
        }),
      (err: unknown) => err instanceof AleoError && err.code === "frozen_address",
    );
  });

  it("wallet facade makes zero network calls on construction and combines public + private balances", async () => {
    let fetchCount = 0;
    let sdkLoads = 0;
    const mockFetch: typeof fetch = async (input) => {
      fetchCount++;
      const url = String(input);
      if (url.includes("/mapping/balances/")) {
        return new Response('"3000000u128"', { status: 200 });
      }
      return new Response("null", { status: 404 });
    };

    const wallet = createAleoWallet({
      fetch: mockFetch,
      loadSdk: async () => {
        sdkLoads++;
        return createMockSdk();
      },
      getMnemonic: async () => TEST_MNEMONIC,
    });

    assert.equal(fetchCount, 0);
    assert.equal(sdkLoads, 0);

    const balance = await wallet.getUsdcxBalance();
    assert.equal(balance.publicUsdcx, 3_000_000n);
    assert.equal(balance.privateUsdcx, 2_500_000n);
    assert.equal(balance.totalUsdcx, 5_500_000n);
    assert.equal(balance.privateScanned, true);
    assert.equal(sdkLoads, 1);
  });

  it("builds slash-delimited explorer URLs, fires onRegistered early, and validates confirmed tx responses", async () => {
    const rpc = new AleoRpcClient({
      network: ALEO_MAINNET,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/mapping/balances/")) {
          return new Response('"5000000u128"', { status: 200 });
        }
        if (url.includes("/transaction/confirmed/at1malformed")) {
          return new Response("<html>proxy error</html>", { status: 200 });
        }
        if (url.includes("/transaction/confirmed/at1unshaped")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.includes("/transaction/confirmed/at1accepted")) {
          return new Response(
            JSON.stringify({
              status: "accepted",
              block_height: 15_000_000,
              transaction: { type: "execute", id: "at1accepted" },
            }),
            { status: 200 },
          );
        }
        return new Response("null", { status: 404 });
      },
    });

    // M8: unexpected 200 text or unshaped JSON must remain pending, never confirmed.
    assert.equal((await rpc.getTransactionStatus("at1malformed")).status, "pending");
    assert.equal((await rpc.getTransactionStatus("at1unshaped")).status, "pending");
    const accepted = await rpc.getTransactionStatus("at1accepted");
    assert.equal(accepted.status, "confirmed");
    assert.equal(accepted.blockHeight, 15_000_000);

    // M7: explorer URLs keep the `/` separator after /transaction.
    const sdk = createMockSdk();
    const account = await deriveAleoAccountWithSdk(TEST_MNEMONIC, sdk);
    const res = await executeUsdcxTransfer({
      sdk,
      rpc,
      account,
      mode: "public",
      recipient: SECOND_ALEO_ADDRESS,
      amount: 1_000_000n,
    });
    assert.match(res.explorerUrl, /^https:\/\/explorer\.provable\.com\/transaction\/at1/);

    // M1: onRegistered fires immediately when scanner registration completes, even if findRecords fails.
    let registeredImmediately: string | null = null;
    const failingScannerSdk = createMockSdk({
      RecordScanner: class {
        uuid = "early-uuid-123";
        async registerEncrypted() {
          return { ok: true as const, data: { uuid: "early-uuid-123" } };
        }
        async status() {
          return { ok: true as const, data: { synced: true, percentage: 100 } };
        }
        async findRecords() {
          return { ok: false as const, error: { message: "boom" } };
        }
      },
    });
    await assert.rejects(() =>
      scanUsdcxBalanceWithViewKey({
        sdk: failingScannerSdk,
        address: VALID_ALEO_ADDRESS,
        viewKey: "AViewKey1test",
        onRegistered: (uuid) => {
          registeredImmediately = uuid;
        },
        fetch: async () => new Response('"0u128"', { status: 200 }),
      }),
    );
    assert.equal(registeredImmediately, "early-uuid-123");
  });

  it("takes only the network's word about a transaction itself", async () => {
    const statusOf = async (answer: unknown) => {
      const rpc = new AleoRpcClient({ fetch: async () => new Response(JSON.stringify(answer)) });
      return (await rpc.getTransactionStatus("at1mine")).status;
    };
    const mine = { type: "execute", id: "at1mine" };
    assert.equal(await statusOf({ status: "accepted", transaction: mine }), "confirmed");
    assert.equal(await statusOf({ status: "accepted", transaction: { ...mine, id: "at1other" } }), "pending");
    assert.equal(await statusOf({ transaction: mine }), "pending");
    assert.equal(await statusOf({ status: "rejected", transaction: mine }), "rejected");
    assert.equal(await statusOf({ status: "rejected", transaction: { type: "fee", id: "at1mine" } }), "rejected");
  });

  it("keeps unbound or malformed rejections pending even when waiting for a join", async () => {
    const transactionId = "at1mine";
    const sdk = createMockSdk();
    for (const answer of [
      { status: "rejected", transaction: { type: "fee" } },
      { status: "rejected", transaction: { type: "fee", id: "at1fee" } },
      { status: "rejected", transaction: { type: "execute", id: "at1other" } },
      { status: "rejected", transaction: { type: "fee", id: [transactionId] } },
      { status: "rejected", transaction: { id: transactionId, type: ["fee"] } },
      { status: ["rejected"], transaction: { type: "fee", id: transactionId } },
      { status: "rejected", transaction: null },
    ]) {
      const rpc = new AleoRpcClient({ fetch: async () => Response.json(answer) });
      assert.equal(await rpc.getConfirmedTransaction(transactionId), null);
      assert.deepEqual(await rpc.getTransactionStatus(transactionId), { transactionId, status: "pending" });
      await assert.rejects(
        waitForUsdcxJoinOutput({
          sdk,
          rpc,
          transactionId,
          viewKey: "AViewKey1mockviewkey",
          expectedOwner: VALID_ALEO_ADDRESS,
          expectedAmount: 50n,
          timeoutMs: 0,
        }),
        { code: "submission_unknown", transactionId },
      );
    }
  });

  it("asks again when a busy server says when, and gives up on one that never answers", async (t) => {
    let requests = 0;
    const answering = (...answers: Response[]) =>
      new AleoRpcClient({ fetch: async () => (requests++, answers.shift()!) });
    const busy = (seconds: string) => new Response("", { status: 503, headers: { "Retry-After": seconds } });
    assert.equal(await answering(busy("0"), new Response("7")).getLatestHeight(), 7);
    assert.equal(requests, 2);
    await assert.rejects(answering(busy("3600")).getLatestHeight(), { code: "rpc_unavailable" });
    assert.equal(requests, 3);

    t.mock.timers.enable({ apis: ["setTimeout"] });
    const silent = new AleoRpcClient({
      fetch: (_, init) =>
        new Promise((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    const height = silent.getLatestHeight();
    t.mock.timers.tick(30_000);
    await assert.rejects(height, { code: "rpc_unavailable" });
  });

  it("does not hand over the view key again once scanning was stopped, and retries a failed registration", async () => {
    let registrations = 0;
    let fails = true;
    const stop = new AbortController();
    const sdk = createMockSdk({
      RecordScanner: class {
        uuid = "uuid";
        async registerEncrypted() {
          registrations++;
          if (fails) throw new Error("offline");
          return { ok: true as const, data: { uuid: "uuid" } };
        }
        async status() {
          stop.abort();
          return { ok: false as const, status: 422, error: { message: "unknown registration" } };
        }
        async findRecords() {
          return { ok: true as const, data: [] };
        }
      },
    });
    const scanner = new AleoRecordScanner({ sdk, viewKey: "AViewKey1test", network: ALEO_MAINNET });
    await assert.rejects(scanner.waitForSync());
    fails = false;
    await assert.rejects(scanner.waitForSync({ signal: stop.signal }), { code: "cancelled" });
    assert.equal(registrations, 2);
  });

  it("revokes a registration that was still under way, and does not repeat it", async () => {
    let registrations = 0;
    let revocations = 0;
    let finish = () => {};
    const sdk = createMockSdk({
      RecordScanner: class {
        uuid = "uuid";
        async registerEncrypted() {
          registrations++;
          await new Promise<void>((resolve) => (finish = resolve));
          return { ok: true as const, data: { uuid: "uuid" } };
        }
        async revoke() {
          revocations++;
          return { ok: true as const };
        }
      },
    });
    const registered: string[] = [];
    const scanner = new AleoRecordScanner({
      sdk,
      viewKey: "AViewKey1test",
      network: ALEO_MAINNET,
      onRegistered: (uuid) => registered.push(uuid),
    });
    const scan = scanner.findUnspentRecords("usdcx_stablecoin.aleo", "Token", { waitForSync: true });
    await scanner.revoke();
    finish();
    await assert.rejects(scan, { code: "cancelled" });
    assert.deepEqual([registrations, revocations, registered], [1, 2, []]);
  });

  it("classifies a failed submission from the prove POSTs that were actually sent", async () => {
    const rpc = new AleoRpcClient({
      network: ALEO_MAINNET,
      fetch: async (input) =>
        String(input).includes("/mapping/balances/")
          ? new Response('"10000000u128"', { status: 200 })
          : new Response("null", { status: 404 }),
    });
    // Mirrors @provablehq/sdk: fetch /pubkey, POST, retry on 500/503, report only the last result.
    const retryingSdk = () =>
      createMockSdk({
        AleoNetworkClient: class {
          headers = { "X-Aleo-SDK-Version": "test" };
          private transport: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
          constructor(
            _host: string,
            options?: { transport?: (i: RequestInfo | URL, n?: RequestInit) => Promise<Response> },
          ) {
            this.transport = options?.transport ?? fetch;
          }
          async submitProvingRequestSafe(opts: { url?: string }) {
            let last: { ok: false; status: number; error: { message: string } } | null = null;
            try {
              for (let attempt = 0; attempt < 5; attempt++) {
                const pubkey = await this.transport(`${opts.url}/pubkey`, { method: "GET" });
                if (!pubkey.ok) {
                  last = { ok: false, status: pubkey.status, error: { message: "pubkey" } };
                  if (pubkey.status >= 500) continue;
                  return last;
                }
                const res = await this.transport(`${opts.url}/prove/request`, { method: "POST" });
                if (res.status === 200) {
                  return {
                    ok: true as const,
                    data: { transaction_id: "at1ok", broadcast_result: { status: "Accepted" } },
                  };
                }
                last = { ok: false, status: res.status, error: { message: `HTTP ${res.status}` } };
                if (res.status !== 500 && res.status !== 503) return last;
              }
            } catch (error) {
              return { ok: false as const, status: 500, error: { message: String(error) } };
            }
            return last!;
          }
        },
      });
    const run = async (
      proverFetch: typeof fetch,
      { signal, maySubmit }: { signal?: AbortSignal; maySubmit?: () => boolean } = {},
    ) => {
      const sdk = retryingSdk();
      const account = await deriveAleoAccountWithSdk(TEST_MNEMONIC, sdk);
      try {
        await executeUsdcxTransfer({
          sdk,
          rpc,
          account,
          mode: "public",
          recipient: SECOND_ALEO_ADDRESS,
          amount: 1_000_000n,
          proverFetch,
          signal,
          maySubmit,
        });
        return "ok";
      } catch (error) {
        return error instanceof AleoError ? error.code : "other";
      }
    };
    const scripted = (
      posts: Array<Response | Error | (() => Response)>,
      pubkey: () => Response | Error,
    ) => {
      const seenHeaders: string[] = [];
      const fn: typeof fetch = async (input, init) => {
        seenHeaders.push(new Headers(init?.headers).get("X-Aleo-SDK-Version") ?? "");
        const answer = String(input).endsWith("/pubkey") ? pubkey : posts.shift()!;
        const next = typeof answer === "function" ? answer() : answer;
        if (next instanceof Error) throw next;
        return next;
      };
      return { fn, seenHeaders };
    };
    const okKey = () => new Response("{}", { status: 200 });
    const status = (code: number, headers?: Record<string, string>) =>
      new Response("{}", { status: code, headers });

    // A first POST that failed with 500 may have been broadcast: a later 4xx proves nothing.
    assert.equal(await run(scripted([status(500), status(400)], okKey).fn), "submission_unknown");
    assert.equal(await run(scripted([status(503), status(422)], okKey).fn), "submission_unknown");
    // Exactly one POST, answered by the prover with a definite rejection.
    assert.equal(await run(scripted([status(400)], okKey).fn), "proving_failed");
    // Nothing reached the prover: offline, pubkey failure, or the proxy answered itself.
    assert.equal(await run(scripted([], () => new TypeError("offline")).fn), "not_submitted");
    assert.equal(await run(scripted([], () => status(429)).fn), "not_submitted");
    assert.equal(
      await run(scripted([status(429, { [ALEO_PROXY_NOT_FORWARDED_HEADER]: "1" })], okKey).fn),
      "not_submitted",
    );
    // A 429 that came from the prover itself, or a dropped connection, stays unknown.
    assert.equal(await run(scripted([status(429)], okKey).fn), "submission_unknown");
    assert.equal(await run(scripted([new TypeError("reset")], okKey).fn), "submission_unknown");
    // The SDK's own identification headers survive the custom transport.
    const happy = scripted([status(200)], okKey);
    assert.equal(await run(happy.fn), "ok");
    assert.ok(happy.seenHeaders.every((value) => value === "test"));

    // The wallet locks while the prover's key is fetched, so nothing may be posted any more.
    let locked = false;
    const lock = () => {
      locked = true;
      return okKey();
    };
    const unlocked = { maySubmit: () => !locked };
    const unsent = [status(200)];
    assert.equal(await run(scripted(unsent, lock).fn, unlocked), "cancelled");
    assert.equal(unsent.length, 1);
    const stop = new AbortController();
    const abort = () => {
      stop.abort();
      return okKey();
    };
    assert.equal(await run(scripted(unsent, abort).fn, { signal: stop.signal }), "cancelled");
    assert.equal(unsent.length, 1);
    // It stays cancelled, even if submitting were allowed again a moment later.
    let asked = 0;
    const once = { maySubmit: () => ++asked !== 1 };
    assert.equal(await run(scripted(unsent, okKey).fn, once), "cancelled");
    assert.equal(unsent.length, 1);
    // Asking may abort the signal, which counts at once.
    const late = new AbortController();
    const aborting = {
      signal: late.signal,
      maySubmit: () => {
        late.abort();
        return true;
      },
    };
    let fetched = 0;
    const seenKey = () => {
      fetched += 1;
      return okKey();
    };
    assert.equal(await run(scripted(unsent, seenKey).fn, aborting), "cancelled");
    assert.deepEqual([fetched, unsent.length], [0, 1]);
    // It locks before a retry: not even a key is fetched any more, but the first attempt may have been broadcast.
    locked = false;
    let keys = 0;
    const countedKey = () => {
      keys += 1;
      return okKey();
    };
    const lockingFailure = () => {
      locked = true;
      return status(500);
    };
    const retry = [lockingFailure, status(200)];
    assert.equal(await run(scripted(retry, countedKey).fn, unlocked), "submission_unknown");
    assert.equal(retry.length, 1);
    assert.equal(keys, 1);
  });

  it("never reselects a private record that an unconfirmed transfer already spent", async () => {
    const record = (amount: bigint, nonce: number): AleoUsdcxTokenRecord => ({
      programName: "usdcx_stablecoin.aleo",
      recordPlaintext: `{ owner: ${VALID_ALEO_ADDRESS}.private, amount: ${amount}u128.private, _nonce: ${nonce}group.public }`,
      amount,
    });
    const big = record(5_000_000n, 1);
    const small = record(2_000_000n, 2);
    assert.notEqual(usdcxRecordKey(big), usdcxRecordKey(small));
    assert.equal(usdcxRecordKey({ ...big, commitment: "123field" }), "c:123field");

    const sdk = createMockSdk();
    const rpc = new AleoRpcClient({
      network: ALEO_MAINNET,
      fetch: async (input) => {
        const url = String(input);
        if (url.includes("/mapping/freeze_list_root/1u8"))
          return new Response(`"${EMPTY_FREEZELIST_ROOT}"`, { status: 200 });
        if (url.includes("/compliance/freeze-list"))
          return new Response(JSON.stringify(["0", "0", EMPTY_FREEZELIST_ROOT.slice(0, -5)]), {
            status: 200,
          });
        return new Response("null", { status: 404 });
      },
    });
    const account = await deriveAleoAccountWithSdk(TEST_MNEMONIC, sdk);
    const send = (amount: bigint, excludeRecordKeys: string[], onRecordSelected?: (k: string) => void) =>
      executeUsdcxTransfer({
        sdk,
        rpc,
        account,
        mode: "private",
        recipient: SECOND_ALEO_ADDRESS,
        amount,
        records: [big, small],
        excludeRecordKeys,
        onRecordSelected,
      });

    let selected = "";
    await send(1_000_000n, [usdcxRecordKey(small)], (key) => {
      selected = key;
    });
    assert.equal(selected, usdcxRecordKey(big));
    // The only record large enough is in flight: wait, do not consolidate.
    await assert.rejects(
      () => send(4_000_000n, [usdcxRecordKey(big)]),
      (err: unknown) => err instanceof AleoError && err.code === "record_pending",
    );
    // Genuinely unaffordable amounts keep their original error.
    await assert.rejects(
      () => send(9_000_000n, [usdcxRecordKey(big)]),
      (err: unknown) => err instanceof AleoError && err.code === "insufficient_funds",
    );
  });

  it("reports the public balance even when the private scan fails, and retries throttled reads", async () => {
    let publicSeen: bigint | null = null;
    let balanceCalls = 0;
    const failingScannerSdk = createMockSdk({
      RecordScanner: class {
        async registerEncrypted() {
          return { ok: true as const, data: { uuid: "u" } };
        }
        async status() {
          return { ok: true as const, data: { synced: true } };
        }
        async owned() {
          return { ok: false as const, status: 400, error: { message: "boom" } };
        }
      },
    });
    await assert.rejects(() =>
      scanUsdcxBalanceWithViewKey({
        sdk: failingScannerSdk,
        address: VALID_ALEO_ADDRESS,
        viewKey: "AViewKey1test",
        onPublicBalance: (value) => {
          publicSeen = value;
        },
        fetch: async () => {
          balanceCalls += 1;
          return balanceCalls === 1
            ? new Response("busy", { status: 503 })
            : new Response('"7000000u128"', { status: 200 });
        },
      }),
    );
    assert.equal(publicSeen, 7_000_000n);
    assert.equal(balanceCalls, 2);
  });
});
