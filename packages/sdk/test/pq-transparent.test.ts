import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REGTEST_FAUCET_MNEMONIC, initialize } from "../src/lab.ts";

/**
 * End-to-end PQ transparent lifecycle in the real wasm build against real NU8
 * regtest chain data. `pq-history.fixture.json` is the actual output of
 * `GetTaddressTransactions` for the faucet wallet's PQ watch address on the
 * zakurad 1.10.1 + zingod 1.3.0 fixture chain (see
 * crates/z-engine/examples/pq_history_capture.rs). History contains:
 *   - h221: the 0.5 ZEC migration funding output (spent)
 *   - h224: the change output of the first native PQ spend (spent)
 *   - h241: a 1 ZEC self-funding output plus its spent-key change (both live)
 */

const gen = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "generated", "z_wasm_bg.wasm");
const fixture = join(dirname(fileURLToPath(import.meta.url)), "pq-history.fixture.json");
const HISTORY = readFileSync(fixture, "utf8").trim();

// The NU8 regtest schedule the fixture chain ran with.
const NU63 = 150;
const NU7 = 170;
const NU8 = 200;
const TARGET = 242;

test("wasm PQ transparent: receiver, scan, quote and sign round trip on live regtest history", async () => {
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const bindings = requireBindings() as typeof import("../src/generated/z_wasm.js") & { WasmWallet: import("../src/generated/z_wasm.js").WasmWallet };
  bindings.setRegtestNu63Height?.(NU63);
  bindings.setRegtestNu7Height?.(NU7);
  bindings.setRegtestNu8Height?.(NU8);
  const { WasmWallet } = bindings;
  const w = WasmWallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 1, 0);
  try {

    assert.equal(typeof w.pqReceiver, "function", "wasm build carries the PQ surface");
    const receiver = JSON.parse(w.pqReceiver!(REGTEST_FAUCET_MNEMONIC, TARGET)) as {
      unifiedAddress: string;
      watchAddress: string;
      commitmentHex: string;
    };
    assert.ok(receiver.unifiedAddress.startsWith("t"), "PQ-only rev2 unified address");
    assert.ok(receiver.watchAddress.length > 20, "transparent watch address for GetTaddressTransactions");
    assert.match(receiver.commitmentHex, /^[0-9a-f]{64}$/);

    const scan = JSON.parse(w.pqScan!(receiver.commitmentHex, HISTORY)) as {
      coins: Array<{ txid: string; outpointN: number; height: number; valueZat: number; spent: boolean }>;
      fundingTxsHex: string[];
      spendableZat: number;
    };
    assert.equal(scan.coins.length, 4, "two spent + two live commitment-matching outputs");
    const live = scan.coins.filter((c) => !c.spent);
    assert.equal(live.length, 2);
    assert.equal(scan.spendableZat, 189_976_000);
    assert.ok(live.every((c) => c.height === 241));

    // Quote then sign 0.5 ZEC back to our own PQ-only address.
    const scanJson = JSON.stringify(scan);
    const quote = JSON.parse(
      w.pqQuote!(REGTEST_FAUCET_MNEMONIC, receiver.unifiedAddress, "50000000", scanJson, TARGET),
    ) as { recipientZat: number; pcztHex: string };
    assert.equal(quote.recipientZat, 50_000_000);
    assert.ok(quote.pcztHex.length > 200);

    const signed = JSON.parse(
      w.pqSign!(REGTEST_FAUCET_MNEMONIC, receiver.unifiedAddress, "50000000", scanJson, TARGET),
    ) as { txHex: string; txid: string };
    assert.equal(signed.txHex.length % 2, 0);
    assert.match(signed.txid, /^[0-9a-f]{64}$/);
    // v7 NU8 transaction header: version 7 with the v5+ bit set.
    assert.equal(signed.txHex.slice(0, 8), "07000080", "extracted transaction is v7");

    // Deterministic across repeats: same inputs, same key, same signing
    // context. Hash-based signatures are single-use per key in consensus
    // terms only once broadcast; re-deriving the same bytes locally is how a
    // restarted wallet reproduces its reserve object.
    const again = JSON.parse(
      w.pqSign!(REGTEST_FAUCET_MNEMONIC, receiver.unifiedAddress, "50000000", scanJson, TARGET),
    ) as { txHex: string; txid: string };
    assert.equal(again.txid, signed.txid, "reserve reproduction is deterministic");
    assert.equal(again.txHex, signed.txHex);
  } finally {
    w.free?.();
  }
});

test("wasm PQ scan needs no key material and rejects mismatched commitments", async () => {
  await initialize({ wasmModule: readFileSync(gen), prewarmProvingKey: false, prewarmProveWorker: false });
  const { requireBindings } = await import("../src/wasm-client-runtime.ts");
  const bindings2 = requireBindings() as typeof import("../src/generated/z_wasm.js") & { WasmWallet: import("../src/generated/z_wasm.js").WasmWallet };
  bindings2.setRegtestNu63Height?.(NU63);
  bindings2.setRegtestNu7Height?.(NU7);
  bindings2.setRegtestNu8Height?.(NU8);
  const { WasmWallet } = bindings2;
  const w = WasmWallet.create("regtest", REGTEST_FAUCET_MNEMONIC, 1, 0);
  try {
    // A zero commitment matches nothing: the scan is pure pattern matching.
    const scan = JSON.parse(w.pqScan!("00".repeat(32), HISTORY)) as { coins: unknown[]; spendableZat: number };
    assert.equal(scan.coins.length, 0);
    assert.equal(scan.spendableZat, 0);
  } finally {
    w.free?.();
  }
});
