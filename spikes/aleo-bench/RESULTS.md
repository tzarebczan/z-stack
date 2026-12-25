# Pixel 11 Pro XL & Desktop fixture baselines

## Pixel 11 Pro XL baseline (`6aa1409`, 24 Dec 2026)

Device: **Pixel 11 Pro XL** (Android, Chrome 159, 7 cores, 8 GB RAM, `img-tec` PowerVR GPU, cross-origin isolated), `relaxed` build, `Fma` kernel, 7 threads, profiled build (`59b9ef04`).

- **Real-wallet baseline (`cofferwallet.com`, private USDCx `$0.50` first send):** **31 s** ("Proven on this device and sent in 31 s", confirmed 2.3 s later).
- **Target (3×):** **≤ 10.0 s** cold send, **≤ 5.7–6.0 s** prepared proof.

| Session | Setup cached | GPU requested / accepted | Cold (s) | Prepared 1 / 2 / 3 (s) | GPU trial (s) | Max WASM (MiB) |
|---|---|---|---:|---|---:|---:|
| Auto GPU (cool) | no (91 MB) | auto / **false** (0 windows) | 41.470 | 17.265 / 17.207 / 17.656 | 1.473 | 1,137 |
| CPU only (warm) | yes | off / false (0 windows) | 32.260 | 19.266 / 18.721 / 19.003 | — | 1,077 |

Key findings from Pixel 11 Pro XL stage profile (Auto cool run 2 = 17.207 s / CPU warm run 2 = 18.721 s):

| Stage (prepared transfer) | Cool (s) | Warm (s) | Share |
|---|---:|---:|---:|
| **Execution total** | **15.594** | **17.066** | **90.6%** |
| ↳ Transfer witness | 0.834 | 0.884 | 4.8% |
| ↳ Inclusion witness | 0.143 | 0.151 | 0.8% |
| ↳ Execution proof batch | 14.617 | 16.031 | 84.9% |
| ↳↳ 15 MSM calls (nested) | **10.873** | **11.969** | **63.2%** |
| ↳↳ 60 NTT calls (nested) | **1.900** | **2.145** | **11.0%** |
| ↳↳ 30 scale calls (nested) | 0.188 | 0.229 | 1.1% |
| ↳↳ AHP FourthRound (nested, includes NTT/scale) | 1.829 | 2.079 | — |
| ↳↳ AHP ThirdRound + PrepareThird + SecondRound | 0.794 | 0.893 | — |
| ↳ Verify execution | 0.050 | 0.047 | 0.3% |
| **Fee total** | **1.503** | **1.551** | **8.7%** |
| ↳ Fee witness | 0.146 | 0.151 | 0.8% |
| ↳ Fee proof batch (11 MSM: 1.013/1.055 s, 30 NTT: 0.129/0.128 s) | 1.357 | 1.399 | 7.9% |
| ↳ Verify fee | 0.049 | 0.044 | 0.3% |
| **Total MSM (exec + fee, 26 calls)** | **11.886** | **13.024** | **69.1%** |
| **Total NTT + scale (90 + 45 calls)** | **2.232** | **2.519** | **13.0%** |
| **Cold overhead (cached setup)** | | | |
| ↳ Worker & setup (4.39 s WASM fetch [no-store], 0.82 s setup, 0.60 s calibrate, 0.32 s init, 0.26 s pool) | 6.668 | — | — |
| ↳ Key prep (Inclusion 2.52 s + Fee 2.42 s + Transfer 1.36 s) | **6.291** | — | — |

**Critical finding:** `img-tec` PowerVR GPU on Pixel 11 Pro XL was **rejected** by `tryGpu` after 1.473 s (`gpuAccepted: false`, 0 GPU windows).

---

## Desktop fixture baseline (`6aa1409`, 24 Dec 2026)

Host: Ryzen 9 5950X (32 logical CPUs), Linux, Chromium 149 headless, 8 WASM threads, `relaxed` (`Fma`), load 60–103.

