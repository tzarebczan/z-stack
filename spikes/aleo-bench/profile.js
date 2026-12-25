// Only the isolated trace build exports take_spans. The production engine has no profiling hooks.
import { AleoProver as Base, take_gpu_trial, take_spans } from './timings.js';
export { default } from './timings.js';
export * from './timings.js';

// A transform can run in parallel with another one. Report wall time covered by at least one call.
function series(intervals) {
  const callsMs = [];
  let wallMs = 0, until = -Infinity;
  for (const [, start, duration] of intervals.sort((a, b) => a[1] - b[1])) {
    callsMs.push(duration);
    wallMs += Math.max(0, start + duration - Math.max(start, until));
    until = Math.max(until, start + duration);
  }
  return { wallMs, callsMs };
}

function budget(spans, task, verify) {
  const [, start, totalMs] = spans.find(([name]) => name === `Bench::${task}`);
  const within = spans.filter(([, at, duration]) => at >= start && at + duration <= start + totalMs);
  const ms = key => within.find(([name]) => name === `Bench::${key}`)?.[2];
  const calls = key => series(within.filter(([name]) => name === `Bench::${key}`));
  const ahpMs = {};
  for (const [name,, duration] of within) {
    if (name.startsWith('AHP::Prover::')) ahpMs[name.slice('AHP::Prover::'.length)] = duration;
  }
  return {
    totalMs, witnessMs: ms('executeWitness'), inclusionWitnessMs: ms('inclusionWitness'), batchMs: ms('batch'),
    verifyMs: spans.find(([name]) => name === `Bench::${verify}`)[2],
    msm: calls('msm'), ntt: calls('ntt'), scale: calls('scale'), ahpMs,
  };
}

export class AleoProver extends Base {
  tryGpu(...args) {
    const accepted = super.tryGpu(...args);
    const info = take_gpu_trial();
    if (info) postMessage({ gpuTrial: JSON.parse(info) });
    return accepted;
  }
  prove(...args) {
    take_spans(); // Discard startup, key preparation and calibration.
    const transaction = super.prove(...args);
    const spans = JSON.parse(take_spans());
    postMessage({ profile: {
      execution: budget(spans, 'execution', 'verifyExecution'), fee: budget(spans, 'fee', 'verifyFee'),
    } });
    return transaction;
  }
}
