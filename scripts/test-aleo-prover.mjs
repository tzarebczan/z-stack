#!/usr/bin/env node
/**
 * Compares the vectorized arithmetic with snarkVM's in Node, then proves the fixture transfer and its fee in Chromium,
 * through the package's own worker, with each browser build.
 *
 *   node scripts/test-aleo-prover.mjs [relaxed] [simd] [relaxed-single] [simd-single] [--proofs=N] [--threads=N]
 *     [--gpu] [--skip-arithmetic]
 *
 * With `--gpu`, some of the work goes through WebGPU even if that is slower, on Chromium's software GPU if need be.
 * It also tests a GPU timeout and retry (one 30 s wait).
 * Needs `pnpm build:aleo-prover` and `node scripts/fetch-aleo-setup.mjs`. Prints how long each step took.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { launchBrowser } from "./browser-launch.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const number = (name, fallback) => Number(args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1] ?? fallback);
const named = args.filter((arg) => !arg.startsWith("--"));
const builds = named.length ? named : ["relaxed", "simd", "simd-single"];
const proofs = number("proofs", 1);
const threads = number("threads", 4);
const gpu = args.includes("--gpu") ? "always" : "off";

if (!args.includes("--skip-arithmetic")) {
  const crate = join(root, "crates", "aleo-prover");
  const target = join(resolve(root, process.env.CARGO_TARGET_DIR || "target"), "aleo-accel-check");
  const run = (command, commandArgs, env) => {
    const { status } = spawnSync(command, commandArgs, { cwd: crate, stdio: "inherit", env: { ...process.env, ...env } });
    assert.equal(status, 0, `${command} failed`);
  };
  run("cargo", ["build", "--release", "--locked", "-p", "aleo-accel-check", "--target", "wasm32-unknown-unknown"], {
    RUSTFLAGS: '-C target-feature=+simd128,+relaxed-simd,+bulk-memory --cfg getrandom_backend="wasm_js"',
    CARGO_TARGET_DIR: target,
    CARGO_PROFILE_RELEASE_LTO: "thin",
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "4",
  });
  run(process.execPath, ["accel/check/check.mjs", join(target, "wasm32-unknown-unknown/release/aleo_accel_check.wasm")]);
}

const assets = join(root, "packages", "aleo", "prover-assets");
const setup = process.env.ALEO_SETUP_DIR || join(root, "crates", "aleo-prover", "setup");
assert.ok(existsSync(join(assets, "manifest.json")), "run pnpm build:aleo-prover first");
assert.ok(existsSync(setup), "run node scripts/fetch-aleo-setup.mjs first");
const built = spawnSync(process.execPath, [join(root, "scripts", "build-package.mjs"), "aleo"], { stdio: "inherit" });
assert.equal(built.status, 0, "packages/aleo does not build");

const TYPES = { ".js": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".html": "text/html" };
const manifest = JSON.parse(readFileSync(join(assets, "manifest.json"), "utf8"));
const requested = [];
const server = createServer((request, response) => {
  const path = normalize(new URL(request.url, "http://localhost").pathname);
  requested.push(path);
  const [, area, ...rest] = path.split("/");
  const below = rest.join("/");
  let body;
  if (area === "moved") return response.writeHead(302, { Location: `/${rest.join("/")}` }).end();
  try {
    if (path === "/") body = "<!doctype html><title>Aleo prover</title>";
    else if (path === "/gpu-timeout.js") body = readFileSync(join(root, "scripts/fixtures/aleo-gpu-timeout.js"));
    else if (area === "package") body = readFileSync(join(root, "packages", "aleo", "dist", below));
    else if (area === "setup") body = readFileSync(join(setup, below));
    // As in a browser without relaxed SIMD: whichever build the worker asks for, it gets this one.
    else if (builds.includes(area) && below === "manifest.json") {
      const pages = manifest.initialPages[area];
      body = JSON.stringify({ ...manifest, initialPages: { relaxed: pages, simd: pages } });
    } else if (builds.includes(area)) body = readFileSync(join(assets, area, rest.slice(1).join("/")));
  } catch {
    // Not found.
  }
  response.writeHead(body === undefined ? 404 : 200, {
    "Content-Type": path === "/" ? TYPES[".html"] : (TYPES[extname(path)] ?? "application/octet-stream"),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'",
  });
  response.end(body);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const fixture = JSON.parse(readFileSync(join(root, "crates/aleo-prover/tests/fixtures/transfer.json"), "utf8"));

/** A new private key, as base58 of a prefix and a random number below the field's modulus. */
function newPrivateKey() {
  const bytes = Buffer.concat([Buffer.from([127, 134, 189, 116, 210, 221, 210, 137, 145, 18, 253]), randomBytes(32)]);
  bytes[bytes.length - 1] = 0;
  let number = BigInt(`0x${bytes.toString("hex")}`);
  let text = "";
  for (; number > 0n; number /= 58n) text = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[Number(number % 58n)] + text;
  return text;
}
/** Neither belongs to anyone, and no ledger has had the root. */
const own = {
  privateKey: newPrivateKey(),
  recipient: "aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc",
  stateRoot: "sr1quqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqg6akjn",
};

