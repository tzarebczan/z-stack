# Wallet API and behavior

This SDK runs a Zcash wallet in the browser. Keys, scanning and zero-knowledge
proofs run in a Rust engine compiled to WebAssembly. Keys and decrypted payment
notes stay on your device. The light server sees block requests and broadcasts;
enabled transaction or address lookups disclose those identifiers.

The native loopback client is separate: `createNativeWallet` from
`@z-stack/sdk/native`. It has a different capability surface and does not load WASM.

## Browser setup (Vite)

```ts
// vite.config.ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { zStack } from "@z-stack/sdk/vite";

export default defineConfig({ plugins: [react(), zStack({ coep: "require-corp" })] });
```

```ts
// wallet.ts
import { createWallet } from "@z-stack/sdk";

export const wallet = await createWallet({
  network: "testnet",
  server: "https://zcash-testnet.chainsafe.dev", // browser-compatible gRPC-Web
});
```

```ts
// Open the saved wallet, or restore one.
const saved = await wallet.load();
if (!saved) await wallet.restore(mnemonic, { birthday: "2024-06-01" }); // a date or height before the first deposit

wallet.on("sync", (e) => setProgress(e.percent ?? 0));
wallet.on("balance", (b) => setBalance(b.availableZat));
await wallet.sync();

await wallet.unlock(mnemonic); // Start from a separate user action after review.
const { txid } = await wallet.send("u1…", "0.25", "thanks!");
```

`createWallet` loads the engine, picks the right transport for `server`, and
returns a network-bound browser wallet. Only one active client is supported;
creating another fails with `owner_conflict`. Await `close()` before opening the next.
Close interrupts the captured proof actor instead of waiting for its RPC timeout.
An unfinished software proof has no durable reservation; the saved wallet stays
intact. Interrupted hardware proving reloads the latest durable state, releases
its unsubmitted reservations and persists that rollback before close completes.
A rollback storage failure is reported while ownership is still released.
Already submitted transactions remain pending because their outcome may be unknown.
The default local store is IndexedDB; configure its namespace or supply a
transactional storage adapter. See [storage and ownership](STORAGE.md).

Snapshots larger than 32 KiB use content-defined chunks (at most 32 KiB each)
and bounded index pages, with one atomic manifest/preview commit. Changed
snapshots reuse byte-for-byte verified data, including after insertions and
deletions; unused chunks retire in that same transaction. There is no delta
replay chain or accumulating checkpoint history. This avoids Chromium private-context failures
reading repeatedly replaced large values. Existing raw, Blob and format-2 snapshots are
readable and migrate on the next successful save; unreadable legacy records
are preserved for recovery. Older SDK versions cannot hydrate the new
`z-stack-snapshot-ref-3` format, so rolling an app back requires a compatible
SDK. Chunking changes persistence only; it adds no encryption or IP protection.

## What `zStack()` does, and what production needs

The plugin configures dev and preview:

- Workers are ES modules. The scan worker, the prove worker and the Rayon thread pool are all split modules.
- The SDK is not pre-bundled, because pre-bundling breaks `new URL(…, import.meta.url)` for the WASM and worker files.
- A linked SDK checkout may be served from outside your app.
- COOP and COEP headers are sent. Pass `zStack({ crossOriginIsolation: false })` if you already send them.

Your production host must send the same headers on the HTML:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

**Multi-threading.** With those headers the page is cross-origin isolated, and
the engine scans and proves on a bounded worker pool (`wallet.runtime.mode === "multi-thread"`).
Without them it still works, on one thread.

**Content Security Policy.** If you have one, it needs three things:

- `script-src 'wasm-unsafe-eval'`
- `worker-src 'self' blob:`
- your light server's origin in `connect-src`

The WASM and worker files are emitted under `assets/` with hashed names, so
they can be cached forever.

## Wallet lifecycle

