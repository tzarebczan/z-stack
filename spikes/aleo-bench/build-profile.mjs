// Never build or patch in the wallet tree. Use a fresh copy with an isolated Cargo target.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
mkdirSync(join(root, 'target'), { recursive: true });
const cwd = mkdtempSync(join(root, 'target/aleo-timing-'));
for (const path of ['crates/aleo-prover', 'vendor/snarkvm', 'scripts/wasm-build-inputs.mjs', 'scripts/build-aleo-prover.mjs']) {
  cpSync(join(root, path), join(cwd, path), {
    recursive: true,
    filter: file => !['setup', 'target', '.git'].includes(basename(file)),
  });
}
execFileSync('patch', ['--batch', '--fuzz=0', '-p1'], {
  cwd, input: readFileSync(new URL('./profile.patch', import.meta.url)), stdio: ['pipe', 'inherit', 'inherit'],
});
const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: root, encoding: 'utf8' }).trim();
execFileSync(process.execPath, ['scripts/build-aleo-prover.mjs', 'relaxed', 'simd'], {
  cwd,
  stdio: 'inherit',
  env: {
    ...process.env,
    GIT_DIR: gitDir,
    GIT_WORK_TREE: root,
    CARGO_TARGET_DIR: join(cwd, 'target'),
    CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || '2',
  },
});
console.log(`Profile built. For this shell: export ALEO_BENCH_PROFILE=${basename(cwd)}`);