| Mode | Profiled | Cold (s) | Prepared 1 / 2 / 3 (s) | Prepared median (s) | GPU windows | Max WASM (MiB) |
|---|---|---:|---|---:|---:|---:|
| CPU only | no | 31.562 | 17.626 / 18.896 / 19.423 | **18.896** | 0 | 1,092 |
| CPU only | yes | 26.148 | 16.249 / 18.583 / 19.187 | **18.583** | 0 | 1,161 |
| Auto (RDNA 4 Vulkan) | yes | 26.914 | 11.827 / 11.400 / 8.087 | **11.400** | 241 | 1,183 |

---

## Hill-climbing log (WASM Round 1, 24 Dec 2026)

### Micro-experiments (reverted — did not beat baseline)
- `fma::fq` 48-bit Karatsuba (interleaved `p0/p1/p2`): `time_msm(2^16)` **1.172×** (slower — register spilling on 16-XMM x86-64). Reverted.
- `fma::fq` 48-bit Karatsuba (sequential `p0/p2/p1`): `time_msm(2^16)` **1.092×** (still spilled). Reverted.
- `fma::fq` 48-bit sliding CIOS (`t[0..9]`): `time_msm(2^16)` **1.309×** (prevented full loop unrolling). Reverted.
- `fma::fq` `#[inline(never)]` on `mul`/`sqr`: `time_msm(2^16)` **1.086×** (stack sret overhead). Reverted.
- `msm.rs` caching `(x1, x2)` in `Scratch` with `BATCH=256`: `time_msm(2^16)` **1.051×** (extra scratch traffic + 2× inversions). Reverted.
- `msm.rs` `48-bit + j=0 skip` schoolbook: `time_msm(2^16)` **0.991×** (<3% threshold, neutral). Reverted.
- `gpu-shader.ts` `WORKGROUP=128` vs `256` vs `64` (28×14-bit packed `array<u32, 12>`): `128` (`61.1 ms`) & `256` (`59.8 ms`) beat `64` (`64.8 ms`); kept `128` (safe for all adapters).

### Kept wins (Round 1)
1. **WebGPU shader rewrite (`packages/aleo/src/gpu-shader.ts`, `gpu.worker.ts`, `accel/src/gpu.rs`):**
   - Packed `Fe = array<u32, 12>` (48 B instead of 120 B) + reused 4 scratch `Fe`s (`8 Fe` vs `19 Fe` in `main` = **~6× lower register pressure** for mobile PowerVR/Mali/Adreno).
   - 28×14-bit limbs (radix `2^392`) with constant-index unrolled `mul` & dedicated CIOS `sqr` (eliminates dynamic `(*a)[i]` indexing that forced scratch DRAM spills on GPU compilers; ~15% fewer MADs, ~25% fewer on `sqr`).
   - `ADDITIONS = 1 << 20`, coalesced final `copyBufferToBuffer` onto last `reduce` submit, `WORKGROUP = 128`, 112 MiB mobile GPU base cache on ≥6 GB phones (holds both `powers_of_beta_g` and `shifted_powers_of_beta_g` without evictions).
   - Standalone RDNA 4 GPU microbench (`N=262144, 17 windows`): **137.7 ms → 61.1 ms (2.25× faster!)**; `N=65536, 19w`: **38.1 ms → 18.2 ms (2.09× faster!)**.
2. **CPU MSM parallelization (`crates/aleo-prover/accel/src/msm.rs`):**
   - Parallelized `weigh()` large levels (`add_all_par`) + reduced `TASK` from `1 << 14` to `1 << 12` for smoother work-stealing on big.LITTLE phone CPUs.
3. **Fused coset NTT + vectorized `Fr` AHP ops (`accel/src/{ntt,fr_ops,lib}.rs`, `vendor/snarkvm/.../{domain,fourth,third}.rs`):**
   - `transform_coset` fuses forward/inverse coset scaling into NTT unpack/pack passes (eliminated all **45 `scale_by_powers` calls** per proof).
   - Vectorized `fr_batch_inversion_and_mul`, `fr_cross_products_unscaled`, `fr_mul_assign_unscaled`, `fr_sub_scaled`, `fr_lincomb3` using 2-lane SIMD `FrKernel` + folded Montgomery radix factor `c` into subsequent IFFT scales at zero extra cost.
   - Passed full `accel/check` parity against snarkVM on both `Int` and `Fma` kernels.