| Call | What it does |
|---|---|
| `wallet.load()` | Returns the saved wallet on this device, or `null`. It makes no network request. |
| `wallet.create({ birthday?, replace?, beforeCommit? })` | Creates a wallet and returns `{ wallet, recoveryPhrase }`. Optional preparation confirms recovery before saving. |
| `wallet.restore(mnemonic, { birthday?, replace? })` | Restores from a recovery phrase. Pass a height or date before the first deposit: an omitted birthday means height 1, and `"auto"` or a blank string is refused because it can skip earlier history. A future date rejects with `birthday_above_tip`. A birthday beyond the deep-sync limit rejects with `deep_sync_rejected` before anything is saved unless `deepSync` is enabled. |
| `wallet.restoreUfvk(ufvk, { birthday?, replace?, signal?, assertCurrent?, beforeCommit? })` | Creates a view-only wallet. The recovery birthday rules below also apply here. `unlock` enables spending later. |
| `wallet.sync()` | Catches up to the chain tip. Progress arrives through `on("sync")`, and `onProgress` gives scan detail. |
| `wallet.getWallet()` | Returns the snapshot: addresses, per-pool balances, scanned height and recent history. Browser callers can pass `{ includeHistory: false }` to skip recent history. |
| `wallet.history(limit?)` | Returns transactions, newest first. `classifyHistory(entry)` gives the action (sent, received, shielding, …) and the display amount. Classify at read time; do not persist the result (`type`), since the engine refines it as it learns more. Each entry also carries `scannedMinedHeight`: the block height observed by compact block scanning (still in the wallet's current chain), cleared on rewind/rescan and never written by coin lists, private transparent lookups, or native node transaction status (`null` when not established by a scanned block). |
| `wallet.receivedAt(address, { minConfirmations })` | Local-only total zatoshis received on one of this wallet's external shielded-only addresses (no transparent, PQ-transparent, or unknown receivers) in scanned blocks at least `minConfirmations` deep (positive integer, e.g. `1_000` for finality), including spent notes and self-sends to that external address (excluding internal change notes). Returns `{ height, receivedZat }`, or `null` during a rescan, while outputs await decryption, before any block is scanned, or on an upgraded native DB / legacy web snapshot whose local scanned history cannot cover back to birthday (until rescanned). Refuses non-own, internal, transparent, or invalid addresses and never counts server-only heights. |
| `wallet.inputsSpent(inputs)` | Whether scanned blocks spend these inputs, which `beforeSubmit` named in `receipt.payment.inputs`. Returns `{ height, spent, spentBy }`, in the order asked; `null` in `spent` means that this wallet cannot tell, which is not "unspent". `true` needs a block that this wallet read and that is still in its chain; `spentBy` then names the transaction and its height. If only a server (a coin list, a private lookup, a transaction status) says that an input was spent, both are `null`. Native wallets never answer `true`, never fill `spentBy`, return `null` for every transparent coin, and return `null` for a shielded note while any stored spending transaction of it exists (mined or unmined, including a refused payment until it is no longer stored); do not wait on native for those answers or delete stored payments to force `false`. Asks no server. Use it for a payment that the wallet no longer lists: it was not mined if all its inputs are `false` at least 1,000 blocks past `receipt.payment.expiryHeight` (nodes can undo up to 1,000 blocks), or if a different transaction that deep spends one of them. Never use it against a payment that the wallet lists as mined: a server that leaves out spends also leads to `false`. The names identify the payment on the chain; keep them on the device and out of logs. |
| `wallet.abandonExpired(txid)` | Removes one expired, unmined payment from activity and persists that change. Confirmed payments, still-pending payments, and a payment whose output another saved payment spends stay. Returns false when the wallet has no such transaction. |
| `wallet.maxSend(to?)` / `wallet.estimateFee(to, amount?)` | Gives the ZIP-317 fee from the engine's current proposal. Ordinary send builds a fresh proposal; this estimate is not a binding fee cap. |
| `wallet.send(to, amountZec, memo?)` | Sends to a unified address or a `zcash:` ZIP-321 URI (multi-recipient). Returns `{ …snapshot, txid }`. |
| `wallet.supportsTransparentSend()` | Probes the loaded browser engine for explicit transparent swap-output support; it does not prove ownership, funds or signing readiness. Hardware wallets return false; the native client does not expose this method. |
| `wallet.estimateTransparentFee(to, amountZec)` | Low-level fee preparation for one bare, network-correct P2PKH/P2SH output funded from shielded notes. |
| `wallet.sendTransparent(to, amountZec, { maxFeeZat, beforeBroadcast }?)` | Low-level software-wallet transparent output; exposes its public destination and amount while keeping change shielded. See the restrictions below. |
| `wallet.supportsTexSend()` | Probes TEX capability: the build can prove ZIP-320 sends and the account is not hardware-backed. Wallets restored from an Orchard-only UFVK still fail closed at prove time. |
| `wallet.estimateTexFee(to, amountZec)` | ZIP-317 fee spanning both steps of a ZIP-320 TEX send. |
| `wallet.sendTex(to, amountZec, { maxFeeZat, beforeBroadcast, beforeSubmit }?)` | Compliant two-step TEX send: shielded → ephemeral transparent → TEX. Returns `{ …snapshot, txid, txids }` with `txids` in broadcast order; `beforeSubmit` receives the same `txids`. Any partial step-2 failure keeps the durable bundle without rolling back an accepted step 1. No memos. The native loopback bridge submits both steps inside the engine process and rejects browser review hooks. |
| `wallet.shield(thresholdZat?, { signal, beforeBroadcast }?)` | Moves transparent funds into the shielded pool. Browser cancellation hooks are checked before submission; native clients reject these hooks. |
| `wallet.forget()` | Deletes this device's wallet. Passkeys are kept unless `{ passkey: true }`. |

Phrase, UFVK and hardware restore share the same birthday rules: omitted means
height 1; `auto` or blank strings reject with `invalid_birthday`; future birthdays
reject with `birthday_above_tip`. Restores beyond the default deep-sync limit
reject with `deep_sync_rejected` before saving unless `deepSync` is enabled.
Choose a height or date before the first deposit for every recovery method.

### Verify the saved chain tip

Browser `createWallet({ verifyChainTip: true, ... })` checks the last scanned
compact block against the configured light server on each sync. The default is
false. This option is available starting with alpha.10; alpha.9 predates it.
Once the wallet has scanned a block, this option adds one public compact
block range request, even when the server's tip height is unchanged or shorter.
The requested height is the lower of the saved scan height and the server tip.
It does not add an address or transaction lookup.

The response must contain exactly the requested block with a valid block hash.
A changed hash causes the engine to rewind and scan the replacement chain; a
shorter tip first removes the discarded suffix. A tip below the wallet birthday,
unavailable verification evidence, or an unsupported deep fork rejects sync.
Such a failure does not establish that a previously mined payment is still mined.
Applications should await a successful sync before using its history as settlement
evidence. The check compares against the chosen light server; it does not replace
validator consensus verification.

Rewinds retain recorded outgoing payment identities and input reservations until
expiry. New snapshots also retain locally signed bytes for recently mined sends
within the 2,048-block retention horizon. A mined send is not rebroadcast. If a
rewind makes it unmined while it remains unexpired, sync can rebroadcast those
same bytes after reload without constructing a replacement payment. Legacy
snapshots, pruned receipts, and expired payments may lack replayable bytes; keep
their outcome unresolved until chain evidence establishes it.
Closing cancels verification under the ordinary wallet lifecycle.
The optional browser gift-card worker always enables this check so inspection
can downgrade a reorged claim from mined to unresolved.

A funding or claim attempt that fails before its transaction id is reserved was
never handed to the network. `fund` and `redeem` return the card to a retryable
state and throw `not_sent`; an attempt interrupted at that point (for example a
closed tab) is released the next time the card is inspected. An attempt with a
reserved id is never released this way.

### Transparent-send primitives

Ordinary browser `send` remains shielded-only. `sendTransparent` is a separate,
privacy-reducing primitive for adapter authors. It spends shielded
notes to one bare P2PKH/P2SH address on the wallet’s network and keeps change
shielded. It rejects TEX addresses, unified addresses, ZIP-321 URIs/multipay,
memos and hardware signing. It does not enable transparent-source spending.
Only the WASM software wallet supports it, and it still needs the matching
spending seed and eligible notes. Probe `supportsTransparentSend()` first.

Applications own their swap adapters. `packages/swaps` provides an optional
experimental interface, with no provider implementation; these wallet
primitives do not constitute a ready-to-use swap flow. A funding adapter must
review the public recipient, amount and exact engine fee before invoking them.
`maxFeeZat` is an exact integer zatoshi string: the engine rejects a prepared
source fee above that ceiling. It covers the Zcash source fee, not conversion
fees, slippage, destination gas or settlement time.

`beforeBroadcast` is a synchronous predicate checked repeatedly before network
submission, including after proof, reservation persistence and synchronous
broadcast listeners. Return false (or throw) when the reviewed receipt, account,
wallet or deadline is no longer current. Before submission begins, cancellation
restores reserved notes and pending history; it does not undo application writes
made by the predicate. Keep this callback side-effect free. Once submission has
started, a lost acknowledgement preserves the pending transaction and its
transaction ID because acceptance is uncertain. Do not automatically retry or
interpret that error as non-broadcast. This callback is not an after-broadcast
cancellation guarantee.

Browser creation can prepare recovery before its first durable snapshot:

```ts
const created = await wallet.create({
  birthday: "auto",
  beforeCommit: async ({ wallet: preview, recoveryPhrase, signal }) => {
    // Application UI or encrypted backup, with cancellation handling.
    await confirmRecovery({ address: preview.unifiedAddress, recoveryPhrase, signal });
  },
});
```

`beforeCommit` is optional. Its snapshot is a copy; the wallet is not yet saved.
Rejecting the callback or closing the client before commit cancels creation and
preserves any prior saved wallet. The signal aborts when SDK ownership is lost;
use it to dismiss prompts and cancel backup work. The SDK can cancel its wait
even if the callback ignores the signal, but cannot undo external writes: retain
an ownership receipt and roll those back in your application. Do not report a
wallet as durable until `create` resolves. After physical commit, creation returns
the captured phrase even if close races the completion event. Native clients
reject this browser-only hook before issuing a request. The plain TypeScript and
Next.js examples confirm the phrase before committing, so page teardown cannot
leave an unbacked-up saved wallet merely because an unload warning was suppressed.

Required foreground checkpoints fail if configured storage becomes unavailable,
including before transaction submission. Never treat `wallet_db` as a successful
save or retry an uncertain broadcast as another payment. Background saves remain
best effort; memory adapters and raw storage-free lab clients are deliberately
ephemeral. See [storage](STORAGE.md) for adapter durability requirements.

Browser `restoreUfvk` accepts options with `signal`, `assertCurrent`,
and an async `beforeCommit(snapshot)` callback. The callback can read
`wallet.history()` and prepare application state before the SDK commits its
first snapshot. Abort the signal when the caller leaves or its account changes;
the guard also revalidates ownership after asynchronous preparation. A failure
before the atomic snapshot commit restores the previous saved wallet. If the
callback writes application storage, retain an exact ownership receipt and undo
only those writes on failure. Publish UI/session state synchronously after the
restore resolves, without another awaited task. Cancellation after a completed
commit does not undo the restored wallet. These hooks are rejected for native
seed restore; they are never silently ignored. `close()` locks and cancels
the entire client. Use a restore signal to cancel only that import attempt.

Amounts are decimal ZEC strings at the API edge. Use `parseZecToZatoshis` and
`formatZatoshis` to convert.

Browser checkpoints skip serialization and IndexedDB writes when that exact
session revision already committed. They still validate the saved wallet's
identity and revision, so another tab's save or Forget is observed. Failed saves
remain retryable, and spend/restore commits always perform their atomic save.
Hydration may repair or migrate state, so the first sync after reload still
saves once, reusing unchanged payload chunks. See [storage](STORAGE.md).
Subtree roots are refreshed for existing wallets too, allowing Rust to prune
settled leaves without a reset. Browser quota failures report `storage_full`
and preserve the last committed snapshot. See [error handling](ERRORS.md).

`HistoryEntry.memoStatus` distinguishes pending, available, empty (no recovered
text), unavailable, unknown (legacy/provider), and notApplicable payment notes.
The status does not trigger extra lookups just to upgrade older records.

Shared memo retrieval requires a gateway implementing the optional
`/zstack/memos` extension. For a URL server, set both `memoFetch: "shared"`
and `sharedMemos: true` only when that gateway supports it. The capability
defaults to false, even on loopback; standard gRPC-Web servers do not advertise
it. Shared mode on an unsupported server makes no memo requests and never
falls back to sending wallet transaction IDs. `lightServer` and
`grpcWebTransport` accept the same capability option. See
[public range retrieval](PUBLIC-RETRIEVAL.md) for the gateway protocol.

### Spending seed

The default `unlockPolicy: "each-spend"` leaves create/import locked. Call
`await wallet.unlock(words)` before sending; the seed is dropped after a spend
attempt. `"session"` explicitly retains the seed in memory until `lock()` or
`close()`. Reload always locks. No plaintext seed is stored in sessionStorage,
localStorage or IndexedDB, and saved wallet metadata cannot override app policy.

`wallet.unlock()` can call an application-owned `WalletUnlocker`. It verifies the
returned seed against the wallet before spending. A late provider result is
rejected after lock, close or replacement. Local passphrase and passkey vaults
are optional; configure them through `/services`, independently of registration.
See [accounts, vaults and backups](SERVICES.md).

`seedHome` decides which thread holds an unlocked seed:

| `seedHome` | Holds the seed | A spend sends |
| --- | --- | --- |
| `"caller"` (default) | the thread that called `createWallet()` | the phrase, to the worker that proves |
| `"session"` | the background scan worker | no phrase; the scan worker proves with its own |

```ts
const wallet = await createWallet({ network, server, seedHome: "session" });
```

With `"session"`, `create`, `restore` and `unlock` hand the phrase to the scan
worker once. It verifies the phrase against the wallet's viewing key (the same
check `unlock` always makes) and keeps it; the client object keeps no copy.
`create` still returns the new phrase so the user can write it down. Passphrase
and passkey vaults still decrypt on the page, and the result is forwarded and
dropped. The scan worker proves every software spend (`send`, `sendTex`,
`sendTransparent`, `shield`, automatic shielding) on either the single- or
multi-threaded engine; with `unlockPolicy: "each-spend"` it drops the seed when
each proof finishes. `hasSpendingSeed()` reports whether the current scan worker
holds a seed. `lock()` and `close()` clear it, and also refuse an unlock still
in progress; an unlock that rejects leaves no seed behind. Loading another tab's save,
`rescan`, `resetScan` and a failed proof that rolls back to its pre-spend state
keep the seed, but only after the worker verifies it again against the reloaded
wallet's viewing key. If that check fails, the scan worker restarts, or a
different wallet loads, the wallet is locked: unlock again to spend. `createWallet()` rejects
`"session"` where there is no scan worker (Node, or `createWallet()` called
inside a Web Worker, where the SDK does not start one), rather than
keeping the seed on the page. If the scan worker is unavailable later, `create`,
`restore` and `unlock` reject with `seed_locked` for the same reason. The option does not change hardware wallets,
which never hold a seed. A future `"signer"` value is reserved for a separate
signing-only worker.

