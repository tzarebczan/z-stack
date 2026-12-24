# Post-quantum transparent (NU8) in z-stack

## What ships where

| Surface | PQ support |
| --- | --- |
| z-engine native (`native` feature) | Full: provision, discovery, issue, quote, send, resubmit |
| z-wallet CLI | `pq-status`, `pq-sync`, `pq-address` (`--pq-only` for the migration receiver), `pq-quote`, `pq-send` |
| wasm / web SDK (engine client, experimental `/engine` surface) | Receive, scan, quote, send, shielded-funded send to a PQ receiver, resubmit and reserve inspection: `pqReceive`, `pqScan`, `pqQuote`, `pqSend`, `pqShieldedQuote`, `pqShieldedSend`, `pqTransparentFundedQuote`, `pqTransparentFundedSend`, `pqReserves`, `pqResubmit`, `pqDropReserve`. Coins come from compact blocks, matched on the device; see [Finding coins in the web wallet](#finding-coins-in-the-web-wallet). The SDK persists signed bytes before broadcast. `pqTransparentFundedSend` spends only legacy transparent coins, never coinbase, and returns change to the shielded pool. It and `pqShieldedSend` are ordinary pending sends: resend them with `retryPendingSubmission`, not `pqResubmit`. Not on the stable root export surface. |

## Finding coins in the web wallet

The web wallet never sends its PQ address, commitment or transaction IDs to a server.

- It asks for ordinary block ranges with only PQ inputs and outputs filled in
  (`BlockTransport.pqBlocks`, `PoolType.PQ_TRANSPARENT`). Ranges follow a fixed
  1,000-block grid and always start at NU8 activation, whatever the wallet's birthday.
- `crates/z-engine/src/pq_ledger.rs` decodes the blocks, matches the commitment, and
  records spends and change. It is pure code with no I/O. The pinned
  `zakura-client-backend` drops the PQ fields, so the file has its own small decoder.
  Another engine can run the same cases from `test-vectors/pq-compact`.
- Every block must fit the chain the shielded sync accepted. A wallet rewind also
  rewinds the PQ coins.
- `pqScan(commitmentHex)`, `pqQuote` and `pqSend` first read up to the scanned tip. If
  that fails they reject with `sync_required` and `pq_incomplete`. Show the balance as
  unknown then, never as zero.
- `pqBlocks` must reject unless the server states that it serves this data. Blocks
  without it look the same as blocks without PQ payments. The gRPC-Web transport checks
  `LightdInfo.pqCompactSupport` before every read.

The snapshot keeps the coins and how far they were read in one optional field,
`pqLedger`. Snapshots without it load as before and read the PQ blocks once more from
NU8. An older build ignores the field and drops it when it saves; the next newer build
then reads again. The snapshot version is unchanged, and shielded data is unaffected.

A payment is signed from the values and commitments in the accepted blocks, without the
funding transactions. The v7 signature hash commits to both, so a payment built on a
wrong value is refused by the network. `pq_sign_needs_no_funding_transaction` checks the
signatures against real funding transactions.

Mining rewards paid to a PQ address are reported as `coinbaseZat` and are not spent:
consensus allows them only in payments without transparent outputs.

## Not done: the native wallet

Native discovery still sends the PQ address to the configured server
(`GetTaddressTransactions`). Moving it to compact blocks meets these limits in
`zakura-client-sqlite` 0.2.0-rc.8:

- `apply_pq_transparent_private_recovery` accepts coins found without a server lookup,
  but only when the wallet is in `TransparentLedgerMode::PrivateRequired`. That mode also
  turns off public discovery for legacy transparent coins.
- `store_signed_pq_transparent_payment` always calls `verify_spent_coins`, which needs
  every full funding transaction. Coins from compact blocks have none, and
  `spendable_pq_transparent_coins` fails with `FundingTransactionUnavailable`.
- `pq_transparent_payment_for_broadcast` requires public discovery, and sends legacy
  input addresses to the server when a payment has any.

A private native spend needs upstream changes to the last two, or its own store for
signed payments.

## The user migration path

PQ transparent addresses solve a different problem than shielded migration:
they protect *transparent* funds whose ECDSA keys become vulnerable once a
quantum adversary can observe or replay them. Funds already in Orchard/Ironwood
are not exposed.

For a user with **legacy transparent** funds (deposits from exchanges, old
t-address savings):

1. Upgrade the wallet — NU8-aware backend is required before activation.
2. `z-wallet pq-sync` (once, after sync) provisions the account's Bonsai key
   batch and runs discovery. `pq-status` reports `nu8_active` and spendable
   PQ coins.
3. `z-wallet pq-address --pq-only` prints the PQ-only receiver — the migration
   target. (`pq-address` without the flag prints the *paired* unified address,
   which carries a shielded receiver so shielded-capable senders use the
   shielded flow instead.)
4. `z-wallet pq-quote --to <pq-receiver> --amount <zat>` then
   `z-wallet pq-send` migrates each non-coinbase transparent UTXO. Change of
   a legacy-only migration returns to the legacy key; change of any payment
   that spends a PQ coin returns to a spent key of the payment itself.
5. Users whose funds are shielded and who need transparent outputs (exchange
   deposits that still demand t-addresses) use `z-wallet send --unshield`;
   this is an explicit operator escape hatch and stays out of the wasm
   product surface.

## Consensus details that shaped the integration

- Migration inputs must be **non-coinbase** transparent outputs. Consensus
  still requires coinbase (miner rewards) to be shielded before any other
  transparent spend, so an untouched mining wallet has no migratable inputs
  until it shields and unshields once. That is consensus, not a z-stack
  limitation.
- Once NU8 is active, a payment to a shielded receiver of a paired address
  is refused with `pq_recipient_shielded` — the reviewed payment flow owns
  shielded construction.
- Broadcast uncertainty is durably recorded as
  `pq_broadcast_uncertain:{proposal_id}` and recovered by `pq_resubmit`
  without re-signing; a PQ signature can only be produced once per key in
  the hash-based scheme, so the reservation must never be rebuilt from
  scratch.

## Regtest verification (performed 2026-12-16)

Repeatable as `crates/z-engine/tests/pq_regtest.rs` (see
[RELEASE.md](RELEASE.md#nu8-post-quantum-transparent-acceptance)); re-run on
zakurad 1.10.2 + zingod 1.3.0 on 2026-12-19, fresh and reused chain.

On zakurad 1.10.1 + zingod 1.3.0, NU6.3@150/NU7@170/NU8@200, at tip ~226:

- v7 coinbase and shielded v7 transactions mine and scan post-activation.
- Migration: 0.5 ZEC legacy → PQ receiver, mined, discovered
  (`spendable_zat: 50000000`).
- Spend: PQ coin → legacy t-address, broadcast, mined; PQ balance drained to
  0 with change accounting consistent with the spent-key rule.

The web wallet has its own run, `scripts/sdk-pq-regtest.mjs` (setup in its header).
On 2026-12-24, zakurad 1.10.2 + zingod 1.3.0, same schedule: a PQ coin was received,
found, spent with change and followed through a reorg. The run fails on any address
lookup or transaction read by ID made after the receiver was derived.
