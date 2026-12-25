# Changelog

## Unreleased

- Add `wallet.receivedAt(address, { minConfirmations })` (web and native, local only) returning `{ height, receivedZat }` for scanned-block shielded receipts on one of this wallet's own addresses at least `minConfirmations` deep (including spent notes), or `null` while unscanned, rescanning, or awaiting deferred decryption. Add `HistoryEntry.scannedMinedHeight` (web and native), written only by compact block scanning and cleared on rewind/rescan, never by coin lists, private transparent lookups, or native node transaction status.
- `beforeSubmit` also receives `payment`: the actual fee, the expiry height, and names of the notes and coins that the payment spends. `wallet.inputsSpent` tells whether a scanned block spends them, also after the wallet has dropped the payment. It says `true`, and names the spending transaction (`spentBy`), only for a block that the wallet read itself and that is still in its chain; what only a server claims gives `null`, and so does a transparent coin whose private lookup is not complete to the scanned height. Native wallets never answer `true` or fill `spentBy`, return `null` for every transparent coin, and return `null` for a shielded note while any stored spender of it exists (mined or unmined). With `requirePayment`, a payment that the engine cannot read is not sent. `expiryBlocks` (20 to 120) on `send` and `sendTransparent` makes a payment expire sooner. Where the network's shared expiry applies, it rejects with the new code `expiry_conflict`. Native wallets have `payment_inputs`, `inputs_spent` and `sign_payment_expiring`. Existing calls behave as before.
- The web wallet finds post-quantum coins in compact blocks and no longer sends its PQ address to a server. **Breaking for `/engine` users:** `pqScan` takes only the commitment, returns `coinbaseZat` and `height` instead of `fundingTxsHex`, and rejects with `sync_required` until every scanned block was read. Show an unknown balance then, not zero. `BlockTransport.tAddressTransactions` is replaced by `pqBlocks`; a custom transport without it cannot read PQ coins. Existing wallets read the PQ blocks once from NU8 activation. See [PQ-TRANSPARENT.md](docs/PQ-TRANSPARENT.md#finding-coins-in-the-web-wallet).
- Add `@z-stack/bitcoin`, an optional same-phrase Bitcoin wallet for Mainnet, Testnet and Regtest: BIP-84 accounts, balance and history scans over an Esplora API, reviewed payments with coin selection, and replace-by-fee. Signing checks every coin against its previous transaction, and the signed bytes are handed over before broadcast so that a retry can never pay twice.
- Fix a USDCx transfer that Provable proves still being submitted after `maySubmit` returned `false` or `signal` was aborted while the prover's key was fetched, or between two attempts. Nothing is posted then: the transfer ends as `cancelled`, or as `submission_unknown` if an earlier attempt may have reached the prover.
- `@z-stack/solana` can send SOL, USDC and CYPH from one wallet to another, paid for by the sender: `reviewSolanaTransfer`, `buildSolanaTransfer`, `checkSolanaTransfer` and `getSolanaTransferOutcome`. `getSolanaSpendable` reads what can be sent, and `readSolanaTransfer` lets a relay refuse any other transaction. Addresses that are not wallets, such as token accounts, are refused.
- `signUsdcAuthorization` in `@z-stack/base` takes `validBefore`, to end an authorization earlier than its five minutes.
- `@z-stack/aleo` can prove USDCx transfers and joins on the user's device (`local`), in threaded WebAssembly and, where that helps, on the GPU, instead of delegating them to Provable. Delegated proving with Provable's FeeMaster stays the default. The network fee comes from the sender's public ALEO or from a sponsor, for whose server there is a fee signer. `joinUsdcxRecords` takes `rpc` in place of `network`, and `beforeSubmit` receives the transaction ID when it is known. `prepareUsdcxTransfer` builds the keys ahead of a transfer, and `aleoSetupCached` tells whether that takes a large download. The prover's worker signs the transfer too, off the page's thread. Only the USDCx programs pinned in `USDCX_PROGRAMS` are proven. Build the prover with `pnpm build:aleo-prover`.

## 0.1.0-alpha.18

- Fix a from-scratch scan stall (#102). A compact-block range the server refuses only for size, such as a 1,000-block page near height 1.72M that exceeds the 32 MiB response ceiling, is now split in half, fetched, and applied in height order, and later ranges keep the smaller size. Before, the scan stopped at "response body size limit exceeded". Only size refusals split: verification failures, frame-size and message-count limits, and every other error still end the scan, and a single block that is refused still fails. `createBlockPrefetch` takes `splitOnError`; the 32 MiB ceiling and byte reservation are unchanged.
- Fix PQ shielded send-max (#99).
- PQ signing returns an error, not a panic, when a signer replies with no signature (#104). Unit tests now pin the native PQ fee schedule and PCZT key origin (#105).
- NU8 post-quantum transparent regtest (#108): `crates/z-engine/tests/pq_regtest.rs` migrates legacy transparent funds to a PQ receiver, spends to a legacy address and drains the PQ balance, against zakurad 1.10.x and zingod 1.3.0. `scripts/regtest-native.mjs` starts zingod when `ZINGOD` is set. This is a manual acceptance test, not part of CI. The `nu7-container` workflow was retired (#106).
- `@z-stack/accounts` core (recovery shares, 25-word format, policy analysis) is in the source tree (#84) but is private and not part of the archive set.
- Integrators installing preview archives must use the matching alpha.18 package set.

## 0.1.0-alpha.17

- NU8 consensus support. Zakura Common 7.0.1-rc.3 and wallet-libraries 0.2.0-rc.8 carry the v7 transaction and NU8 branch rules. Regtest fixtures accept a NU8 activation height everywhere, and the production record uses zingod 1.3.0 in place of zainod.
- Post-quantum transparent lifecycle (#93, #96, #97). ZIP-333 revision 2 quantum-safe transparent receivers: provision, scan, address, quote, send and exact-bytes resubmit, with reserve-first persistence — the signed bytes are the only copy of a spend and are stored before broadcast. PQ coins can pay transparent, PQ transparent and Orchard-bearing unified recipients; payments to an Orchard receiver arrive as Ironwood pool notes. Shielded-input PQ payments (`pq_shielded_propose`/`quote`/`sign`) pay a PQ receiver directly from Ironwood notes, memoless, with Ironwood change. Transparent inputs cannot fund a PQ payment.
- Transparent-funded sends (#97). `prove_send_transparent_funded` and its estimate/max entry points spend only the account's non-coinbase transparent UTXOs; shielded notes never join the inputs of a reviewed public spend, change still returns shielded, and multi-payment ZIP-321 URIs stay shielded-only.
- Typed ZIP-320 TEX sends (#95). `sendTex`, `estimateTexFee` and `supportsTexSend` on the engine client, exact two-step bundle proofs, durable reservations before broadcast, TEX routes on the native loopback bridge, and exact `maxSend` quoting for TEX destinations.
- Enhance PIR migrates to the upstream v9 protocol (#94): revision `ironwood-enhance-pir-v9-native-two-mask-m29` (schema 11) through zakura-pir-client 0.2.0-rc.9. The retired v7/q48 profile is cryptographically incompatible; the gateway capability renamed `enhanceV7` to `enhanceV9`, so outdated peers refuse to connect.
- Private Cloud sync improvements (#90): page-aligned compact requests, bounded parallel public header reads, whole-file snapshot reuse, fewer redundant memo queries, prepared incoming viewing keys, and preserved mined heights for sparse scan history.
- Integrators installing preview archives must use the matching alpha.17 package set.

## 0.1.0-alpha.16

- Fix spending from a browser wallet restored with a viewing key narrower than its seed's, such as an Orchard-only UFVK. Unlock accepted the phrase, but every send, including a send to a transparent address, then failed with "Wallet does not contain an account corresponding to the provided spending key" and broadcast nothing. Building a transaction now accepts the same phrases unlock does: the phrase's viewing key must contain every item of the wallet's viewing key, unchanged. Other phrases are still refused, and hardware-wallet accounts still match only their exact viewing key. The native wallet was not affected.
- Integrators installing preview archives must use the matching alpha.16 package set.

## 0.1.0-alpha.15

- Add `createWallet({ seedHome: "session" })`. The background scan worker verifies the recovery phrase against the wallet's viewing key and keeps it; the calling thread keeps no copy and spends post no phrase. Loading another tab's save, rescan and reset scan keep the phrase after the worker verifies it again against the reloaded wallet's viewing key. Lock and close also refuse an unlock still in progress, and an unlock that rejects leaves no phrase behind. Lock, close, a scan-worker restart, a failed re-check or loading a different wallet leave the wallet locked. `createWallet` rejects the option where it starts no scan worker: Node, or a call made inside a Web Worker. The default `seedHome: "caller"` is unchanged.
- Add optional encryption at rest for the browser wallet store. `createWallet({ storageKey })` seals every persisted record with AES-256-GCM under an application-owned key, bound to its store, name and commit sequence. A missing or wrong key, or a tampered, swapped or replayed record, rejects with `store_locked`, `store_key_rejected` or `store_corrupt` instead of reading as an empty wallet. `encryptWalletStore`, `decryptWalletStore`, `inspectWalletStore` and `eraseWalletStore` convert, inspect and erase a store. Stores opened without a key keep their unencrypted format unchanged. `WalletStorageTransaction` gains an optional `keys` method, which migration requires.
- Add `unifiedAddressAt(ufvk, network, receivers, index)` to derive the unified address at a chosen diversifier index without writing the wallet store or advancing the next address. Orchard is recommended; Sapling-invalid indices reject with `invalid_diversifier_index` unless `invalidIndex: "next"` is set, and transparent receivers require `allowTransparent`.
- Reconcile expired Solana submissions against their original bounded finalized history after late reloads. Use a separately saved RPC expiry bound, require stable finalized headers, and recheck original blockhash validity after unlock before signing.
- Add optional same-phrase Solana SOL/USDC/CYPH accounts, bounded reviewed Jupiter V2 builds and explicit sponsor co-signing. Keep integration credentials, authentication and sponsor policy application-owned.
- Add durable two-leg NEAR-to-Solana-to-CYPH route coordination with separate intermediate settlement proof, exact signed-byte retries and bounded finalized-history reconciliation. Preserve reviewed fees and recoverable intermediate funds.
- Support selected verified BlockTransport objects in isolated gift workers, preserving cancellation and Rust submission identities without interpreting a Private Cloud relay as a light-server URL.
- Expose the durable beforeSubmit journal hook for reviewed transparent swap deposits over verified submission transports.
- Integrators installing preview archives must use the matching alpha.15 package set. Alpha.12 through alpha.14 had no downloadable release; alpha.15 is the first archive release since alpha.11 and carries their changes.

## 0.1.0-alpha.14

- `@z-stack/base` now requires the application to install `viem@2.58.10`. An archive named `0.1.0-alpha.13` still accepts the older viem peer. Install the alpha.14 base archive together with that viem version; do not mix it with an alpha.13 archive.

## 0.1.0-alpha.11

- Resolve native historical tree states by the same block's hash when a supported light server rejects a height lookup. Bound the fallback, validate the returned chain identity and frontiers, and refuse malformed successful responses without moving the wallet birthday.
- Add experimental wallet-independent verification of accepted 16-block mainnet windows. Bind the predecessor, absolute heights, transaction effects and caller-supplied source identity into an opaque verification receipt. This API does not replay a wallet, authorize a payment or qualify production Private Cloud.
- Integrators installing preview archives must use the matching alpha.11 package set, including the optional gift-card browser peer. Direct Rust consumers retain the pinned workspace cryptographic patches described in `docs/UPSTREAM.md`.

## 0.1.0-alpha.10

- Distribute the optional `@z-stack/gift-cards` archive with the preview bundle. Its dependency-free root supplies the Vizor v3 codec and funding math; browser wallets use a matching SDK peer. Existing alpha.9 consumers must install the matching alpha.10 archive set to use it.
- Add experimental native durable payment proposals, signed-transaction receipts and verified-chain submission. Preserve uncertain submissions for reconciliation without constructing replacement payments.
- Add feature-gated canonical PIR recovery for bounded regtest chains, with durable readiness barriers, verified replay and wallet-scoped receipts. Production privacy and mainnet spending remain separate qualification gates.
- Recover Sapling-funded cross-pool payment history and bound native scanning/proving CPU use.
- Bound browser public-block responses and prefetch memory, reject malformed or oversized retrieval, and suspend stream-idle timing while applying a local page.
- Reuse verified production engines and installed archives in CI, with separate Chromium, Firefox and WebKit checks and recorded native compilation timing.

- Browser sync events expose typed loading, syncing and server-retry activity; clients can configure `lightServerGraceMs`.
- Refuse automatic restore birthdays before querying a server or changing saved state. Creation keeps its automatic default.
- Distinguish an overlapping page owner (`owner_conflict`) from an in-flight operation (`busy`).
- Propagate wallet changes out of example payment flows, add engine-calculated Max, and return 404 for missing preview assets.
- Shorten the browser example quickstart and separate its flow and privacy explanations.

- Report a sync that outlasts the 90-second light-server outage window, and restore/import tip failures, as `transport` instead of `unknown`.
- Reject restores whose birthday the client would refuse to sync (`deep_sync_rejected`) before saving, including an omitted birthday on a long chain.
- Reject future birthday dates with `birthday_above_tip` instead of silently using the current tip.
- Browser example: add Cancel sync, say when the light server is unreachable, stop presenting saved-wallet loading as a sync, hide Create/Restore until the saved wallet is checked, and show the saved state when another tab changes or removes the wallet.

## 0.1.0-alpha.9

- Refresh per-pool history totals once after scanning wallet activity, including mined self-sends, without repeated catch-up rebuilds.
- Recognize Zebra's duplicate mempool and queued-download responses without encouraging a replacement payment.
- Preserve app-owned payment guard errors through rollback, and display fresh sync state before validating or unlocking a payment.
- Report interrupted syncs as cancellation instead of an unknown error.
- Cancel the pre-send sync with the payment; sync before rechecking example payments and preserve clear expired-review errors through the public SDK's error normalization and pre-broadcast guard.
- Run example setup guards after installation and before dev, build and type checking; clarify transaction ID byte order and scanner state after local removal.
- Split the browser wallet into documented create, recovery, restore, sync, payment, removal and rendering modules, with checked DOM lookups and shared action coordination.

## 0.1.0-alpha.8

- On-demand memo retrieval reports remaining batches; a completed visible history page no longer claims the whole queue is loaded.
- Recognize Zebra's already-mined broadcast response as delivered in browser and native wallets.
- Put recovery words before acknowledgement and hide unused wallet panels during backup.
- Explain confirming funds on the send form and keep payment errors beside the fields.
- Add explicit activity detail/memo retrieval, accurate self-send fee labels, and compact-history movement copy.
- Document a reported public testnet receive/self-send and shorten the first-session walkthrough.
- Use ChainSafe's browser gRPC-Web origin in the diagnostic testnet preset.


## 0.1.0-alpha.7

- Separate available and confirming balances in Vite and Next demos; show activity amounts and confirmation counts.
- Retain restore words on failed Next attempts and identify invalid recovery inputs accessibly in both demos.
- Compress WASM in Vite preview and apply immutable caching consistently to GET, HEAD and 304 responses.
- Default the public chain checker to the published NU7 activation hash; make explorer comparisons explicit.
- Clarify successful public receive evidence, remaining public-send verification and generated setup instructions.

## 0.1.0-alpha.6

- Show SDK version/source identity in generated Vite and Next apps; generate receive QR locally.
- Provide preview-only downloads/checksums and an installed-app public chain checker.
- Recommend the Valar testnet faucet, with daily-limit handling and current funding evidence.
- Clarify public funding evidence, remove maintainer steps from the beginner path, and fix stale validation/scan copy.
- Demonstrate immutable hashed-asset caching in Vite preview; document compressed WASM sizes.

## 0.1.0-alpha.5

- Add scanner runtime events and local engine download/verification/startup progress.
- Lock on pagehide in wallet examples; preserve the worker for best-effort snapshot saves and back/forward-cache returns.
- Clarify local diagnostic setup, faucet chain checks, missing explorer blocks and portable archive verification.

## 0.1.0-alpha.4

- Stable `invalid_recovery_phrase` errors for restore and payment unlock, with fixed display copy; shared errors no longer prescribe native CLI commands or wiping wallet data.
- Optional `wallet.forget({ pending: "reject" })` preserves unresolved outgoing reservations across tabs and atomically refuses deletion if the inspected snapshot changes.
- Numeric-birthday wallet creation skips the tip request entirely; automatic-tip failures use the stable `transport` code.
- Vite demo creation with an explicit offline birthday, a visible runtime and funding warning, receive/scan context, confirmed local removal guarded while payments remain pending, hidden restore after creation, and payment errors beside the form.
- Documented engine download costs and the optional single-thread setting.
- Prebuilt-first integration docs and preview bundle aligned with this release; clearer missing-archive recovery and quiet checksum commands.
- Public-testnet funded spending remains uncertified while providers disagree after NU7. Source-checkout funded regtest remains a separate verification path.

## 0.1.0-alpha.3

- Self-contained SDK archive with matching core/passkey helpers; no registry lookup for unpublished packages.
- First-scan payment readiness, restore-input retention on failure, explicit phrase/address copy controls and safe error diagnostics.
- Generated example instructions retain setup links and use vendored archives; documentation fragments are validated.
- Next.js tracing stays inside the generated app; recovery and address copy feedback remain separate.

- NU7-capable Common 2.2.0, wallet backend/SQLite rc7 and PCZT rc4; protocol, address and transparent dependencies now use matching Zakura aliases.
- Testnet NU7 activation at 4,465,026; mainnet activation remains unset upstream.
- Network-aware birthday estimates span Blossom and NU7 spacing changes while preserving the date safety margin in seconds.
- Native HTTP date birthdays resolve against the selected server’s live tip; CLI date restores use the same safety margin.
- Diagnostic birthday previews and reverse-date estimates use the selected network’s block spacing.
- Optional regtest NU7 scheduling reaches page, scan and proving instances; incompatible runtime configurations are rejected.
- NU7 hardware PCZTs select the post-NU6.3 proof circuit.
- Native memo and status queues use the wallet libraries' separate APIs without public fallback for private-routed work.
- Optional pinned NU7 light-server fixture for reproducible native and browser acceptance.
- Rebases of the three WASM performance patches onto verified 2.2.0 archives, with refreshed dependency/legal inventories.

## 0.1.0-alpha.2

- Prebuilt downloadable archives and a Rust-free example quickstart; npm and Cargo publication remain deferred.
- Safe earlier-birthday browser rescans with pending-payment, persistence and stale-tab guards.
- Committed rescans reset transparent and memo completion indicators and reload subtree roots; failed saves preserve the previous state.
- Numeric birthdays such as zero, NaN and unsafe heights now fail with `invalid_birthday` instead of silently selecting a default. Rescans require an explicit date or height.
- Typed birthday validation and payment-link hints; forms retain the phrase on local birthday errors.
- Visible network/server/birthday/scan context, accurate runtime labels, informational ownership checks, TAZ units and favicon assets.
- Scaffolder install instructions, consistent privacy defaults and Next agent-rule generation disabled.
- Public testnet faucet/server mismatch documented; funded acceptance remains reproducible on isolated regtest.

## 0.1.0-alpha.1 (unpublished)

The first alpha is distributed through source builds and matching package
archives. Packages are not published to npm or Cargo. Pin exact alpha versions;
integration contracts may change. `/engine` and `/lab` remain experimental.

### Wallet SDK

- Network-bound wallet clients with awaited close, explicit replacement,
  transactional application-owned storage and optional unlockers.
- Local Rust/WASM derivation, scanning, proving and signing, with production
  single-threaded and threaded engines and integrity manifests.
- Durable spending reservations and receipt reconciliation after uncertain
  submission; cancellation and stale-tab guards preserve committed wallet state.
- Recovery confirmation before the first durable create, explicit storage-loss
  errors and worker recovery after close, failure or interrupted hardware proofs.
- Recovery phrases returned by creation; lock removes spending access while
  persisted viewing history remains readable.
- On-demand memo retrieval, opt-in automatic shielding and fixed-label runtime
  diagnostics that do not log private error payloads.
- Optional account and backup interfaces, independent passkey vaults, and an
  app-owned WebAuthn/SQLite remote-backup example.
- Lightweight setup diagnostics and experimental adapter acceptance helpers.

### Optional Base package

- Separate `@z-stack/base` ETH/USDC wallet with application-owned RPC, unlock,
  durable reservations and runtime license notices.
- Same-phrase EVM derivation without retaining a signer or recovery phrase.
- Payment review distinguishes signed L2 limits from variable fee estimates;
  finalized canonical receipts reconcile unknown submissions before retry.
- Experimental smart-account and sponsorship primitives with explicit delegation
  approval, application-owned bundlers/paymasters and durable signature journals.
- Base-only and opt-in combined Vite/Next examples.

### Integration and tooling

- Installed-archive TypeScript, React, Next.js webpack and local-passkey examples.
- Browser acceptance for Chromium, Firefox and WebKit with real WASM engines;
  separate funded loopback regtest and isolated local-EVM checks.
- Reproducible Zakura patches, retained third-party notices, Apache-2.0 project
  terms and separate browser/Base license inventories.
- Matching package/runtime versions, runnable preview bundles, checksums and an
  offline API reference.
- Public integration, privacy and support guides with explicit testing limits.
