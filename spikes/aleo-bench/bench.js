import { aleoLocalProvingObstacle, aleoProvingThreads, aleoSetupCached, createAleoLocalProver } from '/package/local-prover.js';

const el = id => document.getElementById(id);
const urls = { assetsUrl: `${location.origin}/assets`, setupUrl: '/setup' };
const max = aleoProvingThreads();
const device = { platform: navigator.userAgentData?.platform ?? navigator.platform, browser: navigator.userAgent,
  cores: navigator.hardwareConcurrency, memoryGB: navigator.deviceMemory, isolated: crossOriginIsolated };
const seconds = ms => `${(ms / 1000).toFixed(2)} s`;
const elapsed = start => Math.round(performance.now() - start);
const status = text => { el('status').textContent = text; };
const show = data => { el('json').textContent = JSON.stringify(data, null, 2); };
function row(parent, name, value) {
  const line = document.createElement(parent === 'results' ? 'li' : 'div');
  line.className = 'line';
  const number = document.createElement('b');
  number.textContent = value;
  line.append(name, number);
  el(parent).append(line);
}

async function identify() {
  try {
    device.model = (await navigator.userAgentData?.getHighEntropyValues(['model']))?.model;
  } catch { /* The model can be withheld even on a device with WebGPU. */ }
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) return;
    const { vendor, architecture, device: id, description } = adapter.info ?? {};
    const { maxStorageBufferBindingSize, maxBufferSize, maxComputeInvocationsPerWorkgroup, maxComputeWorkgroupStorageSize } = adapter.limits;
    device.adapter = { vendor, architecture, id, description, maxStorageBufferBindingSize, maxBufferSize,
      maxComputeInvocationsPerWorkgroup, maxComputeWorkgroupStorageSize, features: [...adapter.features].sort() };
  } catch { /* Hardware details are optional. */ }
}

const obstacle = aleoLocalProvingObstacle();
if (!obstacle && max > 1) {
  for (let i = max; i >= 2; i--) el('threads').add(new Option(i, i));
  await identify();
  el('run').disabled = false;
} else status(obstacle === 'low_memory' ? 'Needs at least 3 GB RAM' : 'Needs isolated, threaded WASM SIMD');
el('device').textContent = [device.model || device.platform, `${device.cores} cores`, device.isolated ? 'Isolated' : 'Not isolated',
  device.adapter ? device.adapter.vendor || 'GPU detected' : 'No GPU detected'].join(' · ');
show(device);