4. **Fast deterministic `calibrate()` (`accel/src/lib.rs`, `crates/aleo-prover/src/wasm.rs`):**
   - Single-threaded 20k `fq::mul` loop instead of 24 threaded MSMs: **595–965 ms → 35–38 ms** (zero thread-pool jitter).

### Desktop verification (`aleo-timing-5poonW`, load 60–63, 8 threads)

| Metric | Baseline (`6aa1409`, load 60–68) | Round 1 (`4f6bc289`, load 60–63) | Speedup |
|---|---:|---:|---:|
| CPU Prepared median | 18.58 s | **11.67 s** (run 2: 10.85 s) | **1.59×** |
| GPU Prepared median (RDNA 4) | 11.40 s | **7.80 s** (run 3: 7.05 s) | **1.46×** (2.38× vs CPU base) |
| CPU MSM (26 calls) | 11.17 s | **7.85 s** | **1.42×** |
| GPU MSM (26 calls) | 5.43 s | **3.75 s** | **1.45×** |
| NTT + scale | 2.35 s (90+45 calls) | **1.44 s** (90+0 calls) | **1.63×** |
| Exec `FourthRound` | 3.93 s (CPU) / 1.98 s (GPU) | **1.11 s** / **1.18 s** | **1.7×–3.5×** |
| `calibrationMs` | 595–965 ms | **35–38 ms** | **17×–25×** |
| `trialMs` (GPU) | 804 ms | **447 ms** | **1.80×** |
| Max WASM linear memory | 1,161 / 1,183 MiB | **1,122 / 1,168 MiB** | lower |

---

## Final results — WASM + WebGPU + Native ARM64 (`perf/aleo-prover-3x`, 25 Dec 2026)

### Summary of wins kept after Round 1
1. **Adapter-aware Hybrid XYZZ + 3-pass Kaliski-GCD WebGPU pipeline (`packages/aleo/src/{gpu-shader,gpu.worker}.ts`, `accel/src/{gpu,msm}.rs`):**
   - Replaces projective Jacobian multi-pass GPU bucket reduction with single-dispatch XYZZ mixed addition (`LONGEST = 128` bucket splitting) + 3-pass Kaliski Binary Extended GCD batch normalization to compact 96-byte affine points.
   - **Desktop hardware GPUs (AMD/NVIDIA/Apple/Intel):** `dot4U8Packed` (DP4A) 4-byte-step Comba FIPS + single-call-site state machine (`6.54 ms` on RDNA 4 vs `26.0 ms` for 12×32 direct — **3.98× faster**).
   - **Mobile & software GPUs (PowerVR `img-tec`/Mali/Adreno/SwiftShader):** `24×16-bit` direct unrolled scalar CIOS (`wg=64`, `187 ms` on Pixel 11 Pro XL PowerVR, ~12 ms cached compile) — flipped Pixel 11 Pro XL from **`gpuAccepted: false` → `true`** (`share: 0.374`, `119–142` GPU windows per proof).
   - **Batch normalization:** always uses compact `24×16-bit` CIOS for fast compilation across hardware and SwiftShader.
2. **Cold-start, key-prep & memory overhaul (`prover.worker.ts`, `vendor/snarkvm/{snarkvm-console-algorithms,snarkvm-circuit-algorithms,snarkvm-algorithms,snarkvm-fields}`):**
   - Overlapped `initThreadPool` + setup loading, early GPU worker spawn, non-blocking GPU init cap, and `CacheStorage` GPU verdict cache (`Worker and setup`: `12.3 s → 3.59 s` on Pixel; `2.27 s` on desktop).
   - `BHP_NUM_COMBINED_CHUNKS: 4 → 2` in `snarkvm-console-algorithms` (64× smaller BHP table, **-182 MiB WASM RAM** `1,281 → 1,085 MiB`) and skipped ~2,300 redundant constant-base `div_by_cofactor()` calls in `snarkvm-circuit-algorithms` (`Inclusion key`: `2.52 s → 0.68 s` [**3.7×**], `Fee key`: `2.42 s → 0.41 s` [**5.9×**]).
   - Buffered 64 KB `Circuit::hash`, coarse `with_min_len(512)` in `into_matrix_helper`, division-free pre-reindexed `columns` + 2-wide SIMD `fr_mul_row_col_val`, fast `Fp256::to_bigint()` `0`/`1`/`reduce_one`, parallel chunked Horner `DensePolynomial::evaluate`, parallel 2-pass `divide_by_monic_linear`, parallel KZG `convert_to_bigints`, and zero-clone `Cow` `FourthRound` (`-48 MB` memcpy).
