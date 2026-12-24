# `@z-stack/aleo`

Optional Aleo USDCx ("Private dollars") primitives for `z-stack` integrations.

`@z-stack/aleo` is strictly opt-in and never imported by `@z-stack/sdk`. It performs zero network requests and loads zero WASM binaries until explicitly invoked by the caller.

## Capabilities

- **Local SLIP-0010 BLS12-377 HD derivation** (`m/44'/683'/0'/0'`, Shield-compatible) using WebCrypto HMAC-SHA512. Intermediate byte buffers are zeroed after derivation and WASM key handles are freed (JavaScript strings such as the mnemonic or exported private key remain subject to JS GC).
- **Public & private USDCx balances** for `usdcx_stablecoin.aleo` (ARC-22, 6 decimals), combining `balances` mapping lookups with Record Scanner + local view-key decryption.
- **ARC-22 USDCx transfers**: `transfer_private`, `transfer_public`, `transfer_public_to_private` (shield), `transfer_private_to_public` (unshield), and `join` (record consolidation).
- **Sealance freeze-list compliance proofs**: fetches and locally verifies `[MerkleProof; 2]` non-inclusion proofs against `usdcx_freezelist.aleo`.
- **Delegated proving + FeeMaster**: builds proving requests locally and submits to `https://edge.provable.com/api/prove` with `useFeeMaster: true` by default so browser users do not need native `ALEO` gas.

- **Proving on the user's device** (opt-in): proves in WebAssembly instead of sending proving inputs to Provable. See [below](#proving-on-the-users-device).

## Privacy & Trust Model Disclosures

Integrations exposing `@z-stack/aleo` to end users should clearly disclose:

1. **Compliant privacy (unlike Zcash shielded pools)**: USDCx private transfers hide sender, recipient, and amount from the public ledger, but require a freeze-list non-inclusion proof (`usdcx_freezelist.aleo`) and emit an encrypted `ComplianceRecord` readable by the stablecoin issuer's compliance key.
2. **Delegated proving & scanning**: When using Provable's hosted edge gateway (`https://edge.provable.com`), delegated proving receives proving inputs and remote record scanning encrypts and sends the account's Aleo view key to Provable's scanner service so it can decrypt and index owned records on an ongoing basis. Ask for explicit consent before scanning and call `revokeScanner()` when disabling (noting that revocation cannot undo past view-key disclosure).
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

- **Files.** `pnpm build:aleo-prover` writes `packages/aleo/prover-assets`. Serve that directory from the page's own
  origin as `assetsUrl`; it is about 24 MB (12 MB compressed), and nothing loads before the first use. The first proof also
  fetches 91 MB of public setup files, whose hashes the prover checks and which the browser then caches.
- **Page.** The CSP has to allow `'wasm-unsafe-eval'` and workers from the page's own origin. Threads need cross-origin
  isolation: `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. Safari does not know
  `credentialless`, the milder value of the latter. Without isolation, as in many embedded pages, a proof runs on one
  thread and takes several times as long; `aleoProvingThreads()` tells.
- **GPU.** With threads and WebGPU, a GPU takes part of the work if that is faster on this device. `gpu: "off"` prevents it,
  and `warmUp()` tells whether it does.
- **Fees.** Provable's FeeMaster pays only for proofs it makes. Here the sender pays from their public ALEO
  (`{ kind: "self" }`), or a sponsor does (`{ kind: "sponsor", authorizeFee }`). A sponsor sees the execution's
  transitions, which are public once it is broadcast, and returns a signed fee; `packages/aleo/fee-signer` is the module
  for its server.
- **Uncertain broadcasts.** The transaction's ID is known before it is sent, and `beforeSubmit` receives it. Save it
  there: a `submission_unknown` error means that ID may still confirm.
- **What the network still learns.** The node that serves state paths sees which record commitment is about to be spent,
  and the node that takes the broadcast sees the IP address it comes from, unless a proxy hides it.

## Peer Dependency

Install `@provablehq/sdk` (`^0.13.0`) in the consuming app to enable Aleo account derivation, record scanning, and proving.
