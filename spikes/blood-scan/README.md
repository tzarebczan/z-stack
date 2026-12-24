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
   sealed with an ephemeral key that the note does not lead to. The same number found, and the same arguments refused.
   Any difference fails the workflow.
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
| native, Rust as shipped | tx-2 | 64.68 | 51.36 | 0.79 |
| native, Rust as shipped | tx-16 | 76.34 | 61.10 | 0.80 |
| native, Rust as shipped | batch-100 | 50.71 | 43.32 | 0.87 |
| native, Rust as shipped | batch-1024 | 65.64 | 54.22 | 0.82 |
| native, Rust as shipped | ours-2 | 671.43 | 187.52 | 0.28 |
| native, fastest Rust | tx-2 | 73.33 | 65.46 | 0.85 |
| native, fastest Rust | tx-16 | 61.99 | 55.96 | 0.87 |
| native, fastest Rust | batch-100 | 48.56 | 47.60 | 1.01 |
| native, fastest Rust | batch-1024 | 56.36 | 54.60 | 0.97 |
| native, fastest Rust | ours-2 | 625.60 | 188.77 | 0.30 |
| WebAssembly | tx-2 | 133.54 | 125.89 | 0.93 |
| WebAssembly | tx-16 | 118.83 | 115.46 | 0.97 |
| WebAssembly | batch-100 | 140.63 | 137.98 | 0.98 |
| WebAssembly | batch-1024 | 143.63 | 135.94 | 0.95 |
| WebAssembly | ours-2 | 1239.07 | 365.48 | 0.30 |
| WebAssembly | bytes | 450802 | 347682 | 0.77 |

Compare within a row only: the processor changed its speed between cases, by up to a third. Both sides take turns, and
the last column is the median over the turns, so it does not depend on that.

z-engine scans the outputs of one transaction at a time, as in `tx-2` and `tx-16`, on the web and in its selective
native scan. `scan_cached_blocks`, which it uses near the tip, gathers 100 outputs first. These are payments between
strangers; in `ours-2` both outputs are ours. What a scanner does with blocks and trees is left out on both sides.

"Fastest Rust" uses the crates' assembly field, where the processor has ADX, and targets x86-64-v3, which Blood targets
by default. z-engine ships neither. The WebAssembly comparison builds Rust with the flags of `scripts/build-wasm.mjs`.
They matter: without `no-vectorize-slp`, a field multiplication in Rust takes twice as long.

Where Blood is far ahead, the reasons are not the language. z-engine leaves the assembly field off. And for our own
payments the crates compute the commitment twice and multiply with a plain windowed ladder, where the port computes it
once and uses the endomorphism ladder.

## Open

- **Timing.** The port's inversions and its multiplications by the note's secrets take a time that depends on them. Rust
  is not constant-time throughout either (its ladder for the viewing key is not), but nobody has compared the two.
- **Blood is pre-alpha.** Its own documentation calls the ownership checker incomplete and its cryptography unaudited.
  ChaCha20 comes from its standard library; the rest is in this folder.
- **Memory.** Secrets are not wiped after use.
- **Threads.** Blood's WebAssembly is single-threaded. That is enough here, because each worker can load its own module,
  but it would hold back a prover.
- **Phones.** The workflow builds for Android and iOS and measures ARM servers and Macs, but no phone has run this yet.
