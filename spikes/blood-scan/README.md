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
2. **No slower**, in every case, than the Rust that ships and than the fastest build of it that we know.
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
| native, Rust as shipped | tx-2 | 66.18 | 42.89 | 0.65 |
| native, Rust as shipped | tx-16 | 59.30 | 40.09 | 0.68 |
| native, Rust as shipped | batch-100 | 49.92 | 40.58 | 0.81 |
| native, Rust as shipped | batch-1024 | 65.54 | 51.66 | 0.79 |
| native, Rust as shipped | ours-2 | 670.53 | 189.30 | 0.28 |
| native, Rust for x86-64-v3 with assembly | tx-2 | 77.42 | 54.47 | 0.70 |
| native, Rust for x86-64-v3 with assembly | tx-16 | 70.42 | 51.34 | 0.73 |
| native, Rust for x86-64-v3 with assembly | batch-100 | 44.79 | 41.85 | 0.95 |
| native, Rust for x86-64-v3 with assembly | batch-1024 | 57.18 | 51.55 | 0.90 |
| native, Rust for x86-64-v3 with assembly | ours-2 | 623.59 | 189.84 | 0.30 |
| WebAssembly | tx-2 | 132.40 | 116.93 | 0.89 |
| WebAssembly | tx-16 | 150.42 | 142.99 | 0.95 |
| WebAssembly | batch-100 | 140.86 | 133.54 | 0.95 |
| WebAssembly | batch-1024 | 137.41 | 132.34 | 0.92 |
| WebAssembly | ours-2 | 1569.47 | 507.87 | 0.33 |
| WebAssembly | bytes | 428434 | 353341 | 0.82 |

Compare within a row only: this processor changes its speed by up to a third while it runs. Both sides take turns, and
the last column is the median over the turns, which takes out most of that but not all.

z-engine scans the outputs of one transaction at a time, as in `tx-2` and `tx-16`, on the web and in its selective
native scan. `scan_cached_blocks`, which it uses near the tip, gathers 100 outputs first. These are payments between
strangers; in `ours-2` each of the two keys gets one. What a scanner does with blocks and trees is left out on both
sides.

Which Rust to compare with matters:

- **ARM**: z-engine gets the crates' assembly field there, through `halo2-proofs`, and so does the comparison.
- **x86-64**: z-engine leaves the assembly field off. The second comparison turns it on, where the processor has ADX,
  and targets x86-64-v3, which Blood targets by default.
- **WebAssembly**: the flags are those of `scripts/build-wasm.mjs`. Without `no-vectorize-slp`, a field multiplication
  in Rust takes twice as long. Neither module has a name section. While both ship, a wallet downloads both.

For our own payments Blood is far ahead because the crates compute the commitment twice and multiply with a plain
windowed ladder there. The port computes it once and uses the endomorphism ladder.

## Open

- **Timing.** The port's inversions and its multiplications by the note's secrets take a time that depends on them. Rust
  is not constant-time throughout either (its ladder for the viewing key is not), but nobody has compared the two.
- **Blood is pre-alpha.** Its own documentation calls the ownership checker incomplete and its cryptography unaudited.
  ChaCha20 comes from its standard library; the rest is in this folder.
- **Memory.** Secrets are not wiped after use. The port holds 256 outputs at a time, where the crates hold a block of
  outputs times all keys, so it accepts larger inputs in WebAssembly than they can.
- **Threads.** Blood's WebAssembly is single-threaded. That is enough here, because each worker can load its own module,
  but it would hold back a prover.
- **Phones.** The workflow builds for Android and iOS and measures ARM servers and Macs, but no phone has run this yet.
