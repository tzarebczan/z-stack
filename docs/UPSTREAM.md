# Upstream dependencies and local patches

## Package aliases and pins

Rust dependency keys retain upstream API paths while Cargo resolves the published
Zakura package. For example, `use orchard::…` resolves `zakura-orchard`, not the
upstream `orchard` crate. Exact crypto pins match the wallet backend; do not mix
Zakura and upstream Orchard implementations in one wallet.

| Rust key | Published package | Pin | Owner |
| --- | --- | --- | --- |
| `orchard` | `zakura-orchard` | `=2.2.0` | workspace |
| `zcash_keys` | `zakura-keys` | `=2.2.0` | workspace |
| `zcash_primitives` | `zakura-primitives` | `=2.2.0` | workspace |
| `zcash_proofs` | `zakura-proofs` | `=2.2.0` | workspace, optional native proving |
| `zcash_client_backend` | `zakura-client-backend` | `0.2.0-rc.8` | workspace |
| `zcash_client_sqlite` | `zakura-client-sqlite` | `0.2.0-rc.8` | workspace, native |
| `pczt` | `zakura-pczt` | `0.1.0-rc4` | workspace, hardware/native |
| `sapling` | `zakura-sapling-crypto` | `=2.2.0` | z-engine |
| `jubjub` | `zakura-jubjub` | `=2.2.0` | z-engine, patched |
| `bls12_381` | `zakura-bls12-381` | `=2.2.0` | z-engine, patched |
| transitive pasta fields | `zakura-pasta-curves` | `2.2.0` | patched |
| `zcash_protocol` | `zakura-protocol` | `=2.2.0` | z-engine |
| `zcash_address` | `zakura-address` | `=2.2.0` | z-engine |
| `transparent` | `zakura-transparent` | `=2.2.0` | z-engine |

