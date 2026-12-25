// Full browser smoke test. Run in a fresh namespace with loopback only if available.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { launchBrowser } from '../../scripts/browser-launch.mjs';

const server = spawn(process.execPath, [fileURLToPath(new URL('serve.mjs', import.meta.url)), '0'], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
try {
  const url = await Promise.race([
    once(server.stdout, 'data').then(([chunk]) => new URL(chunk.toString().trim())),
    once(server, 'exit').then(() => { throw new Error('Bench server exited'); }),
  ]);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal((await fetch(new URL('package.json', url))).status, 404);
  assert.equal((await fetch(url, { method: 'POST' })).status, 404);
  const vulkan = process.argv.includes('--angle-vulkan');
  browser = await launchBrowser(chromium, vulkan ? {
    args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan', '--disable-vulkan-surface'],
  } : {});
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => Object.defineProperty(navigator, 'deviceMemory', { value: 2, configurable: true }));
  await page.goto(url.href);
  assert.equal(await page.locator('#run').isDisabled(), true);
  assert.match(await page.locator('#status').textContent(), /3 GB/);
  await page.close();
  const run = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await run.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const unexpected = [];
  run.context().on('request', req => {
    if (new URL(req.url()).origin !== url.origin || req.method() !== 'GET') unexpected.push(req.method());
  });
  await run.goto(url.href);
  await run.selectOption('#gpu', process.argv.includes('--auto') || vulkan ? 'auto' : 'off');
  await run.waitForSelector('#run:enabled');
  await run.selectOption('#threads', String(Math.min(8, await run.evaluate(() => navigator.hardwareConcurrency))));
  await run.click('#run');
  await run.click('#run.busy');
  await run.waitForSelector('#copy:enabled');
  assert.equal(await run.locator('#status').textContent(), 'Stopped');
  await run.click('#run');
  await run.waitForSelector('#copy:enabled', { timeout: 900_000 });
  await run.click('#copy');
  await run.getByText('Copied', { exact: true }).waitFor();
  const text = await run.evaluate(() => navigator.clipboard.readText());
  assert.ok(!/authorization|privatekey|viewkey|at1[a-z0-9]{58}|verifier1/i.test(text));
  const result = JSON.parse(text);
  assert.equal(result.outcome, 'verified');
  assert.ok(result.device.isolated);
  assert.match(result.startup.kernel, /^(Int|Fma)$/);
  assert.equal(result.runs.length, 3);
  assert.ok(result.coldMs >= result.runs[0].totalMs);
  assert.ok(result.runs.every(r => r.totalMs > 0 && r.wasmMiB > 0 && (result.gpuAccepted || r.gpuWindows === 0)));
  assert.ok(await run.evaluate(() => document.body.scrollWidth <= innerWidth));
  assert.deepEqual(unexpected, []);
  if (process.env.ALEO_BENCH_PROFILE) {
    for (const { profile } of result.runs) {
      assert.ok(profile.execution.msm.callsMs.length && profile.fee.ntt.callsMs.length);
      assert.ok(profile.execution.batchMs > 0 && profile.fee.verifyMs >= 0);
    }
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser?.close();
  server.kill();
}
