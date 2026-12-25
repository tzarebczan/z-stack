// A dedicated origin for the public test fixture. No arbitrary file paths, proxy or result uploads.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '../..');
const pkg = join(root, 'packages/aleo');
const crate = join(root, 'crates/aleo-prover');
const profile = process.env.ALEO_BENCH_PROFILE;
if (profile) assert.match(profile, /^aleo-timing-[a-zA-Z0-9]{6}$/);
const assets = profile ? join(root, 'target', profile, 'packages/aleo/prover-assets') : join(pkg, 'prover-assets');
const manifest = JSON.parse(readFileSync(join(assets, 'manifest.json')));
const setup = JSON.parse(readFileSync(join(crate, 'setup-files.json')));
assert.deepEqual(manifest.setup, setup);
const routes = new Map([
  ['/', join(here, 'index.html')],
  ['/bench.css', join(here, 'bench.css')],
  ['/bench.js', join(here, 'bench.js')],
  ['/fixture.json', join(crate, 'tests/fixtures/transfer.json')],
  ['/assets/manifest.json', join(assets, 'manifest.json')],
]);
for (const name of ['local-prover', 'errors', 'prover-protocol', 'prover.worker', 'gpu.worker', 'gpu-shader']) {
  routes.set(`/package/${name}.js`, join(pkg, `dist/${name}.js`));
}
for (const { name, size } of setup) {
  const file = join(crate, 'setup', name);
  assert.equal(statSync(file).size, size);
  routes.set(`/setup/${name}`, file);
}
assert.ok(manifest.builds.relaxed, 'Build the threaded relaxed prover first');
for (const [name, hash] of Object.entries(manifest.files)) {
  if (!/^(?:THIRD_PARTY_LICENSES\.txt|(?:relaxed|simd)\/(?:aleo_prover(?:\.js|_bg\.wasm)|snippets\/[\w-]+\/src\/workerHelpers\.js))$/.test(name)) continue;
  const file = join(assets, name);
  assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), hash, name);
  const url = `/assets/${name}`;
  if (name.endsWith('/aleo_prover.js')) {
    routes.set(url, join(here, profile ? 'profile.js' : 'timings.js'));
    if (profile) routes.set(url.replace('aleo_prover.js', 'timings.js'), join(here, 'timings.js'));
    routes.set(url.replace('aleo_prover.js', 'engine.js'), file);
    // Rayon imports the entry point too; timings.js keeps all measurement messages on the prover worker.
  } else routes.set(url, file);
}
for (const path of routes.values()) assert.ok(statSync(path).isFile());
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.txt': 'text/plain' };
const server = createServer((req, res) => {
  const path = routes.get(req.url);
  if (req.method !== 'GET' || !path) return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type': types[extname(path)] ?? 'application/octet-stream',
    'Content-Length': statSync(path).size,
    'Cache-Control': 'no-store',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
  });
  pipeline(createReadStream(path), res, () => {});
});
server.listen(Number(process.argv[2] ?? 8137), '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/`));
