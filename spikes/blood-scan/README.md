# Trial decryption in Blood, next to Rust

A spike: one part of z-stack ported to [Blood](https://github.com/anomalyco/blood) 0.0.22 and run side by side
with the Rust crates that z-engine ships. No wallet uses it, and nothing outside this folder calls it.

The part is what a wallet does with every shielded output while it syncs: try each viewing key on the output, and
keep it if it opens. Rust does this in `zcash_note_encryption::batch::try_compact_note_decryption`. It covers both
Orchard and Ironwood, and needs the Pallas field and curve, BLAKE2b, ChaCha20, hashing to the curve and Sinsemilla.
Every result can be compared byte for byte.

| Folder | Holds |
|---|---|
| `blood/` | The port. `scan.blood` is the entry point; `constants.py` derives the Sinsemilla generators |
| `rust/` | The shipping crates behind the same C interface, test payments, and the native comparison |
| `wasm.mjs` | The comparison of the two WebAssembly modules |
| `gate.mjs` | The gate: builds, tests, compares and times all of it |

## When Blood takes over

`node gate.mjs` decides the first three points for the machine it runs on, and the `blood-parity` workflow runs it on
x86-64, ARM and Apple silicon. Blood may replace Rust on a target when all of these hold there:

1. **Same results.** Byte for byte on every test payment: ordinary, tampered, malformed, sealed for the other pool, and
   sealed with an ephemeral key that the note does not lead to. Any difference fails the workflow.
2. **No slower**, in every case, than the Rust that ships and than the fastest Rust build for that processor.
   Differences up to 3% count as noise.
3. **No larger**, for the WebAssembly module.
4. **Same results on mainnet**: balances, notes and history over a fixed range of real blocks.
5. **No new leak through timing.** See below; this is open.
6. **An outside review** of the port, and of the Blood compiler version that builds it, before it sees a real key.

Taking over then means one target at a time, behind a setting, with Rust still in the build. For a while both run on
the same blocks, and Rust's answer counts if they differ.

## Results

Measured on 24 December 2026 on an Intel Xeon at 2.1 GHz, one core, two keys. Microseconds for each output:

| Target | Case | Rust | Blood | Blood / Rust |
|---|---|--:|--:|--:|
| native, Rust as shipped | block-4 | 90.06 | 70.30 | 0.78 |
| native, Rust as shipped | block-64 | 74.26 | 63.81 | 0.86 |
| native, Rust as shipped | block-1024 | 73.91 | 61.14 | 0.83 |
| native, Rust as shipped | ours-16 | 767.34 | 252.18 | 0.33 |
| native, fastest Rust | block-4 | 84.15 | 72.33 | 0.86 |
| native, fastest Rust | block-64 | 64.96 | 66.29 | 1.02 |
| native, fastest Rust | block-1024 | 64.68 | 63.39 | 0.98 |
| native, fastest Rust | ours-16 | 700.70 | 251.23 | 0.36 |
| WebAssembly | block-1024 | 248.89 | 159.74 | 0.64 |
| WebAssembly | block-4 | 287.49 | 184.73 | 0.64 |
| WebAssembly | block-64 | 237.74 | 161.29 | 0.68 |
| WebAssembly | ours-16 | 2329.28 | 636.48 | 0.27 |
| WebAssembly | bytes | 550366 | 222144 | 0.40 |

`block-N` is a block of N payments between strangers, and in `ours-16` all 16 outputs are ours. "Fastest Rust" uses the
crates' assembly field and targets x86-64-v3, which Blood targets by default; z-engine ships neither.

Two things explain most of the difference, and neither is the language:

- In WebAssembly the shipping Rust multiplies field elements at half the possible speed. The compiler turns the loops in
  `vendor/zakura/zakura-pasta-curves/src/fields/wasm32.rs` into vector multiplications, which engines run slowly.
  Writing the 17 sums out, in a scratch copy, took one multiplication from 107 ns to 54 ns and `block-64` from 238 to
  about 163 microseconds. That leaves the two level on `block-64`, and Blood a quarter faster on `block-4`.
- For our own payments the crates compute the commitment twice and multiply with a plain windowed ladder. The port
  computes it once and uses the endomorphism ladder there too.

## Open

- **Timing.** The port's inversions and its multiplications by the note's secrets take a time that depends on them. Rust
  is not constant-time throughout either (its ladder for the viewing key is not), but nobody has compared the two.
- **Blood is pre-alpha.** Its own documentation calls the ownership checker incomplete and its cryptography unaudited.
  ChaCha20 comes from its standard library; the rest is in this folder.
- **Memory.** Secrets are not wiped after use.
- **Threads.** Blood's WebAssembly is single-threaded. That is enough here, because each worker can load its own module,
  but it would hold back a prover.
- **Phones.** The workflow builds for Android and iOS and measures ARM servers and Macs, but no phone has run this yet.