3. **Native ARM64 backend (`snarkvm-fields/src/aarch64/{mod,fp384}.rs`, `snarkvm-algorithms/src/{msm/variable_base/fast_g1.rs,fft/fast_ntt.rs}`):**
   - Hand-tuned AArch64 inline-assembly 384-bit CIOS `mul`/`square`/`sub`/`neg` + fused `affine_add_step` (6 muls + 5 subs, loading modulus once).
   - Native affine-batch Pippenger MSM (`fast_g1.rs`, dynamic load-balanced window slices) + cache-blocked radix-4/8 NTT (`fast_ntt.rs`).

### Reverted experiments (measured slower)
- WASM `fma_fq48` 48-bit 4+4 Karatsuba + `BATCH=256` + `c_gpu=14` + `window_bits(8*m)`: regressed Pixel `execMsm` by ~775 ms (`6.88 → 7.66 s`). Reverted to 51-bit schoolbook `fma.rs` + `BATCH=512` + `14*m` + `c_gpu = c_cpu`.
- In-thread multi-bucket affine GPU shader & `var<workgroup>` SRAM bucket storage: slower on both RDNA 4 (`100–153 ms`) and PowerVR (`1.8–2.9 s`).

### End-to-end measured results (3 verified proofs per session)

| Target & Mode | Cold (s) | Prepared (s) | Key prep (s) | Max WASM (MiB) | GPU accepted | Speedup vs baseline |
|---|---:|---:|---:|---:|---|---|
| **Pixel 11 Pro XL — WASM Baseline (`6aa1409`)** | 41.47 | 17.21 cool / 18.72 warm | 6.29 | 1,137 | false (0w) | 1.00× |
| **Pixel 11 Pro XL — WASM Final (`Qaqto6`)** | **18.95** | **12.89–13.06** | **2.27** | **1,085** | **true (119–142w)** | **2.19× cold / 1.34×–1.45× prepared** |
| **Pixel 11 Pro XL — Native ARM64 APK (`v7`)** | **10.03** | **8.31** | **1.21** | — (native) | CPU only | **4.14× cold / 2.07×–2.25× prepared vs WASM** |
| **Desktop RDNA 4 — WASM Baseline (`6aa1409`)** | 26.91 | 11.40 GPU / 18.58 CPU | — | 1,183 | true (241w) | 1.00× |
| **Desktop RDNA 4 — WASM Final (`Qaqto6`, 16t)** | **11.60** | **5.29** (load ~50) | **3.02** | **1,151** | **true (241–248w)** | **2.32× cold / 2.16× GPU / 3.51× vs CPU** |

All 4 production WASM variants are under the 25 MiB (`26,214,400` B) cap:
- `relaxed`: `25,662,244` B
- `relaxed-single`: `25,389,326` B
- `simd`: `24,949,293` B
- `simd-single`: `24,764,375` B

### Peak WASM RAM reduction (well under 1 GiB for iOS Safari / 4–6 GB devices)
Added a follow-up memory pass targeting the 1 GiB iOS Safari WebAssembly heap ceiling:
1. **Drop `a_poly`/`b_poly` in `FourthRound` & reconstruct combined `matrix_sumcheck_ab` at opening time** (`fourth.rs`, `ahp.rs`, `matrices.rs`, `varuna.rs`): avoids retaining 12 large matrix polynomials (~144 MiB) across rounds 4–5 and replaces them with a single combined polynomial grouped by domain size (`<= 16 MiB` scratch), computed after `FifthRound` drops `lhs_polynomials`.
2. **Early `row`/`col` drop in `FourthRound`** + **`LargeJobs` in `FirstRound` & `SecondRound`** (`first.rs`, `second.rs`, `fourth.rs`): eliminates simultaneous peak allocations during round 1–2 and round 4 IFFTs.
3. **1-slot `BASE_CACHE` + sequential outer window loop + 16-FMA Barrett `fma::fq::load_mont`** (`accel/src/{msm,fma,kernel}.rs`): caps converted SRS cache to 1 array (64 MiB max instead of 128 MiB), keeps per-window bucket/sort scratch to ~5 MiB instead of 18× simultaneously, and cuts `Fma` base conversion cost ~8×.
4. **`MAXIMUM_PAGES` fallback down to 1 GiB (`16384` pages)** in `packages/aleo/src/prover.worker.ts`.