For passkeys, prepare any account options before displaying the button and start
the ceremony from the click. A promise can be passed to `wallet.unlock(...)` so
the ceremony starts before wallet reads. Browser/device behavior still needs
acceptance testing; the SDK does not promise that an asynchronous database read
preserves user activation on every device.

## Hardware wallets

Hardware imports follow the recovery birthday rules in the lifecycle section.
Use an explicit height or date before the first deposit; `auto` is refused.

Keystone and Ledger (Zcash app 3.9.3+ to sign, 3.9.4+ to connect) spend
Orchard and Ironwood notes. The spending key never leaves the device: the
engine builds a PCZT for the send, proves it while the user reviews on the
device, applies the device's signatures (each verified against the
transaction before it is kept), and broadcasts.

```ts
import TransportWebHID from "@ledgerhq/hw-transport-webhid";
import { ledgerAccount, ledgerSigner, webHidLedger } from "@z-stack/sdk/hardware";

const ledger = webHidLedger(await TransportWebHID.create()); // a user gesture
await wallet.restoreHardware(await ledgerAccount(ledger, { network: "mainnet" }), { birthday: "2024-06-01" });
await wallet.send(to, "0.25", "thanks", { signer: ledgerSigner(ledger), onStage: showStage });
```

Keystone signs over QR codes, so the app supplies the round trip:

