# Post-quantum transparent (NU8) in z-stack

## What ships where

| Surface | PQ support |
| --- | --- |
| z-engine native (`native` feature) | Full: provision, discovery, issue, quote, send, resubmit |
| z-wallet CLI | `pq-status`, `pq-sync`, `pq-address` (`--pq-only` for the migration receiver), `pq-quote`, `pq-send` |
| wasm / web SDK (engine client, experimental `/engine` surface) | Receive, scan, quote, send, shielded-funded send to a PQ receiver, resubmit and reserve inspection: `pqReceive`, `pqScan`, `pqQuote`, `pqSend`, `pqShieldedQuote`, `pqShieldedSend`, `pqTransparentFundedQuote`, `pqTransparentFundedSend`, `pqReserves`, `pqResubmit`, `pqDropReserve`. The wasm wallet has no relational store, so `web/pq.rs` re-derives keys from the seed and treats indexer history as the coin source; the SDK persists signed bytes before broadcast. The scan asks the server for one PQ lookup address (`GetTaddressTransactions`), so that server learns the address. `pqTransparentFundedSend` spends only legacy transparent coins, never coinbase, and returns change to the shielded pool. It and `pqShieldedSend` are ordinary pending sends: resend them with `retryPendingSubmission`, not `pqResubmit`. Not on the stable root export surface. |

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