**Verified under a hard 1 GiB (`maximum: 16384` pages) `WebAssembly.Memory` cap in Chromium:**
- `relaxed` (7 threads): **peak `806 MiB`** (down from **`1,072 MiB`**, **-266 MiB**; baseline was **`1,137–1,183 MiB`**, **-331 to -377 MiB total!**), verified proof (`id` matches).
- `simd` (7 threads): **peak `793 MiB`**, verified proof (`id` matches).
- Also cuts native `low-memory` (Android/iOS) peak RAM by dropping `a_poly`/`b_poly` and avoiding oversized `FFTPrecomputation` tables (`domain.rs`).

---

# Earlier desktop fixture baseline (`0ba3a7b`, before #138)

Host: Ryzen 9 5950X (32 logical CPUs), Linux, Chromium 149 headless, 8 WASM threads, relaxed SIMD, Fma. GPU sessions: AMD RDNA 4 via ANGLE Vulkan. `0ba3a7b`, with timing spans in a separate build. One-minute host load ranged from 54 to 69 at session boundaries. These are **existing** execution modes, not a change to the prover. Shared host load, shader caching and the small sample limit the comparison.

Each session used a fresh browser profile, a loopback server and no external network. Cold is through verification of the first transfer and fee. Prepared is quote through verification with the same worker and keys. All 12 proofs passed. The fixture does not time signing, sponsor/RPC latency, submission or confirmation.

| Session in order | Cold (s) | Prepared 1 / 2 / 3 (s) | GPU trial (s) | GPU windows by run |
|---|---:|---|---:|---|
| CPU only | 22.783 | 13.436 / 14.445 / 16.218 | — | 0 / 0 / 0 |
| Auto | 25.481 | 11.495 / 9.797 / 9.859 | 0.681 | 236 / 239 / 244 |
| CPU only | 28.578 | 17.953 / 18.722 / 17.357 | — | 0 / 0 / 0 |
| Auto | 21.566 | 10.198 / 9.259 / 9.818 | 1.551 | 155 / 229 / 243 |

Prepared median was 16.79 s on CPU and 9.84 s with Auto, a 1.71× ratio. Cold times overlapped. The largest difference was in multi-scalar multiplication (MSM). Even in the faster mode, work outside MSM took several seconds. These measurements do not establish a path to a 5 s phone payment.

| Median per prepared transfer (s) | CPU | Auto |
|---|---:|---:|
| Transfer witness | 0.872 | 0.941 |
| Inclusion witness | 0.176 | 0.211 |
| Transfer and inclusion proof batch | 14.116 | 7.759 |
| Verify execution | 0.041 | 0.041 |
| Fee witness | 0.156 | 0.140 |
| Fee proof | 0.997 | 0.787 |
| Verify fee | 0.033 | 0.027 |
| Within both batches: 26 accelerated MSM calls | 10.771 | 4.226 |
| Within both batches: 105 accelerated transforms | 2.532 | 2.384 |

The last two rows are nested. Parallel calls of the same kind count once over their common interval. Medians are independent. Maximum observed WASM linear memory after proving was 1,142 MiB on CPU and 1,203 MiB with Auto, not peak process memory.

For one cold CPU example (session 1), worker and setup took 2.333 s, including 1.975 s of setup downloads and 0.221 s of streaming WASM initialization **in parallel**. Program and verifying key took 0.026 s; inclusion, fee and transfer keys took 3.047, 2.581 and 1.360 s. The first quote took 0.027 s and proving with verification took 13.409 s. Preparing keys before pressing Send can move that cost out of the measured wait; the wallet may already have done so.

See [the reproduction steps](README.md#reproduce-the-internal-stage-budget). Default headless Chromium may expose no adapter or SwiftShader. An earlier software-renderer session declined GPU use and is excluded from this hardware comparison.