```ts
// The account comes from Keystone's `zcash-accounts` QR: UFVK, index and ZIP-32 seed fingerprint.
await wallet.restoreHardware({ device: "keystone", ufvk, seedFingerprint, accountIndex: 0 }, { birthday });
const signer = keystoneSigner(async (pczt) => {
  showAnimatedQr(encodeUr("zcash-pczt", pczt));   // your UR encoder
  return await scanSignedPczt();                  // reject with hardwareCancelled() on back
});
await wallet.send(to, "0.25", undefined, { signer });
```

- One spend at a time per origin: while a send (seed or hardware) runs in one
  tab, a send from another tab fails fast instead of picking the same notes,
  and a tab whose copy is older than the last save reloads it before spending.
  A tab never overwrites a newer save: its save fails with `wallet_changed`
  and it takes the saved wallet instead (retry the operation).
- The notes a send spends stay reserved while the device signs. Cancelling
  (`hardwareCancelled()`) or any failure before broadcast releases them and
  saves that; syncing while the device is busy is fine. A background checkpoint
  can save reservations, and finalized sends are saved before submission. If
  rollback or close reports a storage error, reopen and inspect the saved state
  before spending again; failure does not prove a reservation was removed.
- A hardware account never spends with a phrase: `unlock` and seed sends
  are refused, even if the same seed is known on this origin.
