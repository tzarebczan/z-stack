#!/usr/bin/env node
/**
 * Runs the built signer in Chromium, through its own client and worker: an account, a record, a freeze-list proof and
 * two signed USDCx transfers. Also that a call which cannot work leaves it running. Nothing reaches a network.
 *
 *   node scripts/build-aleo-signer.mjs && node scripts/test-aleo-signer.mjs
 *
 * Prints how long each step took, in milliseconds.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import typescript from "typescript";
import { launchBrowser } from "./browser-launch.mjs";

const crate = join(dirname(fileURLToPath(import.meta.url)), "..", "crates", "aleo-signer");
const fixture = (name) => JSON.parse(readFileSync(join(crate, "tests", "fixtures", `${name}.json`), "utf8"));
const accounts = fixture("accounts");
const programs = fixture("programs").map(({ source, edition }) => ({ source, edition }));

const requested = [];
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  requested.push(pathname);
  const [, area, file] = pathname.split("/");
  let body;
  let type = "text/javascript";
  try {
    if (pathname === "/") [body, type] = ["<!doctype html><title>Aleo signer</title>", "text/html"];
    // The client as it is, without its types.
    else if (area === "client") {
      const source = readFileSync(join(crate, "client", `${basename(file, ".ts")}.ts`), "utf8");
      body = typescript.transpileModule(source, { compilerOptions: { target: "ES2022", module: "ESNext" } }).outputText;
    } else if (area === "signer") {
      body = readFileSync(join(crate, "dist", basename(file)));
      if (extname(file) === ".wasm") type = "application/wasm";
    }
  } catch {
    // Not found.
  }
  response.writeHead(body === undefined ? 404 : 200, {
    "Content-Type": type,
    // What a wallet page allows. There is no cross-origin isolation.
    "Content-Security-Policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'",
  });
  response.end(body);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const browser = await launchBrowser(chromium, {});
try {
  const page = await browser.newPage();
  const messages = [];
  page.on("console", (message) => messages.push(message.text()));
  page.on("pageerror", (error) => messages.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(
    async ({ accounts, programs }) => {
      const { createAleoSigner, transitionIds } = await import("/client/index");
      const signer = createAleoSigner({ assetsUrl: "/signer" });
      const times = {};
      const timed = async (name, run) => {
        const start = performance.now();
        const value = await run();
        (times[name] ??= []).push(Math.round(performance.now() - start));
        return value;
      };
      const seed = (hex) => Uint8Array.from(hex.match(/../g), (byte) => parseInt(byte, 16));
      const own = await timed("start and account", () => signer.account(seed(accounts.account.seed)));
      const other = await signer.account(seed(accounts.edge[2].seed));
      const { tree, root } = accounts.freezeList;
      const proof = await timed("freeze-list proof", () => signer.freezeListProof(own.address, tree, root));
      await timed("load programs", () => signer.load(programs));
      const call = (name, inputs) => signer.authorize({ privateKey: own.privateKey, program: "usdcx_stablecoin.aleo", function: name, inputs });
      for (let i = 0; i < 3; i++) await timed("sign public", () => call("transfer_public", [other.address, "1u128"]));

      const nonce = "0group";
      const record = `{ owner: ${own.address}.private, amount: 5000000u128.private, _nonce: ${nonce}.public, _version: 1u8.public }`;
      let signed;
      for (let i = 0; i < 3; i++) signed = await timed("sign private", () => call("transfer_private", [other.address, "1000000u128", record, proof]));
      const outputs = JSON.parse(signed).transitions[0].outputs.filter(({ type }) => type === "record").map(({ value }) => value);
      const change = await timed("decrypt three records", () => signer.decrypt(own.viewKey, outputs));
      const paid = await signer.decrypt(other.viewKey, outputs);
      const refusal = await call("transfer_private", [other.address, "5000001u128", record, proof]).then(() => "signed", (error) => `${error.name}: ${error.message}`);
      const after = transitionIds(await call("transfer_public", [other.address, "1u128"])).length;
      signer.close();
      return { own, proof, change, paid, refusal, after, times, leaked: signed.includes(own.privateKey) };
    },
    { accounts, programs },
  );
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  assert.equal(result.own.address, accounts.account.address);
  assert.equal(sha256(result.own.privateKey), accounts.account.privateKeySha256);
  assert.equal(sha256(result.own.viewKey), accounts.account.viewKeySha256);
  assert.equal(result.proof, accounts.freezeList.proof);
  const amounts = (records) => records.filter(Boolean).map((text) => /amount: (\d+)u128/.exec(text)[1]);
  assert.deepEqual([amounts(result.change), amounts(result.paid)], [["4000000"], ["1000000"]]);
  assert.equal(result.refusal, "Error: The record holds less than the amount");
  assert.equal(result.after, 1);
  assert.equal(result.leaked, false);
  // One worker did it all, so the refusal did not end it. And nothing was printed.
  assert.equal(requested.filter((path) => path.endsWith(".wasm")).length, 1);
  assert.deepEqual(messages, []);
  console.log(result.times);
} finally {
  await browser.close();
  server.close();
}
