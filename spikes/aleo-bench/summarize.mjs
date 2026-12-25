// Read only the JSON copied by the fixture timer or printed by test.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function median(values) {
  assert.ok(values.length && values.every(v => Number.isFinite(v) && v >= 0), 'Missing or invalid timings');
  const sorted = values.toSorted((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const groups = new Map();
const files = process.argv.slice(2);
assert.ok(files.length, 'Pass one or more fixture report JSON files');
for (const path of files) {
  const result = JSON.parse(readFileSync(path, 'utf8'));
  const { device, runs, startup } = result;
  assert.ok(result.outcome === 'verified' && runs.length === 3 && device.isolated, 'Not a verified session');
  const profile = !!runs[0].profile;
  assert.ok(runs.every(r => !!r.profile === profile && Number.isInteger(r.gpuWindows) && r.gpuWindows >= 0));
  const gpu = result.gpu === 'off' ? 'CPU' : !result.gpuAccepted ? 'declined' :
    runs.every(r => r.gpuEnabled && r.gpuWindows > 0) ? 'GPU' : 'partial';
  const key = JSON.stringify({ device, revision: result.revision, wasm: result.wasmSha256,
    threads: result.threads, kernel: startup.kernel, build: startup.build, cached: result.setupCached, profile, gpu });
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(result);
}
for (const [key, reports] of groups) {
  const { device, revision, wasm, threads, kernel, build, cached, profile, gpu } = JSON.parse(key);
  const runs = reports.flatMap(r => r.runs);
  const med = fn => median(runs.map(fn));
  const summary = {
    revision, wasm, browser: device.browser, model: device.model || device.platform, cores: device.cores,
    adapter: device.adapter?.architecture, threads, kernel, build, cached, profile, gpu,
    sessions: reports.length, proofs: runs.length, coldMs: median(reports.map(r => r.coldMs)),
    preparedMs: med(r => r.totalMs), byPositionMs: [0, 1, 2].map(i => median(reports.map(r => r.runs[i].totalMs))),
    gpuWindows: med(r => r.gpuWindows), maxWasmMiB: Math.max(...runs.map(r => r.wasmMiB)),
  };
  if (profile) {
    for (const stage of ['execution', 'fee']) {
      const values = fn => med(r => fn(r.profile[stage]));
      summary[stage] = {
        totalMs: values(p => p.totalMs), witnessMs: values(p => p.witnessMs),
        inclusionWitnessMs: stage === 'execution' ? values(p => p.inclusionWitnessMs) : undefined,
        batchMs: values(p => p.batchMs), verifyMs: values(p => p.verifyMs),
      };
    }
    for (const name of ['msm', 'ntt', 'scale']) {
      summary[name] = {
        wallMs: med(({ profile: p }) => p.execution[name].wallMs + p.fee[name].wallMs),
        calls: med(({ profile: p }) => p.execution[name].callsMs.length + p.fee[name].callsMs.length),
      };
    }
  }
  console.log(JSON.stringify(summary));
}