- Only the device's signatures are used from what it returns; a signature for
  another transaction or key fails with `hardware_mismatch`.
- Device errors are `WalletError`s: `hardware_rejected`, `hardware_locked`,
  `hardware_app` (Zcash app not open or too old), `hardware_unsupported`,
  `hardware_mismatch`, `hardware_cancelled`.
- Not yet: transparent inputs (so no shielding from a hardware wallet),
  Sapling notes, and Ledger on test networks (its app exports mainnet keys
  only). A Ledger send cannot move legacy Orchard funds into Ironwood yet
  (a Zcash app limitation), so the send is refused with `hardware_unsupported`.

## Light servers and privacy

`server` accepts:

- a gRPC-Web URL (such as `https://zcash-testnet.chainsafe.dev` for testnet)
- a local `z-wallet pipe` URL (`http://127.0.0.1:1239`), which is faster for a node you run yourself
- any `BlockTransport`. Its `submit` throws `BroadcastRejection(code, reason)`
  when the node refuses a transaction; any other error counts as an unknown
  outcome, so the send is kept. The submission policy controls later resubmission.

Compact-block scanning and memo decryption run locally; the server receives no
seed or viewing key. Requests still expose metadata to the server:

- **Broadcasts.** Every transaction you send passes through it, so it sees your IP address and the timing.
- **Shared retrieval.** `transparentScan: "compact"` discovers deposits locally from all-pool compact ranges (protocol >= v0.5.0). `memoFetch: "shared"` retrieves public ranges from the gateway's `/zstack/memos` endpoint. Both persist independent coverage and never fall back to selective requests. See [protocol, limits and setup](PUBLIC-RETRIEVAL.md).
- **Private transparent history.** `transparentScan: "pir"` requires an explicitly enrolled `server.transparentPir` transport. The Rust engine retrieves confirmed receives and spends through Transparent PIR (v12 or v13), applies them to the canonical wallet, and saves resumable progress. It never falls back to address queries. The publisher is trusted for complete, correct history. An OHTTP adapter can separate client IP from query processing, subject to relay independence. Transparent spending and shielding remain unavailable in this mode. See [private transparent history](TRANSPARENT-PIR.md).
- **Selective lookups.** Transparent address lookup is available on local servers or with `transparent: true`. The public browser wallet defaults to `memoFetch: "on-demand"`, requesting wallet transaction IDs only after `fetchMemos()`. Explicit `auto` requests them during sync; the experimental raw browser client retains that default. `setMemoFetch` also accepts `shared`; `setTransparentScan` accepts `compact`, `off`, and `pir`; `pir` requires the separately supplied transport. Selective enhancement processes up to 500 missing transactions with eight concurrent requests, persists progress, and retries unfinished work at an unchanged tip. `memoFetchStatus` distinguishes complete, scanning and unavailable states. On-demand starts at `off`; after `fetchMemos()`, `scanning` means another batch remains. A later explicit call continues the queue. Completion is invalidated when sync discovers more transactions; ordinary sync still does not request transaction IDs. Automatic sync waits for new blocks instead of repeatedly trying a manual memo queue. Native wallet enhancement remains automatic.
- **Scan activity.** Requested block ranges, birthday tree height, subtree offsets and connection timing reveal when and how far back a wallet scans. They do not identify which shielded outputs it decrypts.

SDK browser chain and native-bridge requests omit ambient cookies and referrers
and reject redirects. An explicitly supplied loopback bridge bearer token is
still sent to that bridge. These controls do not hide the client's IP address
from a remote server or provide an anonymity relay. A custom `BlockTransport`
owns its own network policy.

A supplied transport object is the wallet's only chain-data provider. The SDK
never creates a URL transport as a fallback for missing methods or failed reads.
Its required `tip(signal)` and `blocks(start, end, signal)` methods return the
chain height and inclusive compact ranges. Compact bytes use a four-byte
big-endian length before each original protobuf block; an adapter can split a
large SDK range into smaller authenticated requests without decoding wallet data.

A custom transport may declare `readonly maxBlocksPerRequest: 1000` to cap
SDK compact-block request spans. The SDK validates an integer from 1 through
4,000 before initialization, captures it for the client's lifetime, and uses the
smaller of this cap and its existing tuned batch size. It applies to compact sync
and optional transparent compact backfill, including prefetch; memo ranges,
subtree requests and `blockStream` have separate contracts. Omitting it preserves
the current tuning. The 32 MiB prefetch response limit remains unchanged, so choose
a span that also fits the transport's byte bound. Check
`SDK_TRANSPORT_CAPABILITIES.maxBlocksPerRequest === true` before relying on this
hint with a separately supplied archive; older runtimes may silently ignore it.

A custom transport may also declare `readonly maxSharedMemoBlocksPerRequest: 1`.
The SDK accepts integers from 1 through 10, captures the value before wallet
ownership or storage setup, and defaults to 10. Shared memo retrieval splits
requests at this cap and the existing common ten-block boundaries. Each complete
response is checked and checkpointed before the next range. This hint limits
block count, not response bytes; the adapter must still enforce its byte bounds.
Check `SDK_TRANSPORT_CAPABILITIES.maxSharedMemoBlocksPerRequest === true` before
relying on it with another archive.

