# `@z-stack/aleo`

Optional Aleo USDCx ("Private dollars") primitives for `z-stack` integrations.

`@z-stack/aleo` is strictly opt-in and never imported by `@z-stack/sdk`. It performs zero network requests and loads zero WASM binaries until explicitly invoked by the caller.

## Capabilities

- **Local SLIP-0010 BLS12-377 HD derivation** (`m/44'/683'/0'/0'`, Shield-compatible) using WebCrypto HMAC-SHA512. Intermediate byte buffers are zeroed after derivation and WASM key handles are freed (JavaScript strings such as the mnemonic or exported private key remain subject to JS GC).
- **Public & private USDCx balances** for `usdcx_stablecoin.aleo` (ARC-22, 6 decimals), combining `balances` mapping lookups with Record Scanner + local view-key decryption.
- **ARC-22 USDCx transfers & automatic consolidation**: `transfer_private`, `transfer_public`, `transfer_public_to_private` (shield), `transfer_private_to_public` (unshield), `join`, `planUsdcxTransfer`, and `consolidateUsdcxRecords`. Private and unshield transfers can opt into automatic multi-record consolidation (`autoConsolidate: true`, default `false`).
- **Sealance freeze-list compliance proofs**: fetches and locally verifies `[MerkleProof; 2]` non-inclusion proofs against `usdcx_freezelist.aleo`.
- **Delegated proving + FeeMaster**: builds proving requests locally and submits to `https://edge.provable.com/api/prove` with `useFeeMaster: true` by default so browser users do not need native `ALEO` gas.

- **Proving on the user's device** (opt-in): proves in WebAssembly instead of sending proving inputs to Provable. See [below](#proving-on-the-users-device).

## Privacy & Trust Model Disclosures

Integrations exposing `@z-stack/aleo` to end users should clearly disclose:

1. **Compliant privacy (unlike Zcash shielded pools)**: USDCx private transfers hide sender, recipient, and amount from the public ledger, but require a freeze-list non-inclusion proof (`usdcx_freezelist.aleo`) and emit an encrypted `ComplianceRecord` readable by the stablecoin issuer's compliance key.
2. **Delegated proving & scanning**: When using Provable's hosted edge gateway (`https://edge.provable.com`), delegated proving receives proving inputs (proving on the device avoids that) and remote record scanning encrypts and sends the account's Aleo view key to Provable's scanner service so it can decrypt and index owned records on an ongoing basis. Ask for explicit consent before scanning and call `revokeScanner()` when disabling (noting that revocation cannot undo past view-key disclosure).
3. **Browser CORS / relay**: Provable's `/api/prove` and `/api/scanner` endpoints do not send CORS headers for arbitrary browser origins; browser apps require an origin allowlist from Provable or a narrow proxy/relay.

## Proving on the user's device

Delegated proving with Provable's FeeMaster stays the default. Passing `local` to a transfer, or to `joinUsdcxRecords`,
proves in the browser instead: Provable then sees what the chain shows of the finished transaction, and none of its
private inputs.

```ts
import { aleoLocalProvingObstacle, createAleoLocalProver, executeUsdcxTransfer } from "@z-stack/aleo";

const obstacle = aleoLocalProvingObstacle(); // null, or why this browser cannot prove
const prover = createAleoLocalProver({
  assetsUrl: new URL("/aleo-prover", location.href).href,
  setupUrl: "https://s3.us-west-1.amazonaws.com/mainnet.parameters",
});
await executeUsdcxTransfer({ ...transfer, local: { prover, feePayer: { kind: "self" } } });
```

- **Preparing.** `prepareUsdcxTransfer({ rpc, mode, local: { prover }, signal })` loads the prover and builds the keys
  while the user still fills in a form, which is a third or more of the first proof's time. Abort `signal` when the form
  closes; until then, or for five minutes, the keys stay in memory. `aleoSetupCached({ assetsUrl, setupUrl })` tells
  whether the setup files are on the device already, so that a page can prepare early without a large download that may
  turn out to be unwanted.
- **Signing.** The prover's worker also signs the transfer, and the fee if the sender pays it, so it receives the private
  key: let the page's CSP keep scripts to its own origin, and abort `signal` when the wallet locks. The SDK would do it on the page's own thread, and block that for seconds the first time. A prover with its own
  `createWorker`, such as one in an app, leaves the signing to the SDK. Its program reads use the RPC client's
  transport. Each SDK authorization has a 30-second deadline. Aborting `signal` stops the reads and the wait for
  signing; a late signature cannot proceed to proving or submission.
- **Programs.** A node could pass off a program that reveals what USDCx keeps private, so only the deployments in
  `USDCX_PROGRAMS` are accepted, and anything else fails with `unsupported_program`. When USDCx is upgraded, run
  `node scripts/update-usdcx-pins.mjs --save=directory`, review the sources and release a new version. The prover is for
  mainnet.
