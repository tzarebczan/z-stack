# Switching `@z-stack/aleo` to the signer

A plan, for the owners of `packages/aleo` to agree to first. Nothing there has changed.

## What changes

`loadSdk` becomes a signer. Everything else that `@z-stack/aleo` exports can keep its shape.

| Now, with the SDK | Then |
| --- | --- |
| `PrivateKey.from_seed_unchecked`, `Account` in `account.ts` | `signer.account(seed)`; the seed derivation stays |
| `ViewKey`, `RecordCiphertext` in `scanner.ts` | `signer.decrypt(viewKey, records)` |
| `RecordScanner` in `scanner.ts` | `createAleoScanner` |
| `SealanceMerkleTree` in `usdcx.ts` | `signer.freezeListProof(address, tree, root)` |
| `ProgramManager.provingRequest` in `usdcx.ts` | `signer.load(programs)`, `signer.authorize(call)` |
| `AleoNetworkClient.submitProvingRequestSafe` in `usdcx.ts` | `createAleoProver(...).submit(authorization)` |
| `ProgramManager` in `local.ts`, for provers that do not sign | `signer.authorize`, for the call and for its fee |
| `loadDefaultProvableSdk` in `sdk.ts` | removed at the end, with the peer dependency |

Signing in the prover's worker (#128) stays as it is for proving on the device.

What behaves differently:

- **Programs are checked.** Today the SDK signs with whatever source the node returns when Provable proves. The signer
  gets sources that match `USDCX_PROGRAMS`. If USDCx is upgraded, sending stops until the pins are updated.
- **Another endpoint.** `/prove` replaces the deprecated `/prove/request`. Coffer's relay has to allow
  `POST /api/aleo/prove/mainnet/prove`, and has to be deployed before a wallet uses it.
- **No silent retry.** A request to prove is sent once. After a lost answer, the transaction is looked up by the signed
  transition's ID.
- **Files to serve.** `dist/` has to be served from the page's own origin. Coffer's deploy scripts pin the hash of
  `@provablehq/wasm`, and would pin this module's.

## What to compare first

Run both side by side in a test, never both in one shipped build:

1. Accounts for a few thousand random seeds: equal keys and addresses. Done for four.
2. Records of all kinds that USDCx makes: equal plaintexts and record keys, so that records reserved by an open payment
   stay reserved.
3. Freeze-list proofs for made-up lists and the live one. Done for three lists and the live, still empty one.
4. All five USDCx functions, signed by the signer, proven and verified by `aleo-prover`. Signatures are random, so they
   cannot be compared directly. Done for `transfer_public` and `transfer_private`.
5. The scanner's ID for a view key. Done: it is the same, so a wallet keeps its registration and can revoke it.
6. Balance and history of a test wallet, in Chromium, Firefox, Safari and on a phone.
7. With the owner's approval, one small real payment of each kind. Provable's prover has only proven a public transfer of an
   empty account for us, without broadcasting it.

## Order

1. `packages/aleo` takes either a signer or the SDK, chosen by the wallet when it is built.
2. Coffer's relay allows `/prove`.
3. Coffer switches on a preview, then live.
4. After a release without problems, the SDK leaves `packages/aleo` and Coffer's dependencies.

PQ Wallet uses the signer from the start and never ships the SDK. Its build refuses the text `@provablehq/`, which
`packages/aleo` contains until step 4, so until then it takes the clients from here.

## Going back

Build the wallet with the SDK again and deploy it. Nothing stored changes: address, view key, scanner ID, record keys and
the list of open payments stay the same, so this works at any time, also with a payment open. The relay keeps both
endpoints until step 4. Until the SDK is gone from a shipped build, that build is still subject to its licence.