`BlockTransport.submit(rawHex, signal, context)` receives a
`SubmissionContext` with the exact signed transaction's display-order `txid`.
The ID comes from Rust software proving, hardware finalization, or the Rust
wallet's saved pending record. A signed relay transport can require this context
and bind its reply to that ID without parsing transactions in TypeScript.
Ordinary transports may ignore the optional third argument. Check the frozen
root marker `SDK_TRANSPORT_CAPABILITIES.submitContext === true` before depending
on this contract. Pending resubmission requires the matching WASM
`pendingSubmissions` binding; an older binding cannot supply that context and
causes the SDK to skip that resubmission pass.

The root export `SubmissionPolicy` is `"explicit" | "saved-bytes-auto"`.
The default is `"explicit"`, keeping ordinary sync from silently resubmitting
saved signed transactions without user action. Pass
`submissionPolicy: "saved-bytes-auto"` to opt in to automatic same-byte
resubmission after sync. Both policies preserve pending transactions,
reserved inputs and application receipts after an unknown submission result.
Explicit `send`, `sendTex`, and their `beforeSubmit` durability checks are unchanged, and no
policy constructs a replacement payment. This option controls saved transaction
resubmission; automatic shielding remains a separate opt-in. The policy is
captured for the client's lifetime. Supply it again when reopening the wallet.
Check `SDK_TRANSPORT_CAPABILITIES.submissionPolicy === true` before relying on
explicit mode with another archive. The capability object is frozen.

### Privacy-preserving memo retrieval, transparent support, TEX, and composable hops

- **Shielded-only default UAs & standalone transparent addresses**:
  `DEFAULT_UA_RECEIVER_SET` is `"shielded"` (Orchard + Sapling, never embedding
  P2PKH). Use `wallet.nextTransparentAddress()` to rotate standalone BIP-44
  external transparent addresses (enforcing a 20-address unused gap limit).
- **PIR-only memo retrieval (`memoFetch`)**:
  Defaults to `"pir-only"` when the transport provides Enhance PIR (and
  `"on-demand"` otherwise). Pure-Ironwood receipts recover memos privately via
  Enhance PIR; out-of-PIR transactions never trigger automatic single-block or
  raw-txid fetches. Pass `memoFetch: "pir-plus-shared-tip"` to opt in to
  unconditional aligned 10-block near-tip cover buckets, or call
  `wallet.fetchTxDetailsPrivate(txid)` on demand for a single mined transaction
  (fetches a full aligned 10-block cover window, never `(h, h)`).
- **End-to-end transparent discovery & ZIP-320 TEX**:
  Use `transparentScan: "compact-plus-pir"` to combine all-pool compact block
  scanning (`birthday..tip`) with Transparent PIR v12 for pre-birthday history.
  Call `wallet.sendTex(texAddress, amountZec, opts)` for compliant two-step
  shielded → ephemeral transparent → TEX sends; `beforeSubmit` receives both
  ordered `txids` and any partial step-2 failure preserves reservations without
  rolling back an accepted step 1.
- **Composable network hops & pluggable PIR backends**:
  Combine `directHop`, `nymHop`, `ohttpHop`, and `createSplitHopRouter`, then
  pass `router` and/or `pirBackends` (`createHopEnhancePirTransport`,
  `createHopTransparentPirTransport`) to `createWallet(...)` or
  `grpcWebTransport(url, { hop })`. Note: `cdnSegmentTransport` has been removed
  in favor of direct/OHTTP/PIR transports.

Call `wallet.retryPendingSubmission(txid, { signal })` from an explicit recovery
action to resubmit one saved transaction. The canonical lowercase transaction ID
selects Rust-owned signed bytes; the API does not expose those bytes or sign a
new payment. No unlock or mnemonic is required. It holds the spend lock,
refreshes the current wallet and commits its state before submitting once with
`SubmissionContext`. The result is `{ txid }`; acknowledgement leaves the payment
pending until the chain confirms it. Failure preserves its existing receipt and
input reservations, including when the node refuses this retry. Lock, close,
replacement and caller cancellation abort the request and fence late results.
The method does not change the client's submission policy. Check
`SDK_TRANSPORT_CAPABILITIES.pendingSubmissionRetry === true` before exposing this
action with a separately supplied archive. Never use a new `send` to recover an
uncertain payment.

Check `SDK_TRANSPORT_CAPABILITIES.requiredBirthdayTreeState === true` before
using strict mode with a separately supplied SDK archive. Older archives lack
this export, even when their package version is the same. Set
`requireBirthdayTreeState: true` when a cold scan must have its birthday frontier. For birthday heights above one, missing or failed `treeState` refuses
sync before requesting compact blocks, including chain-tip overlap probes. Rust checks that its height is birthday
minus one, validates an optional network, decodes the frontiers, and binds the
first block's parent hash to that state. Every compact block must carry 32-byte
hash and parent-hash fields; malformed single blocks and batches refuse before
scan mutation. Engine apply failures retire the failed in-memory session; an
ordinary corrected retry hydrates the last saved wallet without resetting it.
A different frontier cannot replace
already seeded or scanned trees. Genesis restores need no preceding frontier.
`subtreeRoots` supports pruning and remains optional. Signed metadata, endpoint
consent and durable publication checkpoints belong to the application adapter.