let active;
el('run').onclick = async () => {
  if (active) {
    active.stopped = true;
    active.prover?.dispose();
    return;
  }
  const state = { stopped: false };
  active = state;
  const report = { device, gpu: el('gpu').value, threads: Number(el('threads').value), stagesMs: {}, runs: [],
    fixture: 'usdcx_like.aleo/transfer_private + fee_public (pre-signed; no RPC)' };
  const started = performance.now();
  const tick = () => { el('clock').textContent = `${(elapsed(started) / 1000).toFixed(1)} s`; };
  const timer = setInterval(tick, 100);
  for (const id of ['gpu', 'threads', 'copy']) el(id).disabled = true;
  for (const id of ['stages', 'results', 'mode']) el(id).replaceChildren();
  el('run').className = 'busy';
  el('run').textContent = 'Stop';
  el('copy').textContent = 'Copy result';
  show(report);
  const check = () => { if (state.stopped) throw new Error('Stopped'); };
  const time = async (name, run) => {
    check();
    status(name);
    const start = performance.now();
    const result = await run();
    const ms = elapsed(start);
    report.stagesMs[name] = ms;
    if (name !== 'Program and verifying key') row('stages', name, seconds(ms));
    show(report);
    return result;
  };
  try {
    status('Checking setup cache');
    const [fixture, manifest, cached] = await Promise.all([
      fetch('/fixture.json').then(r => r.json()), fetch('/assets/manifest.json').then(r => r.json()), aleoSetupCached(urls),
    ]);
    check();
    report.setupCached = cached;
    report.setupBytes = 0;
    const prover = createAleoLocalProver({ ...urls, gpu: report.gpu, threads: report.threads,
      createWorker() {
        const worker = new Worker('/package/prover.worker.js', { type: 'module', name: 'aleo-prover' });
        worker.addEventListener('message', ({ data }) => {
          if (data.bench) report.startup = data.bench;
          if (data.gpuTrial) report.gpuTrial = data.gpuTrial;
          if (data.sample) state.sample = data.sample;
          if (data.profile && state.sample) state.sample.profile = data.profile;
        });
        return worker;
      },
    });
    state.prover = prover;
    const cold = performance.now();
    const setup = await time('Worker and setup', () => prover.warmUp({ onProgress(p) {
      if (p.stage === 'downloading') {
        report.setupBytes = p.loadedBytes;
        status(`Setup ${Math.round(100 * p.loadedBytes / p.totalBytes)}%`);
      } else status('Preparing worker');
    } }));
    report.gpuAccepted = setup.gpu;
    await time('Program and verifying key', () => prover.load(fixture.programs, Object.values(fixture.verifyingKeys)));
    const startup = report.startup;
    report.revision = manifest.builds[startup.build].revision;
    report.wasmSha256 = manifest.files[`${startup.build}/aleo_prover_bg.wasm`];
    el('mode').textContent = `${startup.kernel} · ${setup.threads} threads · ${setup.gpu ? 'GPU accepted' : 'CPU only'}`;
    for (const [key, label] of Object.entries({ downloadsMs: 'Setup downloads (overlap)', wasmFetchMs: 'WASM fetch (overlap)',
      wasmMs: 'WASM fetch + compile + init', poolMs: 'Thread pool', calibrationMs: 'Kernel selection',
      initMs: 'Prover creation', setupMs: 'Check and load setup', trialMs: 'GPU trial' })) {
      if (startup[key] != null) row('stages', `↳ ${label}`, seconds(startup[key]));
    }
    row('stages', 'Program and verifying key', seconds(report.stagesMs['Program and verifying key']));
    await time('Inclusion key', () => prover.prepare('inclusion'));
    await time('Fee key', () => prover.prepare({ program: 'credits.aleo', function: 'fee_public' }));
    await time('Transfer key', () => prover.prepare({ program: 'usdcx_like.aleo', function: 'transfer_private' }));
    const { authorization, height, fee, paths: statePaths } = fixture;
    for (let i = 1; i <= 3; i++) {
      const start = performance.now();
      const quote = await time(`Quote ${i}`, () => prover.quote(authorization, height));
      if (quote.commitments.length !== 1) throw new Error('Wrong fixture');
      let gpuWindows;
      state.sample = undefined;
      const transaction = await time(`Prove and verify ${i}`, () => prover.prove({ authorization, height, fee, statePaths }, {
        onProgress(p) { gpuWindows = p.gpuWindows ?? gpuWindows; },
      }));
      const totalMs = elapsed(start);
      const parsed = JSON.parse(transaction);
      if (!/^at1[a-z0-9]{58}$/.test(parsed.id) || !parsed.execution?.proof || !parsed.fee?.proof || !state.sample) throw new Error('Incomplete proof');
      report.runs.push({ totalMs, gpuWindows, ...state.sample });
      if (i === 1) {
        report.coldMs = elapsed(cold);
        row('results', 'Cold total', seconds(report.coldMs));
      }
      row('results', `Prepared ${i} · ${gpuWindows} GPU windows`, seconds(totalMs));
      show(report);
    }
    report.outcome = 'verified';
    status('3 verified');
  } catch {
    report.outcome = state.stopped ? 'stopped' : 'failed';
    report.lastStage = el('status').textContent;
    status(state.stopped ? 'Stopped' : `Failed: ${report.lastStage}`);
  } finally {
    state.prover?.dispose();
    clearInterval(timer);
    tick();
    active = null;
    show(report);
    el('run').textContent = 'Run test';
    el('run').className = '';
    for (const id of ['gpu', 'threads', 'copy']) el(id).disabled = false;
  }
};
el('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(el('json').textContent);
    el('copy').textContent = 'Copied';
  } catch {
    el('json').parentElement.open = true;
    el('json').scrollIntoView();
    getSelection().selectAllChildren(el('json'));
  }
};
