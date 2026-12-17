# Transparent PIR: deferred rc.8 migration

## Status

Transparent-PIR client settlement in `z-engine` is **deferred and non-functional
on the zakura 0.2.0-rc.8 train**. The ten integration/projection tests that
exercise it are `#[ignore]`d in-tree with this document as the reference:

- `native/wallet/transparent_pir_host_reorg_tests.rs` (3 tests)
- `native/wallet/transparent_pir_source_tests.rs` (5 tests)
- `native/wallet/transparent_pir_integration_tests.rs` (1 test)
- `native/wallet/transparent_pir.rs` (`sparse_projection_preserves_mined_height_...`)

The non-PIR transparent path (public lightwalletd `GetAddressUtxos` discovery,
the bounded UTXO refresh in `native/transparent_refresh.rs`, and shielding) is
unaffected and fully tested. NU8 shipping must not block on this migration.

## Why it broke

`zakura-client-sqlite` rc.8 routes every wallet write through
`WalletDb::transactionally` / `transactionally_with_extension`, which owns a
`transparent_pir_session.transaction()` journal committed after the SQL commit.
Writes that queue transparent lookups inside a caller-owned `rusqlite`
transaction are now rejected:

> Transparent lookup writes require a wallet-owned transaction; use
> `WalletDb::transactionally` or `transactionally_with_extension`

z-engine's `transparent_transaction` (`crates/z-engine/src/native/wallet/
transparent_pir.rs`) uses the caller-owned pattern at six call sites. It cannot
be moved into `transactionally_with_extension` because the extension
authorizer:

- permits writes only to `ext_`-prefixed tables, while the projection writes
  wallet-owned `transactions` rows
  (`UPDATE transactions SET mined_height=NULL, ...`),
- denies `PRAGMA` (`defer_foreign_keys`) and transaction control.

## Migration path

`zakura-pir-client` **0.2.0-rc.8** (same crate train as the rest of the
workspace) is the upstream replacement:

- `transparent` feature: transport-free retrieval engine and txid client
- `engine-store`: SQLite engine store
- `recovery`: standalone candidate recovery and companion storage
- `wallet`: wallet adapters
- `transparent-wallet`: recovery plus backend transparent inputs
- `sqlite`: transparent settlement into the SQLite wallet

Upstream `docs/transparent-pir-wallet-integration.md` (in the published crate
or the `zakura-core/wallet-libraries` repo) defines four logical jobs: shielded
compact-block scanning, shielded enhancement, transparent discovery, transparent
receipt enhancement.

## Open questions for the migration

1. Does rc.8 `sqlite` settlement natively support the sparse projection
   (raw-less `transactions` rows with later fill-in) that z-engine's
   `sparse_projection_preserves_mined_height` test enforces? If yes, replace
   the custom machinery outright.
2. If no, the minimal change is a zakura patch extending the session-journal or
   extension authorizer for wallet-owned sparse rows — record provenance, tests
   and removal criteria in `docs/UPSTREAM.md` before landing it.
3. The Valar `wallet-pir` repo (pinned for native-pir) does **not** ship a
   wallet SQLite settlement client; do not wait on it for this migration.

## Re-enabling

Un-ignore the ten tests only after the migration compiles and the projection
invariants (mined-height preservation, spend lineage across checkpoints,
same-height fork handling, amount attribution) are re-proven. The full
transparent-history browser-matrix requalification (`coffer`) must be re-run
before any client ships PIR-enabled builds.