const browser = await launchBrowser(chromium, {
  args: gpu === "always" ? ["--enable-unsafe-webgpu", "--enable-features=Vulkan", "--use-webgpu-adapter=swiftshader"] : [],
});
try {
  const page = await browser.newPage();
  page.on("pageerror", (error) => console.error(error));
  await page.goto(origin);
  for (const build of builds) {
    const result = await page.evaluate(
      async ({ build, fixture, own, proofs, threads, gpu }) => {
        const { aleoLocalProvingObstacle, aleoSetupCached, createAleoLocalProver } = await import("/package/local-prover.js");
        const obstacle = aleoLocalProvingObstacle();
        if (obstacle) throw new Error(obstacle);
        const urls = { assetsUrl: `${location.origin}/${build}`, setupUrl: "/setup" };
        const cached = [await aleoSetupCached(urls)];
        const prover = createAleoLocalProver({
          ...urls,
          gpu,
          threads: build.endsWith("-single") ? 1 : threads,
        });
        const times = {};
        const timed = async (name, run) => {
          const start = performance.now();
          const value = await run();
          times[name] = Math.round(performance.now() - start);
          return value;
        };
        let downloaded = 0;
        const onProgress = (progress) => (downloaded = progress.loadedBytes ?? downloaded);
        const setup = await timed("start", () => prover.warmUp({ onProgress }));
        await timed("load", () => prover.load(fixture.programs));
        const quote = await timed("quote", () => prover.quote(fixture.authorization, fixture.height));
        const request = { height: fixture.height, authorization: fixture.authorization, statePaths: fixture.paths };
        const malformed = await prover.authorize({ privateKey: "APrivateKey1zkpNotAKey", program: "usdcx_like.aleo", function: "mint", inputs: [] }).then(
          () => "none",
          (error) => error.detail,
        );
        const circuit = { program: "usdcx_like.aleo", function: "transfer_private" };
        const transactions = [];
        let gpuWindows = 0;
        for (let i = 1; i <= proofs; i++) {
          const onProgress = (progress) => (gpuWindows = progress.gpuWindows ?? gpuWindows);
          const proof = await timed(`proof ${i}`, () => prover.prove({ ...request, fee: fixture.fee }, { onProgress }));
          transactions.push(JSON.parse(proof));
        }
        const refusal = await prover.prove({ ...request, fee: fixture.otherFee }).then(
          () => "none",
          (error) => error.code,
        );
        prover.dispose();

        // A public transfer needs few of the files. The next visit has them all, knows the verifying key and prepares before the user is done.
        const stages = [];
        cached.push(await aleoSetupCached(urls));
        await timed("start again", () => prover.warmUp({ onProgress: ({ stage }) => stages.push(stage) }));
        await prover.load(fixture.programs, Object.values(fixture.verifyingKeys));
        await timed("prepare", async () => {
          for (const step of ["inclusion", { program: "credits.aleo", function: "fee_public" }, circuit]) await prover.prepare(step);
        });
        await timed("prepared proof", () => prover.prove({ ...request, fee: fixture.fee }));

        // The worker signs a call, and the fee for it, and proves both.
        const { privateKey, recipient, stateRoot } = own;
        const mint = { privateKey, program: "usdcx_like.aleo", function: "mint", inputs: [recipient, "5u128"] };
        const authorization = await timed("sign", () => prover.authorize(mint));
        const { executionId, microcredits } = await prover.quote(authorization, fixture.height);
        const inputs = [`${microcredits}u64`, "0u64", executionId];
        const fee = await prover.authorize({ privateKey, program: "credits.aleo", function: "fee_public", inputs });
        transactions.push(
          JSON.parse(await prover.prove({ height: fixture.height, authorization, fee, stateRoot, statePaths: [] })),
        );
        prover.dispose();

        // A file that the cache damaged is fetched again, and the prover's own files do not come from elsewhere.
        const cache = await caches.open("aleo-setup-v1");
        const file = (await cache.keys()).find(({ url }) => url.includes("beta-16"));
        await cache.put(file, new Response("damaged"));
        await prover.warmUp({ setupExponent: 16 });
        const repaired = (await (await cache.match(file)).arrayBuffer()).byteLength > 1000;
        prover.dispose();
        const moved = await createAleoLocalProver({ ...urls, assetsUrl: `${location.origin}/moved/${build}` })
          .warmUp()
          .then(
            () => "none",
            (error) => error.code,
          );
        const ids = transactions.map(({ id }) => id);
        return { times, setup, downloaded, microcredits: String(quote.microcredits), commitments: quote.commitments.length, refusal, malformed, repaired, moved, cached, stages, gpuWindows, ids };
      },
      { build, fixture, own, proofs, threads, gpu },
    );
    assert.equal(result.refusal, "local_proving_failed", "a fee for another transaction was accepted");
    // The builds after the first find the files that it downloaded.
    assert.deepEqual(result.cached, [build !== builds[0], true]);
    assert.deepEqual(result.stages, ["preparing"], "files that are kept count as a download");
    assert.ok(result.repaired, "a damaged file stayed in the cache");
    assert.equal(result.moved, "local_proving_unavailable", "a redirect was followed");
    assert.equal(result.malformed, "The private key is malformed");
    assert.equal(result.commitments, 1);
    assert.equal(result.setup.gpu, gpu === "always" && !build.endsWith("-single"), "the GPU's sums are wrong");
    assert.equal(result.gpuWindows > 0, result.setup.gpu, "the GPU took no part, or one that was off did");
    assert.ok(result.ids.every((id) => /^at1[a-z0-9]{58}$/.test(id)));
    console.log(`${build}: ${result.microcredits} microcredits, ${result.downloaded} setup bytes, ${result.gpuWindows} GPU windows, ms:`, result.times);
  }
  const setupRequests = requested.filter((path) => path.startsWith("/setup/"));
  // Each build repairs one.
  assert.equal(setupRequests.length, new Set(setupRequests).size + builds.length, "a setup file was fetched again");

  const threaded = builds.find((name) => !name.endsWith("-single"));
  if (gpu === "always" && threaded) {
    // Keep the deadline outside the worker: a blocked WASM mutex cannot service its own timer.
    await page.evaluate((build) => new Promise((resolve, reject) => {
      const worker = new Worker("/gpu-timeout.js", { type: "module" });
      const timer = setTimeout(() => finish("Trying the GPU after a timeout hung"), 90_000);
      function finish(error) {
        clearTimeout(timer);
        worker.terminate();
        if (error) reject(new Error(error));
        else resolve();
      }
      worker.onerror = (event) => finish(event.message || "GPU timeout worker failed");
      worker.onmessage = ({ data }) => finish(data);
      worker.postMessage(build);
    }), threaded);
    console.log(`${threaded}: GPU timeout and retry passed`);
  }
} finally {
  await browser.close();
  server.close();
}
