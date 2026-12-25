# Local Aleo proof timer

This experiment uses `crates/aleo-prover/tests/fixtures/transfer.json`, a **stand-in** for USDCx with a synthetic ledger and a pre-signed public fee. It cannot measure a real payment end to end. It has no wallet connection, signing interface, sponsor, RPC client or broadcast step. Only the setup files are kept in Cache Storage. The result is copied locally on request; it includes browser/device details, not transaction data.

See [the desktop baseline](RESULTS.md) for the measured stage budget. No phone measurements are implied.

## Run

From the repository root with the prover prerequisites in `crates/aleo-prover/README.md`:

```sh
pnpm install --frozen-lockfile
node scripts/fetch-aleo-setup.mjs
CARGO_BUILD_JOBS=1 nice node scripts/build-aleo-prover.mjs relaxed
node scripts/build-package.mjs aleo
node spikes/aleo-bench/serve.mjs
```

Open `http://127.0.0.1:8137/` in current Chrome. Pass another port to `serve.mjs` if needed. The server binds only to loopback. For USB debugging on your own Android device, `adb reverse tcp:8137 tcp:8137` makes the same URL available on the phone. Use a dedicated origin, not a wallet's origin. The site needs a secure context, cross-origin isolation and at least two threads. Devices reporting less than 3 GB of memory are refused. To support browsers without relaxed SIMD too, add `simd` after `relaxed` in the build command.

Tap **Run test**. Keep the tab visible. Stop if the phone gets hot. After **3 verified**, tap **Copy result**. Let the device cool before repeating with **CPU only**. Note the charging state and any background load. When comparing modes, repeat in alternating order with the same thread count and cache state. The first download is about 116 MB. A fresh browser profile or a new port isolates setup caching without clearing other data.

```sh
# Separate ephemeral server, low-memory refusal, stop/restart, three full Chromium proofs, clipboard and request checks
nice node spikes/aleo-bench/test.mjs
# Also exercise automatic GPU selection and fallback
nice node spikes/aleo-bench/test.mjs --auto
```

## Reading the result

- **Cold total** starts with a new worker, after loading the fixture and checking cache availability. It includes setup, program and fixture verifying key loading, all three key preparations and prepared run 1. `setupCached` reports whether all setup files were present, not whether they were valid. The prover checks their hashes. The WASM response uses `no-store`.
- **Prepared** measures a quote and a new, locally verified execution and fee proof using those keys. Inclusion is batched into execution. Runs 2 and 3 reuse the worker, not proofs or blinding randomness. The live clock covers the whole session. Do not sum the cold and prepared rows.
- **Startup** substeps overlap. Streaming compilation starts while the WASM downloads. Browser resource timings measure fetches; `wasmMs` includes streaming fetch, compilation and instantiation. `downloadsMs` spans the first setup request through the final response. It is null if there are no reported network requests. `wasmMiB` is the linear memory size after a proof, not process RSS.
- **Auto GPU** uses the package worker's normal correctness and speed trial. `device.adapter` describes the page's WebGPU probe, `gpuAccepted` the worker's decision, `gpuWindows` the work credited to the GPU per proof, and `gpuEnabled` its state afterward. An adapter alone is not evidence of GPU acceleration.

`timings.js` wraps the built wasm-bindgen entry point on this server only. The underlying WASM, Rayon and GPU workers, proof verification, setup and fallback logic are unchanged. `createWorker` deliberately disables the SDK's key-signing API. The server serves only a fixed set of GET paths and has no result endpoint.

## Reproduce the internal stage budget

The optional profiler builds a **separate copy** under `target/aleo-timing-*`. It needs `patch`, the same Rust/wasm-bindgen toolchain and the JS package build above. No profiler is included on the ordinary timer origin. Leave that server running; `test.mjs` starts and stops its own loopback server. After building, use the exact `export` line printed by the script, in a dedicated shell:

```sh
nice node spikes/aleo-bench/build-profile.mjs
# Paste the printed export line here, then:
: "${ALEO_BENCH_PROFILE:?set the profile directory name first}"
for turn in 1 2; do
  uptime
  nice node spikes/aleo-bench/test.mjs > "target/cpu-$turn.json" || break
  uptime
  nice node spikes/aleo-bench/test.mjs --angle-vulkan > "target/auto-$turn.json" || break
done
uptime
node spikes/aleo-bench/summarize.mjs target/{cpu,auto}-{1,2}.json
unset ALEO_BENCH_PROFILE
```

On Linux with network churn, prefix each test command with `unshare -Urn bash -c 'ip link set lo up; exec "$@"' bench` to isolate the browser and server. Use `--angle-vulkan` **only** for this local disposable Chromium profile on Linux with a Vulkan driver; it enables experimental WebGPU flags and selects Vulkan for ANGLE. Plain `--auto` uses browser defaults and may report software rendering. The package still has to accept the adapter. Compare `device.adapter.architecture`, `gpuAccepted`, `gpuEnabled` and `gpuWindows`, not just the requested mode. A result with no WebGPU adapter is grouped separately from one with a detected adapter.

Each `runs[].profile` separates `execution` (including inclusion) from `fee`. `totalMs` covers witness generation and the proof batch, not `verifyMs`. `msm`, `ntt` and `scale` contain durations of individual accelerated calls (`callsMs`) and the union of their intervals (`wallMs`), in ms. The clock is shared wall time (`Date.now()`), not CPU time. Tiny scalar fallbacks before the SIMD dispatch are not counted. The `ahpMs` rounds, including sumcheck work, **overlap** these calls. `SecondRound h_sum` is nested in `SecondRound`. Do not add nested timings or independent medians. The trace subscriber keeps only fixed span names and times. No tracing fields, events or transaction contents are reported. Compare like builds: instrumentation has overhead.

`summarize.mjs` also reads ordinary **Copy result** JSON saved in files. Give it complete verified sessions from the same physical device; browser-reported identifiers cannot distinguish identical devices. It prints one JSON line per comparable group. Each metric is a median except the maximum sampled WASM size and session/proof counts. `byPositionMs` is the median for each of the three run positions, not a thermal measurement.