- **Files.** `pnpm build:aleo-prover` writes `packages/aleo/prover-assets`. Serve that directory from the page's own
  origin as `assetsUrl`; it is about 24 MB (12 MB compressed), and nothing loads before the first use. The first proof also
  fetches public setup files, whose hashes the prover checks and which the browser then caches: 3 MB for a public
  transfer, 16 MB for shielding, and 91 MB for whatever spends a record.
- **Apps.** A web view gets no threads on Android, and its page has less memory than an app. An Android or iOS app can prove
  for the page in its web view with [`native/aleo`](https://github.com/tzarebczan/z-stack/tree/main/native/aleo):
  `const app = findAleoNativeApp()` finds it, and `createAleoNativeProver(app)` takes the place of
  `createAleoLocalProver`. The app downloads the setup files, and the page then needs neither `assetsUrl` nor the CSP below.
- **Page.** The CSP has to allow `'wasm-unsafe-eval'` and workers from the page's own origin. Threads need cross-origin
  isolation: `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Safari does not know
  `credentialless`, the milder value of the latter. Without isolation, as in many embedded pages, a proof runs on one
  thread and takes several times as long; `aleoProvingThreads()` tells.
- **GPU.** With threads and WebGPU, a GPU takes part of the work if that is faster on this device. `gpu: "off"` prevents it,
  `"always"` uses even a slow one, for tests, and `warmUp()` tells whether it does.
- **Fees.** Provable's FeeMaster pays only for proofs it makes. Here the sender pays from their public ALEO
  (`{ kind: "self" }`), or a sponsor does (`{ kind: "sponsor", authorizeFee }`). A sponsor sees the execution's
  transitions, which are public once it is broadcast, and returns a signed fee; `packages/aleo/fee-signer` is the module
  for its server.
- **Uncertain broadcasts.** The transaction's ID is known before it is sent, and `beforeSubmit` receives it. Save it
  there: a `submission_unknown` error means that ID may still confirm. `maySubmit` is asked before every attempt to send,
  for example whether this tab still holds a lock. That also holds for transfers that Provable proves.
- **What the network still learns.** The node that serves state paths sees which record commitment is about to be spent,
  and the node that takes the broadcast sees the IP address it comes from, unless a proxy hides it. The record scanner,
  which finds the records to spend, still holds the view key and sees every record.

## Automatic multi-record consolidation

Private and unshield transfers spend a single `Token` record on Aleo. When a wallet's private USDCx is split across
multiple records, `executeUsdcxTransfer` and `wallet.transferUsdcx` throw `AleoError("record_fragmented")` by default
(`autoConsolidate: false`) so callers never silently broadcast unjournaled joins. Pass `autoConsolidate: true`
(ideally with `onJoinStep` for durable journaling) to automatically join the minimal subset of records first.

```ts
// The app opts in once. No batch picker or strategy UI is needed.
await wallet.transferUsdcx({ mode: "private", recipient, amount, local, autoConsolidate: true, onJoinStep });
```

- **One action, not one atomic transaction.** The deployed `transfer_private` and `transfer_private_to_public`
  each take one token record. `join` adds two amounts into a record owned by the first input's owner; the
  `aj_usdcx_stablecoin_2_10.aleo` wrapper checks equal owners and has no recipient. A completed join remains
  in the sender's wallet even if a later step fails. Never retry an uncertain submission as a new payment.
- **Preview.** `planUsdcxTransfer(records, amount, { local, joinStrategy, maxBatchSize, localPrograms,
  maxJoinRecords, excludeRecordKeys })` needs no network or WASM. For previews, `local` is `true` for web,
  `"native"` for the native bridge and `false` for delegated. Transfer and consolidation calls infer this from
  `local.prover`. The planner excludes pending and duplicate records, prefers the smallest covering single record,
  otherwise picks the minimum count (default cap 16). It returns `records`, `joinCount`, `rounds`, `maxBatchSize`,
  `steps` and `joinBaseFeeMicrocredits`. This last field models only the [mainnet join base fees](https://docs.aleo.org/build/common-uses/record_autojoin#cost-table),
  not the final payment, fee reserve, a live quote or a custom deployment. Quotes and caps still apply at execution.
- **Optional `joinStrategy`.** `"balanced"` (default) minimizes modeled fees plus a 2,000 microcredit weight per
  confirmation. The weight is not charged. `"economy"` minimizes modeled fees; `"fastest"` minimizes sequential
  join transactions, breaking ties on fees. This is a latency proxy, not a guarantee. Each k-input join removes
  k−1 records. For ten inputs, balanced uses 4+4+4 on web (14,418 microcredits) or 6+5 on native (15,727).
  Economy picks 4+4+4 on both. The final payment is separate. Execution follows the same ordered plan as preview.
- **Ceilings.** `maxBatchSize` is a limit, not a requested batch size. Browser and unknown provers default to 5
  (targeting under 1 GiB, not guaranteed); native to 9 (setup exponent 19); delegated to 10. Use a lower limit
  for constrained devices. Custom local pin sets default to the contiguous supported range starting at 2. Local
  proving requires a pin for each wrapper used; the bare two-record join does not require the wrapper.
- **Reuse.** The SDK keeps the local session warm through confirmations and can prepare the final transfer's
  public circuit keys while waiting for the last join. No parallel spending, signing or speculative submission.
- **No scanner lag between rounds.** Each confirmed join transaction is fetched via `rpc.getConfirmedTransaction(txId)`
  and its output `Token` record is decrypted directly with `decryptJoinedUsdcxRecord` / `waitForUsdcxJoinOutput`
  (verifying owner and sum of inputs, and waiting with bounded backoff for `rpc.getStatePaths` when proving locally).
- **Safe journaling & self-paid fee checks.** When the sender pays network fees (`local.feePayer.kind === "self"` or
  delegated `useFeeMaster: false`), total estimated public ALEO for all planned join steps plus the final transfer is
  checked before the first join runs. Pass `onJoinStep` (`beforeSubmit`, `onSubmitted`, `onConfirmed`), `signal`, and
  `maySubmit` to journal each intermediate join and stop cleanly before submitting if the wallet locks or cancels.
- **Manual consolidation.** `consolidateUsdcxRecords` / `wallet.consolidateUsdcxRecords` consolidates up to
  `maxRecords` (default `16`) unspent records down to one using the same engine.

## Peer Dependency

Install `@provablehq/sdk` (`^0.13.0`) in the consuming app to enable Aleo account derivation, record scanning, and proving.

## Withdraw private USDCx to USDC

`wallet.withdrawUsdcx` submits the Aleo side of a [Circle xReserve withdrawal](https://docs.aleo.org/build/common-uses/usdcx_bridge).
It requires local proving, the reviewed mainnet programs and an explicit destination: `"ethereum"` (Circle domain 0)
or `"arc"` (26). These numbers are **not** EVM chain IDs. No delegated fallback, separate public transfer to the
sender or new program deployment is needed.

After confirmed joins, a low-memory browser can restart an idle worker before the burn. This releases the
join heap and reloads public setup files (normally cached; they may download again if not). A threaded worker can reuse
the compiled WebAssembly module when the URL and manifest digest match. It does not reuse an instance,
heap or wallet state. The prover prepares the nested transfer before the wrapper and inclusion. It never interrupts another caller's proof.
Native and high-memory workers keep their session. This is a memory optimization, not a hard heap limit.

```ts
import { getUsdcxWithdrawalLimits, parseUsdcx } from "@z-stack/aleo";

// Show the destination, full address, amount, privacy implications and fees before approval.
const limits = await getUsdcxWithdrawalLimits(wallet.rpc);
const amount = parseUsdcx("7.00"); // 7_000_000 micro-USDCx
if (limits.paused || amount < limits.minimum || amount > limits.maximum) throw Error("Withdrawal unavailable");
const burn = await wallet.withdrawUsdcx({
  destination: "ethereum", recipient: approvedEvmAddress, amount, local,
  records, excludeRecordKeys, autoConsolidate: true, onJoinStep, onRecordSelected,
  beforeSubmit: ({ transactionId }) => journalBurn(transactionId), maySubmit, signal,
});
// burn.status === "burn_submitted". Persist burn.transactionId and reconcile it on Aleo.
```

- **Irreversible destination.** Confirm the entire `0x` address and network with the user. The SDK rejects zero,
  non-20-byte and incorrectly checksummed mixed-case addresses. Single-case addresses carry no checksum. It left-pads
  the bytes with 12 zeros, preserving order, then checks the public V2 burn arguments in the proven transaction before
  broadcasting. It cannot verify that the user controls the destination or that a recipient contract accepts USDC.
- **Public disclosure.** `shielded_usdcx_wrapper.aleo/private_burn` spends one private record and credits the wrapper,
  which calls `usdcx_bridge_v2.aleo/burn_public`. The amount, destination domain and EVM address are public, including
  to a fee sponsor. The sender's change remains private. Normal compliance checks and scanner disclosures apply.
- **Consolidation and fees.** The same opt-in planner and per-join journaling apply. Without `autoConsolidate`,
  fragmentation fails before signing. Self-paid joins budget the burn as well (19,818 microcredits at the pinned
  editions). The actual quote must still fit the per-transaction cap. A sponsor must explicitly support bridge burns.
  The SDK checks minimum, maximum and pause state before spending and again after joins. Finalization can still reject
  a burn, and earlier joins and their fees remain in effect.
- **Settlement.** The returned ID and `wallet.getTransactionStatus` concern Aleo only. An accepted broadcast is not a
  confirmed burn. A confirmed burn is not evidence of USDC delivery. Track destination settlement separately. On
  `submission_unknown`, reconcile the journaled ID rather than constructing a replacement withdrawal. This path has
  been tested with synthetic records and ledger state, not a live cross-chain withdrawal.
