# Performance tuning

Sync and proving costs depend on the wallet birthday, note history, browser,
available memory and chain provider. Measure your application's workload rather
than relying on timings from another wallet or device.

## Browser runtime

The SDK provides single-threaded and threaded WASM engines. Threaded mode needs
SharedArrayBuffer and cross-origin isolation; use the single-threaded fallback
when those requirements are unavailable. See [hosting requirements](INTEGRATION.md)
and [setup diagnostics](DIAGNOSTICS.md). Test production asset paths and headers,
not only the development server. Physical mobile memory and background/resume
behavior remain incompletely tested; see [support](SUPPORT.md).

Ordinary updates of 32 compact blocks or fewer decrypt on the scan worker without
waking Rayon. Larger batches use parallel scanning when available. This does not
resize the worker pool; download, finalization and persistence still consume work.
Keep previously saved history visible while sync updates it, and use wallet
events for progress rather than replacing activity with a loading screen.

## Proving preparation

`createWallet({ prewarmProvingKey: false })` disables automatic proving-key
preparation after funded scans. `wallet.setPrewarmProvingKey(enabled)` changes
future preparation; it cannot interrupt a WASM build already running. Preparation
is enabled by default, and concurrent requests share one job per worker. A send
can still prepare its required proving key on demand. Disabling warm-up trades
background work for additional latency on the first payment.

With a threaded scan worker, proving can reuse that worker's built trees and
Rayon pool. Single-threaded scanning uses the separate prove worker. Keep proving
off the UI thread and show its progress; do not initiate a second payment because
a proof takes longer than expected.

## Native CPU budget

Native scanning and multicore proving share a process-wide Rayon pool. Wallet
creation, restoration and opening initialize it before wallet work. The default
uses half the available logical CPUs, rounded down, with a minimum of one and a
maximum of eight. This leaves capacity for the application and other processes;
it is a responsiveness default, not a throughput benchmark.

Set `RAYON_NUM_THREADS` to an integer from 1 to 64 before starting the process,
or configure the Rust API before opening a wallet:

```rust
use z_engine::native::initialize_native_threads;

let pool = initialize_native_threads(Some(8))?;
assert_eq!(pool.threads, Some(8));
```

Explicit API configuration takes priority over the environment. A live pool
cannot be resized; restart to change its budget. When an embedding application
already owns the global Rayon pool, default initialization preserves it and
reports `threads: None`, since the SDK cannot establish its limit. An explicit
API request in that situation fails instead of claiming to have applied a limit.

Each engine subprocess has its own pool. Avoid simultaneous unnecessary scans
across subprocesses and include all active engines when measuring CPU use.
Thread count limits parallelism, not CPU time: one worker can still occupy a
core continuously. The SDK does not configure your Tokio runtime. The native
CLI uses four Tokio workers; an embedding application controls its own async
runtime separately. Browser `threads` configuration and defaults are unchanged.

## Persistence and memory

Snapshots retain valid commitment trees so reload can avoid rebuilding them.
Checkpoint writes coalesce and reuse unchanged chunks. An unchanged session
revision can skip serialization while still checking the saved wallet's identity
and revision. Quota errors preserve the last committed snapshot; unsaved progress
is not durable. See [storage](STORAGE.md) and [sync design](SYNC.md).

Large history and snapshot hydration can still require substantial memory.
Use the saved preview for initial rendering, avoid redundant full-history copies
in your UI, and test storage eviction and tab navigation on your target devices.

## Measure without collecting wallet data

Measure cold startup, initial sync, a caught-up block update, save/reload and the
first proof separately. Record the source revision, engine hashes, browser/OS,
runtime mode, thread count, provider and fixture size. Compare identical disposable
fixtures, run repeated samples without concurrent builds, and distinguish CPU,
network, storage and end-to-end latency. Do not log phrases, viewing keys, decrypted
history, transaction IDs or raw errors to obtain timings.

Field arithmetic patches are gated to wasm32 and include reproducible baseline
hashes and tests. See [the dependency ledger](UPSTREAM.md). Validate both WASM
variants and native arithmetic before changing them; benchmark results are not
hardware-independent speed guarantees.

### Native bridges with 500-block pages

A wallet host providing verified pages at heights 1–500, 501–1000 and so on
can opt in with `NativeWalletSource::with_paged_block_reads()` if the bridge
supports ten simultaneous page reads. The scanner clips the first range to
the wallet cursor, then ends ranges on page boundaries. Five 1,000-block
requests can be in flight. Other supplied sources keep the conservative
schedule. This setting has no effect on source binding or verification.
