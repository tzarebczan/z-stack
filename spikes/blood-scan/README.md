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
| native, Rust as shipped | block-4 | 89.26 | 70.90 | 0.79 |
| native, Rust as shipped | block-64 | 75.40 | 64.42 | 0.85 |
| native, Rust as shipped | block-1024 | 74.06 | 61.37 | 0.83 |
| native, Rust as shipped | ours-16 | 768.75 | 248.96 | 0.32 |
| native, fastest Rust | block-4 | 82.87 | 70.81 | 0.85 |
| native, fastest Rust | block-64 | 64.66 | 64.24 | 0.99 |
| native, fastest Rust | block-1024 | 63.73 | 61.01 | 0.96 |
| native, fastest Rust | ours-16 | 697.31 | 248.31 | 0.36 |
| WebAssembly | block-4 | 233.23 | 180.55 | 0.77 |
| WebAssembly | block-64 | 161.48 | 160.89 | 1.00 |
| WebAssembly | block-1024 | 160.83 | 153.87 | 0.96 |
| WebAssembly | ours-16 | 1963.14 | 632.02 | 0.32 |
| WebAssembly | bytes | 450787 | 222144 | 0.49 |

`block-N` is a block of N payments between strangers, and in `ours-16` all 16 outputs are ours. "Fastest Rust" uses the
crates' assembly field and targets x86-64-v3, which Blood targets by default; z-engine ships neither.

On blocks of 64 payments or more, the two are level in WebAssembly and against the fastest native Rust. Two
reasons for the rest of the gap are known, and neither is the language:

- z-engine leaves the crates' assembly field off. With it on, and built for the same processor, native Rust catches up.
- For our own payments the crates compute the commitment twice and multiply with a plain windowed ladder. The port
  computes it once and uses the endomorphism ladder there too.

The WebAssembly comparison builds Rust with the flags of `scripts/build-wasm.mjs`. They matter: without
`no-vectorize-slp`, a field multiplication in Rust takes twice as long and `block-64` takes 238 microseconds.

## Open

- **Timing.** The port's inversions and its multiplications by the note's secrets take a time that depends on them. Rust
  is not constant-time throughout either (its ladder for the viewing key is not), but nobody has compared the two.
- **Blood is pre-alpha.** Its own documentation calls the ownership checker incomplete and its cryptography unaudited.
  ChaCha20 comes from its standard library; the rest is in this folder.
- **Memory.** Secrets are not wiped after use.
- **Threads.** Blood's WebAssembly is single-threaded. That is enough here, because each worker can load its own module,
  but it would hold back a prover.
- **Phones.** The workflow builds for Android and iOS and measures ARM servers and Macs, but no phone has run this yet.