Expose only supported optional transport methods. Without `tx` or `sharedMemos`,
memo enhancement is unavailable; `memoFetch: "on-demand"` leaves ordinary scans
free of selective transaction lookups. Without `submit`, the transport cannot
broadcast. Optional `info`, `mempool` and `submit` accept cancellation signals.
Provider reads during initialization, scan overlap, backfill, subtree paging,
UTXO preflight and memo enhancement stop waiting promptly when ownership or
the active operation is cancelled, even if the provider ignores its signal.
Late responses cannot update the wallet. Changing memo privacy policy ends
that optional phase without cancelling the enclosing chain scan.
Cancellation after submission starts still has an unknown outcome and retains
the original pending payment. Transport reads receive the wallet operation's
signal; late responses cannot revive a closed or replaced wallet.

The repository's `scripts/grpc-web-proxy.mjs` binds loopback and converts binary
gRPC-Web to a fixed native gRPC upstream. It forwards protocol headers only and
streams responses with cancellation and backpressure. For a remote upstream,
transparent methods are denied unless `--allow-transparent` is supplied: a
loopback URL must not silently bypass the remote-address disclosure policy.
This development adapter does not implement public-service quotas, TEE
attestation, oblivious transport or PIR. Explicit remote HTTP configuration is
still possible; it is not a guarantee of encrypted upstream transport.

## Errors

Every failure is a `WalletError` with a stable `code` and a user-facing
message (`walletErrorMessage`). Switch on `code`; do not parse `message`, which
is diagnostic text that changes. `broadcast_failed` means the outcome is
unknown: the transaction (`error.txid`) is saved, so show it as pending. The
submission policy controls sync resubmission; an explicit recovery action can
retry only those saved bytes. Never offer a replacement payment as recovery.
`broadcast_rejected` means the node refused the request. A fresh send is undone;
a saved-byte retry preserves the earlier receipt and reservations. `wallet_changed` means
another tab saved the wallet first; this tab has reloaded it, so retry.
Passkey failures are `PasskeyError`s. Use `isPasskeyCancel(e)` to ignore
cancellations.

## Native engine

<!-- sdk-example: native-wallet -->
```ts
import { createNativeWallet, NATIVE_BRIDGE_URL } from "@z-stack/sdk/native";

export function connectDesktop(token: string) {
  return createNativeWallet(NATIVE_BRIDGE_URL, { token });
}
```

Supply the desktop bridge's bearer token from your application. This separate
native surface calls the desktop engine over loopback; it does not expose browser
storage, hardware restore or browser-only transparent-send methods.
Do not call `initialize()` or `createWallet()` for it. The `:8787` JSON API
holds the wallet: never bind or proxy it off localhost.

The source-built native engine checks a saved block's height and hash with a
public `GetTreeState` request before accepting an unchanged or shorter tip.
If the hash changed, it searches at most 32 stored block checkpoints for a common
ancestor. A successful rewind unmines affected transactions while retaining their
identities and signed payment receipts. Missing evidence or an unsupported fork
rejects sync without replacing the wallet database. This check leaves the existing
download and scan profiles unchanged.

## Advanced

- **`@z-stack/sdk/engine`** exposes experimental `initialize` and `createWasmClient` primitives. Prefer `createWallet` with its thread options, transactional storage and custom `BlockTransport` for browser integrations.
- **`@z-stack/sdk/lab`** holds lab and benchmark helpers: loopback endpoints, scan-worker controls and thread tuning. It is not a stable surface.
- **Building from source:** in z-stack, run `pnpm build:wasm && pnpm build:wasm:mt`, then build `@z-stack/core`, `@z-stack/passkey`, and `@z-stack/sdk` in that order with `pnpm --filter <package> build`. Rebuild the WASM artifacts after Rust changes; the package build copies the existing artifacts.

The WASM build scripts treat `CARGO_TARGET_DIR` as a cache base and own separate
`wasm-st` and `wasm-mt` children beneath it, or beneath the repository's `target`
directory when unset. They verify the emitted module's actual thread capabilities
before recording build integrity.

WASM seed sends emit `wallet.on("broadcast", ({ kind, txid }) => …)` immediately
before submission, after the pending transaction has been saved. Consumers can
keep uncertain sends pending even if a later snapshot refresh fails. Construction
and proving failures emit no broadcast event. This event is specific to the WASM
seed send/shield path; hardware sends retain their per-operation `onStage` callback.

Create/import return `already_exists` when a saved wallet is present unless
`replace: true` was explicitly supplied. Confirm the existing wallet's backup
before setting that option. The final claim checks the slot atomically, so a
late save in another tab cannot be silently overwritten.

Every public browser method normalizes errors to `WalletError`. Lifecycle codes
include `busy`, `closed`, `cancelled`, `not_initialized` and `not_found`.
After submission starts, `broadcast_failed` carries `txid`, including when the
client closes or the wallet changes. Check that transaction; do not construct
another payment merely because the UI could not refresh.

`send(..., { signal, beforeBroadcast })` also guards software and hardware sends.
`shield(thresholdZat, { signal, beforeBroadcast })` provides the same pre-submission
authorization check for browser shielding. Abort on logout and bind the predicate to
the initiating wallet session. Cancellation after submission must preserve the saved
transaction and its outcome; do not start another shielding transaction automatically.
The signal/review predicate prevents submission when cancelled before the final
check. Proof work may finish before cancellation is observed. Cancellation
cannot retract a request that has already started.

## Rescan an earlier range

```ts
import { validateBirthdayInput } from "@z-stack/sdk";
validateBirthdayInput(input); // Local syntax/calendar check before clearing secret inputs.
wallet.lock();
await wallet.rescan({ birthday: input });
await wallet.sync();
```