`Cargo.lock` fixes resolved versions for this application workspace. The manifest
is the compatibility policy; the lockfile is the full dependency graph. Review
both on a bump. Source projects: [Zakura Common](https://github.com/zakura-core/common)
and [wallet libraries](https://github.com/zakura-core/wallet-libraries).

## NU7 / NU8 consensus

Common **7.0.1-rc.3** carries the finalized schedules. Mainnet: NU7 at
**3,543,405** (ZIP 259), NU8 at **3,685,000** (ZIP 280, branch id `0x42e13092`).
No application-owned override remains in `z_engine::Network`; regtest heights
come from `Z_STACK_REGTEST_NU6_3` / `Z_STACK_REGTEST_NU7` /
`Z_STACK_REGTEST_NU8` and must match the validator's `NU6_3`/`NU7`/`NU8`
config keys.

### NU8 behavioural changes carried by the upgrade

- Transaction versions **1-6 are consensus-invalid** after NU8 activation;
  the builder emits v7 (`NhV5` sighash) and the Lightwalletd gRPC client
  negotiates HTTP/2 by default. Validators must run zakurad **1.10.1** or
  later (1.10.0 has no `NU8` config key; zcashd/zcashd-sidecar does not
  parse v7 coinbase).
- Shielding and change route to the **Ironwood** (OrchardZSA) pool from
  NU6.3; Orchard-to-Orchard cross-address construction is permanently
  disabled after NU6.3 (except same-address orchard self-sends). Shielded
  construction is refused entirely before NU6.3 activation, so pre-upgrade
  regtest fixtures must activate NU6.3 at height 2.
- **PQ transparent** (ZIP 333 family, Bonsai hash-based signatures) lands in
  wallet-libraries 0.2.0-rc.8 / `zakura-pq-keys` 0.2.0-rc.7. See
  `docs/PQ-TRANSPARENT.md` for the z-engine integration contract.
- zainod (through 0.10.1) cannot parse v7 transactions. Use
  [zingod](https://github.com/zingolabs/zingod) 1.3.0
  (`zingodevops/zingod` image) as the regtest/mainnet indexer.

## Build and integration boundaries

### Native historical tree-state compatibility

Local mainnet checks with Zakura 1.6.0 and Zaino 0.10.1 found that
`GetTreeState` could return gRPC `INTERNAL` for a historical height while
`GetBlock` at that height and `GetTreeState` by its block hash succeeded.
The returned tree state matched the requested height, network and display-order
block hash. This is a server selector compatibility issue, independent of the
pinned `zakura-client-backend` parser (0.1.0-rc7 at the time of that check; 0.2.0-rc.8 now).

`z-engine` handles this in `native/tree_state.rs`, without patching upstream
crates or selecting another endpoint. It first requests the exact height. On an
eligible remote gRPC error or an elapsed request timeout, it resolves that same
height with `GetBlock`, then requests
the tree state using the returned internal-order hash. It checks the block's
height and 32-byte hash, the tree state's height and display-order hash, the
selected wallet network when available, and all three native frontiers. A
successful malformed response is refused. The public frontier-fetch API has
no network argument; it checks a recognized network label and the explicit
local testnet/regtest selection, and preserves the caller's network/genesis checks.

Tonic 0.14.6 and tonic-prost 0.14.6 use `INTERNAL` for local framing/protobuf
failures as well as remote errors, and the protobuf mapping discards the error
source. The native channel therefore marks only eligible numeric statuses it
observes in actual `GetTreeState` response headers/trailers. It strips any
server-supplied provenance marker first and forwards data frames without
collecting them. The helper requires the marked code to match the returned
status. Local decode/framing failures, explicit refusals and unmarked connection
errors stop the lookup. Regressions include malformed successful wire data,
forged success markers and genuine remote error trailers.

Each RPC has a 15-second budget, the entire lookup has a 45-second deadline,
and each decoded response is limited to 4 MiB. This lookup does not move birthdays
or change transaction submission/rebroadcast policy. Native gRPC regressions cover the height-failure/hash-
success path, internal/display byte order, matching network labels, malformed
or foreign responses, response bounds and stalled requests.

Remove the compatibility branch only after the supported light-server versions
resolve the same historical heights directly and the typed native regressions
plus a bounded real historical restore pass without it. Rebuild both WASM
variants after changes to engine Rust sources, even though this module is native.

`z-engine` defaults to native SQLite/networking. `z-wasm` disables those defaults
and enables browser-safe scan, transaction, proving, and hardware features.
Threaded WASM adds `multicore`; Sapling proving parameter files remain separate.
The SDK archive includes prebuilt engines, so browser integrators do not need Cargo
or local patches. Direct Rust consumers are a separate integration path.

Cargo reads `[patch.crates-io]` from the **top-level** workspace. Depending on
`z-engine` from another workspace does not inherit these patches. A direct Rust
consumer must copy the three root patch entries with paths to this checkout's
`vendor/zakura/`, or deliberately use and verify published implementations.
See [Cargo's override rules](https://doc.rust-lang.org/cargo/reference/overriding-dependencies.html).
These crates are not currently a registry distribution from z-stack.

## wasm32 field optimizations

| Package | Changed code | Purpose |
| --- | --- | --- |
| `zakura-pasta-curves` | `arithmetic/fields.rs`, `fields/{fp,fq,portable,wasm32}.rs`, `fields.rs` | wasm32 multiply-accumulate and 29-bit Montgomery field backend |
| `zakura-bls12-381` | `util.rs`, `scalar.rs`, `wasm32.rs`, `lib.rs` | same optimization for the scalar field |
| `zakura-jubjub` | `util.rs` | wasm32 multiply-accumulate |

Baseline: published **2.2.0** archives from
`zakura-core/common` at `b6cf4cefe38fdccc6d2b0dc868f7d6ef01683413`.
Original patch revision: `05110ed3d95f0d005256348fc7652719a3b52b4c`.
All three retain MIT/Apache-2.0 licenses and copyright notices. Arithmetic
selection is gated on `target_arch = "wasm32"`; native production code is unchanged.
The WASM backend is also exercised natively by its test module.

The complete source is under `vendor/zakura/`. Standalone diffs and per-file
baseline hashes are under `patches/zakura/`. `pnpm check:patches` reverses each
patch in a temporary copy, compares every baseline file to the recorded hash,
applies the patch forward, and compares the resulting files byte-for-byte to
the untouched vendor tree. It uses matching Git patch context without whitespace
ignoring or three-way fallback. This offline gate catches inconsistent tree,
patch and manifest edits; it does not download crates.io or independently
establish that a mutually edited manifest/tree/patch is the published source.

To also verify separately obtained published archives:

```sh
pnpm check:patches --archives /path/to/cached-crates
```

The directory must contain `<package>-<version>.crate` for each manifest entry.
The checker compares the compressed archive's SHA-256 to the recorded digest
and its regular-file contents to the reversed baseline. It parses the archive
in memory without extracting paths. Obtain the archives through the manifest's
`https://static.crates.io/...` URLs and review archive digests against trusted
crates.io metadata when changing the baseline. The manifest and cache are trust
inputs, not signatures or an independent authenticity certificate.

No separate fork checkout or submodule is needed. Vendored sources and patch
manifests are the build inputs.

For an upstream contribution, start from the manifest's baseline. The diffs
apply to extracted crate archives with `git apply` from their parent directory;
adjust path prefixes to the upstream repository layout before proposing them.
Include native arithmetic tests, single-thread WASM and threaded WASM wallet
regressions, and [performance measurements](PERFORMANCE.md). Do not claim a
hardware-independent speedup from one benchmark. Remove a local patch only
when a compatible upstream release includes it and passes those same checks.

Future customization should first use a `z-engine` wrapper. If upstream changes
are unavoidable, keep the baseline, patch, license, tests, and removal criterion
in this ledger. Regenerate the manifest and diff together; never edit the
vendored tree without updating its reproducible patch.

## Aleo prover

`crates/aleo-prover` is a workspace of its own on snarkVM **5.1.0**. Four of its crates are patched under
`vendor/snarkvm/`, with diffs and baseline hashes under `patches/snarkvm/`; `pnpm check:patches` covers them like the
Zakura crates. Baseline: published 5.1.0 archives from `ProvableHQ/snarkVM` at
`bb9b59b564ab7da133800a279868e0a9f9529650`.

| Package | Changed code | Purpose |
| --- | --- | --- |
| `snarkvm-fields` | `fp_256.rs`, `fp_384.rs`, `wasm32.rs`, `aarch64/{mod,fp384}.rs`, `adx/`, `lib.rs` | wasm32 Montgomery multiplication with 64-bit products and fast `to_bigint()`; hand-tuned AArch64 inline-assembly 384-bit CIOS `mul`/`square`/`sub`/`neg`/`affine_add_step` for native ARM64 proving; dispatches to upstream ADX assembly in portable x86-64 builds only when both ADX and BMI2 are present |
| `snarkvm-algorithms` | `msm/variable_base/{mod,fast_g1}.rs`, `fft/{domain,mod,wasm32,fast_ntt}.rs` | hands large multi-scalar multiplications and transforms to `aleo-accel` on wasm32 (including fused coset NTTs and vectorized `Fr` ops), and provides native affine-batch Pippenger MSM (`fast_g1.rs`) and cache-blocked radix-4/8 NTT with shared twiddle layers (`fast_ntt.rs`); the MSM stores odd buckets in a single buffer and gives parallel workers disjoint slices |
| `snarkvm-algorithms` | `fft/{domain,polynomial/{dense,multiplier}}.rs`, `polycommit/kzg10/mod.rs`, `ahp/{matrices,indexer/circuit,prover}` | scales inverse transforms, multiplies pointwise, evaluates polynomials (chunked Horner), divides by monic linears, converts KZG bigints and evaluates matrices in parallel; buffers `Circuit::hash` writes and reindexes matrix columns once per circuit for all three matrices |
| `snarkvm-algorithms` | `ahp/prover/{state,round_functions/{first,prepare_third,third,fourth}}.rs`, `snark/varuna/varuna.rs` | sums the three matrices of the third round directly and combines them before multiplying, with fewer transforms and the same proofs; avoids cloning owned `FourthRound` matrix evaluations (`Cow`), uses vectorized `Fr` batch ops on wasm32, and accepts zero polynomials where no hiding is used |
| `snarkvm-algorithms` | `snark/varuna/{known_keys,varuna,mod}.rs`, `ahp/indexer/circuit_info.rs` | derives a proving key from the setup and a known verifying key, which it checks the circuit against; without the matrix evaluations that only the missing key's commitments need |
| `snarkvm-algorithms` | `large_jobs.rs`, `polycommit/sonic_pc`, `ahp/{ahp,matrices,indexer,prover}`, `snark/varuna/varuna.rs` | computes large polynomials when needed, runs large jobs in turn (`FirstRound`, `SecondRound`, `PrepareThirdRound`, `FourthRound`), interpolates owned row evaluations in place, defers `z_a`/`z_b`/`z_c` evaluation to `SecondRound` from `z_evals` and streams `h_sum` accumulation in `low-memory` mode, skips oversized `FFTPrecomputation` tables when native fast-NTT is active, and reconstructs `matrix_sumcheck_ab` on demand at opening time instead of retaining 12 `a_poly`/`b_poly` polynomials to limit peak memory for multi-record joins |
| `snarkvm-algorithms` | `interrupt.rs`, `msm/variable_base`, `fft/domain.rs` | ends a proof that was cancelled, in apps |
| `snarkvm-console-algorithms` | `src/bhp/hasher/mod.rs` | reduces `BHP_NUM_COMBINED_CHUNKS` from `4` to `2` (same lookup semantics, 64× smaller BHP precomputation table: cuts ~180 MiB linear memory and seconds of key-prep cold start) |
| `snarkvm-circuit-algorithms` | `src/bhp/hasher/mod.rs`, `src/pedersen/mod.rs` | skips redundant runtime `div_by_cofactor()` scalar multiplications on pre-validated constant BHP/Pedersen generator bases during circuit synthesis |

Changes that affect results only through speed or memory are gated on wasm32, native AArch64 or native x86-64 where appropriate.
None alters the transcript, the randomness that hides a witness, or verification. `accel/check` compares the arithmetic
with snarkVM's own. `crates/aleo-prover/tests/prover_arithmetic.rs` checks full MSM results and transforms across
multiple domain sizes, and `crates/aleo-prover/tests/mixed_sizes.rs` checks the serialized proof hashes.
`tests/transfer.rs`, `aleo-prover-native` tests, and `pnpm test:aleo-prover` prove and verify a
transfer natively and in Chromium.
The `varuna` tests of the patched `snarkvm-algorithms` pass, with the proofs of its snapshots unchanged. Only the size and
bytes of proving keys differ from what they expect, since those hold fewer powers. They are not in CI: they run on a copy
of the crate with a `[workspace]` table and `snarkvm-fields` patched like in `crates/aleo-prover/Cargo.toml`.

Remove `snarkvm-fields` once upstream has competitive wasm32 and AArch64 field arithmetic, `snarkvm-algorithms` once it
can take an external arithmetic backend and build keys without the published ones, and `snarkvm-console-algorithms` /
`snarkvm-circuit-algorithms` once upstream avoids oversized BHP lookup tables and redundant constant-base cofactor
divisions. A snarkVM update has to come with a new baseline, since proofs follow the network's consensus version.

## Known gaps (workarounds in z-engine)

| Gap | Workaround |
|-----|------------|
| Older Zaino `GetSubtreeRoots` protocols lack `ironwood = 2`. Ironwood subtree support depends on the server version and network. | Native sync requests Ironwood roots except on regtest. An InvalidArgument answer still becomes an empty stream in `LwdChannel`. `Z_STACK_SKIP_IRONWOOD_SUBTREES=1\|0` overrides this. The web pipe decides from its `--network` too, and the WASM client requests Ironwood roots except on regtest. |
| Zaino 0.10.0 `GetSubtreeRoots` calls `getblock` (verbosity 1) once per root, one at a time, under a 30 s × 4 stream deadline. On an archive node that is 0.2–1.5 s per historical root, so a request for every root from shard 0 on mainnet never completes. | Native requests roots from the scan-start shard, in small concurrent pages delivered in order, and waits at most 2 s once the scan is done. Worth an upstream Zaino fix: only the completing height and root are needed, and the validator's `z_getsubtreesbyindex` already returns both in milliseconds. |
| Zaino 0.8/0.10 regtest `SendTransaction` on local fixtures (`InternalServerError: error receiving data from backing node`) | On regtest, `NativeWallet` submits via Zebra `sendrawtransaction` (`LightServer::zebra_rpc_url`). The funded browser fixture uses the same guarded validator fallback; LWD submit remains the path for remote servers. |
| `zakura-client-sqlite` 0.1.0-rc7 and 0.2.0-rc.8 `FsBlockDb` lacks `BlockCache` | `FsBlockCache` in `z-engine` (`wallet-data/blocks/*.pb`) |
| sqlite orchard feature omits `pczt/io-finalizer` needed by migration | We enable `pczt` features ourselves for unification |
| Common packages share the **2.2.0** release | Wallet backend/sqlite rc7 and PCZT rc4 use the same Common family. Native enhancement and status queues are separate; private-routed work is never sent through a public transport. |
| `zakura-client-memory` is crates.io-reserved `0.0.0` | WASM uses `z-engine::web` snapshot + `scan_block` + in-memory shardtrees / `WalletWrite`. Do **not** take crates.io `zcash_client_memory` (upstream orchard). Swap the store when Zakura publishes the memory backend. |

Native selective shard scanning uses public `zakura-client-backend::data_api::ll::wallet::put_blocks_rows` (notes/txs) then hashes only birthday, marked, and tip shards. Not a fork.

## Private enhancement client

`z-enhance-pir` is a thin transport-neutral facade over the published
`zakura-pir-client =0.2.0-rc.9` (wallet-libraries) `enhance` feature: the only
served Enhance protocol, revision `ironwood-enhance-pir-v9-native-two-mask-m29`,
schema 11. It resolves `zakura-pir-protocol =0.2.0-rc.7` — the exact pin
`zakura-client-backend` uses for `EnhanceRecord` — so record types unify across
the decode and apply boundary. The frozen v7/q48 protocol and its vendored
client were retired at the NU8 cutover; the v7 server tooling was deleted
upstream and v7/v9 packings are mutually unintelligible. Offline tests use
`zakura-pir-query-server =0.2.0-rc.7`'s feature-gated `testing` module to
compose real two-mask server evaluation without live infrastructure. No upstream
source is patched.

## Native PIR qualification

Optional `z-engine/native-pir` pins [wallet-pir](https://github.com/valargroup/wallet-pir)
revision `c9262e8431b4caa7cf2e2c55edbf0084c1f2ddb2`. Its transparent-wallet,
transparent-events and transparent-filter crates define PIR, ledger and store
semantics; the [original MIT license](../licenses/upstream/wallet-pir-LICENSE)
is retained. This pin includes the content-failure and query-reaction repairs
through `17a5e6cc0a10063d87da7e8c6217d4bf6f13e7ce`. Its transitive registry
dependencies include `ipir-sp =0.1.0-rc.7` and `reinspiring =0.1.3-rc.1`.
No upstream source is patched. The narrowly scoped
`valar-spiral-rs` dev/test profile disables overflow checks for its intentionally
wrapping Barrett reduction, matching the pinned upstream profile.

The protocol accepts `transparent-shard-v12` and `transparent-shard-v13`, `/v2` routes, and the
`decoupled-2k-8k` and `decoupled-32k-32k` geometries. `PirTable::name()`
returns the wire table name, `directory` or `pages-<j>` for child 0 through 31.
`PirTable::kind()` returns the parameter kind, `directory` or `pages`.
The caller's transport must preserve that child distinction for queries and
setup cache entries. The native feature does not provide a browser transport.

`NativeWallet::sync_regtest_pir` is a Rust-only, bounded qualification API.
The caller supplies separate public filters/private transport and a regtest
chain snapshot independently accepted by its local node. A publisher signature,
map endpoint or cloud-scanned wallet database is not independent chain acceptance.
The API enrolls the existing native non-ephemeral transparent receiver scope,
including change and standalone imports only where enabled by the pinned wallet.
Derived receivers require their account birthday. Standalone imports have no
trustworthy creation-height bound, so they require publication history from
height one regardless of the account birthday. The current native build keeps
upstream standalone key import disabled. Coverage cannot raise these floors. Completion is explicitly
`complete-for-enrolled-scope`; it does not establish wallet-wide gap discovery.

An `ext_coffer_pir_*` hash-chained journal in the wallet SQLite database replays
upstream MemoryStore semantics. Every shard's history, coverage and pending work
commit together through `transactionally_with_extension`, using FULL synchronous
on that owned handle, a generation fence, native account/scope revalidation and
cancellation checks. The journal is limited to 16,384 operations and 64 MiB;
individual operations are limited to 8 MiB. Alteration, truncation, unknown schema,
limits, contradiction or write failure refuse advancement. Reopened report reads
refuse changed native scope/scanner state until another independently anchored
sync reconciles it. Every committed journal mutation after a final report
invalidates the current completion; a failed later attempt cannot restore it.
Journal replay and its head use one read snapshot.
Journal version 2 stores the complete run cursor, carried events, checked
fragments, immutable run cache, and content-failure counts. Setup entries bind
the page child. A setup mismatch durably removes only its matching cached setup.
Content failure returns incomplete `content-failed` status; failure counts survive
successful retries, new revisions, rollback, and reopening.

Version 1 journals return `native_pir_migration_required` before new discovery,
recovery replay, or receipt authorization. The SDK preserves the old journal,
head, canonical receipt, native wallet data, and unresolved intents. It does not
convert old page ordinals to run cursors, clear the journal, or recreate the
wallet. A compatible migration or separately accepted recovery of the existing
wallet remains required. Fresh disposable wallets can use version 2. Historical
funded qualifications at the previous pin do not qualify this dependency change.
Missing schema metadata also refuses an existing journal, head, or finalized
receipt. Initial offline setup can create a Pending marker before its journal;
only a single blocked marker with no receipt permits that initialization.
Schema metadata requires exactly one version row; extra rows refuse receipt
authorization and discovery without changing the wallet.
After reading bounded publication metadata, sync captures native scope and scanner
state in one read transaction. It checks all retained native hashes within the
independently accepted prefix, including fully/max scanned frontiers. A known
fork refuses reconciliation. An unscanned native baseline can qualify the separate
PIR ledger; a native island beyond the accepted prefix refuses without an overlap proof. The final report transaction revalidates chain height, fully/max
scanned block hashes, the accepted-anchor hash, retained prefix hashes and scan ranges. Concurrent native
advancement, rewind or same-height fork replacement refuses that report without
changing the journal or its in-memory state. Already committed PIR history and
coverage remain durable, with current completion absent until a successful sync.
The report persists a digest of that full scanner snapshot; status also refuses
later partial-island or queue changes. Older reports without this digest require
fresh reconciliation, while their committed ledger remains replayable. The
report's `native_scanned_height` is the backend's fully scanned frontier; the
wallet's existing last-filled-island status and balances are unchanged.
`RegtestAcceptedChain::with_context_identity` binds a canonical application
enrollment digest and the full independently accepted snapshot to the persisted
report. Call `regtest_pir_discovery_for` with the current enrolled chain/context;
the historical no-argument status cannot establish current enrollment freshness.
Unique script counts deduplicate scripts while identity and commit fences retain
every native account association. A stable `data.sqlite.ownership-lock` OS sidecar
protects the complete PIR transport/snapshot/store/status lifetime with a shared
lease. All native builds take an exclusive lease before database reset, incomplete
creation cleanup or interrupted-reset recovery changes the database. Both lease
acquisitions use nonblocking try-locks and return a bounded busy refusal. SQLite
connections close before their shared lease is released; the sidecar is never
renamed or removed by these paths. Reset can proceed after PIR exits and discards
this research journal. These advisory leases require cooperating current native
builds; older unfenced binaries and external file manipulation are outside this guarantee.

PIR confirmed history is separate from native history, balances, reservations and
spendability. Event records are not complete authenticated raw transactions and
must not be inserted as spendable UTXOs; native coinbase maturity continues using
the existing full transaction path. No plaintext address/txid fallback is added.
Production gates remain relational bounded storage, native gap discovery,
authenticated transaction enhancement, combined native/PIR reorg commits,
endpoint/privacy enrollment and actual macOS/Windows verification. WASM does not
enable this feature.

## Native public regtest scanning

`NativeWallet::scan_public_regtest_incremental` accepts the same caller-authenticated
genesis-based compact publication as `scan_public_regtest`. It verifies every
committed overlap hash and rejects a publication below the recorded native chain
height. A single native wallet transaction checks that maximum and fully scanned
boundaries agree, reconstructs persisted Sapling, Orchard and Ironwood frontiers,
checks their sizes against native boundary metadata and their roots against
persisted tree roots truncated at that exact commitment position, and scans only the suffix.
Prefetched complete subtree roots may extend beyond the scanned position;
they do not change the boundary root used for this comparison.
The pinned shardtree can prune rightmost unmarked leaves
while retaining a valid persisted root. If that prevents frontier extraction,
the API requires native trees to reach the boundary commitment positions,
then reconstructs commitment frontiers from the already authenticated full
prefix and requires their exact sizes and roots to match native tree state.
This recovery hashes prefix commitments; it does not trial-decrypt or write
prefix blocks again. Missing overlap, missing native roots and contradictory
commitments or sizes refuse resume. An identical prefix does not scan again. A divergent fork requires an explicit native rewind/reset.

The bounds remain 320 blocks and 128 MiB for the full publication, with regtest
birthday one and the exact native activation schedule. This reduces repeated
local trial decryption and tree writes (with prefix commitment hashing when
native frontier leaves were pruned); it does not reduce publication download
size, authenticate the publisher's chain independently, enable transparent
lookup, or establish an unbounded production scanner. Tests compare encrypted
Orchard notes, nullifiers, frontiers, balances and spending witnesses after full
scan versus suffix/reopen, and cover no-op, rewind/reorg and SQL rollback.
