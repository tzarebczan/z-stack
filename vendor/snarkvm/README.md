# snarkVM crates

These are published 5.1.0 sources with changes that make proving fit a browser. Every change is marked `[z-stack]`. The
original Apache-2.0 license and copyright headers are retained.

- What changed, why, and when to remove it: [dependency ledger](../../docs/UPSTREAM.md#aleo-prover).
- Exact patches and baseline hashes: [patch manifest](../../patches/snarkvm/manifest.json).
- Verify all source files: `pnpm check:patches` from the repository root.

Only `crates/aleo-prover` builds against them. Do not change arithmetic here without an updated patch and the checks in
[that crate's README](../../crates/aleo-prover/README.md).
