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
| `wasm.mjs` | The comparison of the two WebAssembly modules, which `module.mjs` loads |
| `blocks.mjs` | The comparison on real mainnet blocks, at the heights in `blocks.json` |
| `gate.mjs` | The gate: builds, tests, compares and times all of it |

## When Blood takes over

`node gate.mjs` checks the first three points for the machine it runs on. `node blocks.mjs` checks only the
trial-decryption part of the fourth. The `blood-parity` workflow runs both on x86-64, ARM and Apple silicon.
Blood may replace Rust on a target when all of these hold there:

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
| native, Rust as shipped | tx-2 | 82.14 | 54.25 | 0.66 |
| native, Rust as shipped | tx-16 | 58.95 | 40.12 | 0.68 |
| native, Rust as shipped | batch-100 | 49.97 | 40.77 | 0.82 |
| native, Rust as shipped | batch-1024 | 66.26 | 52.58 | 0.79 |
| native, Rust as shipped | ours-2 | 672.20 | 189.49 | 0.28 |
| native, Rust for x86-64-v3 with assembly | tx-2 | 77.05 | 54.24 | 0.71 |
| native, Rust for x86-64-v3 with assembly | tx-16 | 69.88 | 51.29 | 0.73 |
| native, Rust for x86-64-v3 with assembly | batch-100 | 54.85 | 52.10 | 0.95 |
| native, Rust for x86-64-v3 with assembly | batch-1024 | 56.42 | 51.10 | 0.89 |
| native, Rust for x86-64-v3 with assembly | ours-2 | 499.19 | 148.70 | 0.30 |
| WebAssembly | tx-2 | 173.17 | 153.18 | 0.88 |
| WebAssembly | tx-16 | 151.53 | 142.93 | 0.94 |
| WebAssembly | batch-100 | 140.56 | 132.92 | 0.94 |
| WebAssembly | batch-1024 | 145.78 | 132.37 | 0.91 |
| WebAssembly | ours-2 | 1574.09 | 505.64 | 0.32 |
| WebAssembly | bytes | 428434 | 353341 | 0.82 |

Compare within a row only: this processor changes its speed by up to a third while it runs. Both sides take turns, and
the last column is the median over the turns, which takes out most of that but not all.

The `blood-parity` workflow measured these ratios to the shipping Rust on GitHub's machines on the same day, all at
parity or better:

| Machine | tx-2 | tx-16 | batch-100 | batch-1024 | ours-2 |
|---|--:|--:|--:|--:|--:|
| x86-64 server, native | 0.67 | 0.69 | 0.79 | 0.77 | 0.28 |
| ARM server, native | 1.00 | 1.01 | 0.94 | 0.90 | 0.39 |
| Mac with Apple silicon, native | 0.94 | 0.99 | 0.97 | 0.94 | 0.37 |
| ARM server, WebAssembly | 0.87 | 0.91 | 0.92 | 0.89 | 0.35 |

One miss is known: on a busy AMD Ryzen 9 5950X, `batch-100` took 8% longer than the Rust build with assembly, which no
wallet ships. It took 17% less time than the Rust that ships.

z-engine scans the outputs of one transaction at a time, as in `tx-2` and `tx-16`, on the web and in its selective
native scan. `scan_cached_blocks`, which it uses near the tip, gathers 100 outputs first. These are payments between
strangers; in `ours-2` each of the two keys gets one. What a scanner does with blocks and trees is left out on both
sides.

### On real blocks

`blocks.mjs` scans four ranges of 2,000 mainnet blocks: Orchard's first, some of 2024, the change to Ironwood, and
recent ones. The extracts contain 31,320 Orchard and 18,021 Ironwood outputs. Neither side finds a payment to
the test wallet in those 49,341 outputs. With payments inserted, both sides find all 1,231 insertions and agree
byte for byte. Native Rust checks their fixture positions, keys and values, then sums receipts by account. The
fixtures restart from the same seed in each range. These are not 1,231 distinct payments or a wallet balance.
The comparison ran natively on all three machines and in WebAssembly on both Linux machines.

`blocks.json` pins the extracted bytes and the complete native scan pack, including the inserted payments and
expected results for both batch layouts. On a fresh fetch, the script also checks the last block hash and compares
output counts with the tree growth reported by the same server. This does not independently verify the chain.
A cache hit checks the extracts, not block hashes. Pass `--server https://zec.rocks:443` to fetch again.

[Measured on GitHub](https://github.com/tzarebczan/z-stack/actions/runs/51630432315) on the unmodified blocks,
with four keys for two accounts. Each transaction contributes one record per pool it uses. Gathering stops after
a record brings a pool to at least 100 outputs, or at the end of the range. Ratios are Blood time / shipping Rust time.

| Machine | One record at a time | Gathered by pool |
|---|--:|--:|
| x86-64 server, native | 0.62 to 0.66 | 0.70 to 0.72 |
| ARM server, native | 0.94 to 0.96 | 0.86 to 0.89 |
| Mac with Apple silicon, native | 0.83 to 0.96 | 0.83 to 1.01 |
| x86-64 server, WebAssembly | 0.85 to 0.88 | 0.82 to 0.85 |
| ARM server, WebAssembly | 0.82 to 0.86 | 0.85 to 0.88 |

This is the scan only. What a wallet does with it afterwards, such as finding spent notes, is not part of the port.

### Which Rust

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
