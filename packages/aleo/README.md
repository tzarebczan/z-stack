# `@z-stack/aleo`

Optional Aleo USDCx ("Private dollars") primitives for `z-stack` integrations.

`@z-stack/aleo` is strictly opt-in and never imported by `@z-stack/sdk`. It performs zero network requests and loads zero WASM binaries until explicitly invoked by the caller.

## Capabilities

- **Local SLIP-0010 BLS12-377 HD derivation** (`m/44'/683'/0'/0'`, Shield-compatible) using WebCrypto HMAC-SHA512. Intermediate byte buffers are zeroed after derivation and WASM key handles are freed (JavaScript strings such as the mnemonic or exported private key remain subject to JS GC).
- **Public & private USDCx balances** for `usdcx_stablecoin.aleo` (ARC-22, 6 decimals), combining `balances` mapping lookups with Record Scanner + local view-key decryption.
- **ARC-22 USDCx transfers**: `transfer_private`, `transfer_public`, `transfer_public_to_private` (shield), `transfer_private_to_public` (unshield), and `join` (record consolidation).
- **Sealance freeze-list compliance proofs**: fetches and locally verifies `[MerkleProof; 2]` non-inclusion proofs against `usdcx_freezelist.aleo`.
- **Delegated proving + FeeMaster**: builds proving requests locally and submits to `https://edge.provable.com/api/prove` with `useFeeMaster: true` by default so browser users do not need native `ALEO` gas.

## Privacy & Trust Model Disclosures

Integrations exposing `@z-stack/aleo` to end users should clearly disclose:

1. **Compliant privacy (unlike Zcash shielded pools)**: USDCx private transfers hide sender, recipient, and amount from the public ledger, but require a freeze-list non-inclusion proof (`usdcx_freezelist.aleo`) and emit an encrypted `ComplianceRecord` readable by the stablecoin issuer's compliance key.
2. **Delegated proving & scanning**: When using Provable's hosted edge gateway (`https://edge.provable.com`), delegated proving receives proving inputs and remote record scanning encrypts and sends the account's Aleo view key to Provable's scanner service so it can decrypt and index owned records on an ongoing basis. Ask for explicit consent before scanning and call `revokeScanner()` when disabling (noting that revocation cannot undo past view-key disclosure).
3. **Browser CORS / relay**: Provable's `/api/prove` and `/api/scanner` endpoints do not send CORS headers for arbitrary browser origins; browser apps require an origin allowlist from Provable or a narrow proxy/relay.

## Peer Dependency

Install `@provablehq/sdk` (`^0.13.0`) in the consuming app to enable Aleo account derivation, record scanning, and proving.