`rescan` is a browser-wallet method. It keeps account keys, hardware metadata,
view-only status, current addresses and the next address index. It removes scan
state and old birthday frontiers, then saves the new birthday atomically before
returning. A failed save restores the in-memory state; a stale tab adopts the
newer committed wallet. Close, deletion and replacement never revive the old session.
It rejects later birthdays, unresolved unmined outgoing transactions and ranges
beyond the default scan limit unless the client permits deep syncing (`deepSync`; local pipe clients permit it by default).
It does not unlock the seed or enable automatic shielding. Use the older
`resetScan()` only for same-birthday repair with a deliberately reviewed workflow.
A rescan cannot recover a transaction absent from the configured server’s chain.


## Encrypted local storage

`storageKey` encrypts everything the wallet persists. The application owns the
key; see [encryption at rest](STORAGE.md#optional-encryption-at-rest).

<!-- sdk-example: encrypted-store -->
```ts
import { createWallet, indexedDbWalletStorage, inspectWalletStore } from '@z-stack/sdk';
declare function appStorageKey(): Promise<Uint8Array>;
export async function openWallet() {
  const storage = indexedDbWalletStorage({ name: 'my-app-wallet' });
  const { encrypted } = await inspectWalletStore({ storage });
  const storageKey = encrypted ? await appStorageKey() : undefined;
  return createWallet({ network: 'testnet', server: 'https://zcash-testnet.chainsafe.dev', storage, storageKey });
}
```

## Address at a chosen diversifier index

`unifiedAddressAt(ufvk, network, receivers, index)` returns the unified address
at that diversifier index, for example one address per invoice. It is pure: it
does not write the wallet store or advance the wallet's next address. Orchard
and Sapling scanning detects funds sent to any index. Use `'orchard'`.

<!-- sdk-example: address-at-index -->
```ts
import { isWalletError, unifiedAddressAt } from '@z-stack/sdk';
declare const ufvk: string;
export function invoiceAddress(invoice: number): string {
  return unifiedAddressAt(ufvk, 'testnet', 'orchard', invoice).address;
}
export function shieldedAddress(index: bigint): string | null {
  try {
    return unifiedAddressAt(ufvk, 'testnet', 'shielded', index).address;
  } catch (error) {
    if (isWalletError(error) && error.code === 'invalid_diversifier_index') return null;
    throw error;
  }
}
```

Indices run from 0 to 2^88 - 1. Index 0 gives the same address as
`unifiedAddressForSet(ufvk, network, 'orchard')`. About half of all indices have
no Sapling receiver: with `'shielded'` or `'full'` these reject with
`invalid_diversifier_index`, or pass `{ invalidIndex: 'next' }` to receive the
first valid index above it (`result.diversifierIndex`). Every requested receiver
is always present. `'full'` adds a transparent receiver and requires
`{ allowTransparent: true }`: transparent scanning only looks a gap limit past
the last used transparent index, so funds sent to an arbitrary transparent index
may not be found. Call it after `createWallet` or `initialize`.

## Network-aware date estimates

Wallet create/restore/rescan operations resolve date birthdays using their own
network. Standalone helpers default to mainnet; pass the network explicitly for
another chain:

<!-- sdk-example: network-birthday -->
```ts
import { blockSpacingSeconds, heightFromDate } from '@z-stack/sdk';
declare const tipHeight: number;
const seconds = blockSpacingSeconds('testnet', tipHeight);
const birthday = heightFromDate('2026-09-20', tipHeight, 'testnet');
```

The estimate spans historic spacing changes, including NU7's 25-second blocks.
An exact birthday height remains preferable. Regtest helpers accept
`{ network: 'regtest', regtestNu7Height: 250 }` for a matching custom schedule.
Wallet runtime options use `regtestNu63Height` and optional `regtestNu7Height`;
NU7 must activate after NU6.3. Set these before opening a wallet.

The repository diagnostic app accepts `?regtestNu63=150&regtestNu7=250` for a
matching custom fixture. Both runtime initialization and birthday previews use
those heights. Reload after changing the query settings; configure the selected
loopback transport separately.


## Browser sync status and outage policy

`wallet.on("sync", event => ...)` includes `activity` for browser operations:
`loading`, `syncing`, or `waiting_for_server`. These typed values are independent
of native scan stages and display headings. Use them for loading and reconnecting
copy; keep existing activity visible during scans. Native bridge events may omit
this browser-only field.

`createWallet({ ..., lightServerGraceMs: 15000 })` changes the transient sync
outage grace, measured from the first failed request. The default is 90,000 ms;
zero stops after the first failure. This is not an overall deadline or an override
of transport request timeouts. `wallet.cancelSync()` interrupts both retry waits
and supported transport requests without discarding committed progress.

An additional client in the same page rejects with `owner_conflict`. The standalone
`forgetWallet()` also returns `owner_conflict` while a client owns the engine;
use that client’s `forget()` method instead. Reuse the
owner or await its `close()` before opening another. A competing action on that
client still uses `busy`. The React example serializes StrictMode teardown and
remount rather than creating overlapping owners.

### Birthday date estimates

Use `parseBirthdayInput(date, tipHeight, network, tipTimeUnix)` for a date-based
scan start, or `dateFromHeight(height, tipHeight, network, tipTimeUnix)` for an
approximate date. The optional fourth argument anchors the observed tip in Unix
seconds and defaults to the current clock. Estimates account for Blossom and
NU7 (25-second blocks on Mainnet from 3,543,405 and Testnet from 4,465,026).
Date inputs include a time-based safety margin; exact heights remain exact.
A date estimate is not a chain timestamp lookup. Prefer a known block height
before the first deposit when one is available.
