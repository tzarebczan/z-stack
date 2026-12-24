# Aleo prover

Turns a signed USDCx call into a proven Aleo transaction inside a browser tab. `@z-stack/aleo` drives it; see
[proving on the user's device](../../packages/aleo/README.md#proving-on-the-users-device).

| Crate | What it is |
| --- | --- |
| `aleo-prover` | Loads the universal setup and programs, quotes fees, proves and verifies. It never sees a private key. |
| `accel` | Vectorized BLS12-377 field arithmetic, multi-scalar multiplication and number-theoretic transforms for WebAssembly. |
| `accel/check` | Compares `accel` with snarkVM in Node, for both of its kernels. |
| `native` | The prover for Android and iOS apps, with C and JNI functions. [`native/aleo`](../../native/aleo/README.md) has their Kotlin and Swift sides. |
| `fee-signer` | For a server: checks which USDCx call a fee is for, and signs a `credits.aleo/fee_public` call that pays it. |

This is a workspace of its own, so its dependencies stay out of the wallet engine's. It uses two patched snarkVM crates
from [`vendor/snarkvm`](../../vendor/snarkvm/README.md).

## How it gets fast enough

- **Keys are rebuilt, not downloaded.** Published proving keys for one private transfer, its inclusion proof and its fee
  are about 505 MB. A key is a function of the circuit and the universal setup, so the prover fetches setup files
  once, checks their hashes, and derives every key from them. How many depends on the circuits: 3 MB for a public
  transfer, 16 MB for shielding, 91 MB for the inclusion proof. With the function's verifying key at hand, deriving one skips
  its most expensive part.
- **Vectorized arithmetic.** With relaxed SIMD (`relaxed` build), field elements are 52-bit limbs in doubles multiplied
  with fused multiply-adds. Not every engine fuses, so `calibrate()` tests for it and otherwise picks the integer kernel, which is
  all the `simd` build has.
- **Threads** for everything that splits: witness commitments, transforms and sumcheck rounds.
- **GPU.** Sums of curve points take well over half of a proof. With WebGPU and threads, the GPU adds points into buckets
  and reduces them for some of the windows while the threads do the rest, and how many follows from the speed of both. It
  keeps the points it was sent, up to 192 MB of them, or 64 MB on phones and small GPUs. `tryGpu()` first compares its
  sums with the threads' and measures. A GPU that is wrong, or saves less than a tenth, is not used.
- **Memory.** Large polynomials are computed when needed and dropped, and large jobs run one after the other. A private
  transfer peaks at about 1.2 GB, down from 1.65 GB, which is what lets phones prove.

Proofs are ordinary Varuna proofs: the randomness that hides the witness is untouched, and every transaction is verified
before it is returned.

## Build and check

```sh
pnpm build:aleo-prover           # the browser builds and the signer, into packages/aleo
node scripts/fetch-aleo-setup.mjs # setup files for the tests
cargo test --manifest-path crates/aleo-prover/Cargo.toml --workspace
pnpm test:aleo-prover            # arithmetic in Node, then a real proof in Chromium with each build
pnpm test:aleo-prover relaxed --gpu # the same with part of it on Chromium's software GPU, which is slow
```

The browser builds need the nightly toolchain named in `scripts/build-aleo-prover.mjs`, with `rust-src`, and
`wasm-bindgen-cli` of the version in `Cargo.lock`.

`tests/fixtures/transfer.json` is a private transfer of a stand-in for `usdcx_stablecoin.aleo`, on a made-up ledger, with
the same costly parts as the real one: two 16-level freeze-list paths and three records. `examples/fixture.rs` writes it.
