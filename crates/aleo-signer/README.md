# Aleo signer

What an Aleo wallet does with its keys, on the user's device and without `@provablehq/sdk`: that SDK and its WebAssembly
are GPL-3.0, while snarkVM is Apache-2.0. It derives an account from a 32-byte seed, opens the account's records, signs
calls and shows that an address is not on USDCx's freeze list.

It proves nothing. `aleo-prover` or Provable's proving service turns a signed call into a transaction.

| Part | What it is |
| --- | --- |
| `src` | The signer, a WebAssembly module |
| `client` | TypeScript without dependencies: the signer's worker, and clients for Provable's record scanner and proving service |
| `stubs` | Stand-ins for two crates, see [licences](THIRD_PARTY_LICENSES.md) |
| `check` | Proves with `aleo-prover` what was signed here |

No package uses it yet. [SWITCHING.md](SWITCHING.md) is the plan for `@z-stack/aleo`.

## Who learns what

Keys, decrypted records and signing stay on the device. Two services of Provable still learn a lot, which a wallet has to
say before it uses them:

- **The record scanner** gets the account's view key when it is registered. It can read every record of the account, past
  and future. Revoking ends the scan, but cannot take the key back.
- **The proving service** gets the signed call with its inputs: for a private transfer the recipient, the amount and the
  record it spends. It cannot sign another payment. It also decides when, and whether, to broadcast.

So a payment that Provable proves does not happen entirely on the device, and a wallet must not say that it does.

## Measured

snarkVM 5.1.0, in a Chromium worker on a busy machine; times varied by a factor of two and more. Not measured on a phone.

| | |
| --- | --- |
| WebAssembly | 3.5 MB, 0.7 MB with gzip |
| Start and derive an account | about 0.1 s |
| Read the four USDCx programs | 0.5 to 1.4 s |
| First signature | 1.2 to 2.8 s; it sets up tables |
| Later signatures | under 20 ms public, 45 to 100 ms private |

## Build and check

```sh
node scripts/build-aleo-signer.mjs    # into crates/aleo-signer/dist
node scripts/test-aleo-signer.mjs     # in Chromium, through the client and its worker
node --import tsx --test crates/aleo-signer/client/client.test.ts
cargo test --release --manifest-path crates/aleo-signer/Cargo.toml

node scripts/fetch-aleo-setup.mjs <directory>   # 91 MB
cargo run --release --manifest-path crates/aleo-signer/check/Cargo.toml -- <directory>
```

The last one proves and verifies a public and a private USDCx transfer, on a made-up ledger. The other USDCx functions
(shield, unshield, join) have not been proven yet.

## Know before using it

- snarkVM panics when a program's arithmetic overflows, and a panic ends the WebAssembly module. USDCx calls whose
  amounts do not work out are refused before that. After any other crash the client starts a new worker, and the call
  fails with `AleoSignerStopped`: nothing was signed.
- The caller has to check program sources against known hashes, as `packages/aleo` does for proving on the device. A
  changed program could make a call reveal its private inputs.
- Keys cross to the worker as strings, which JavaScript cannot erase.
- Save an authorization before it is submitted. Its transition IDs are those of the finished transaction, so a payment
  whose answer was lost can be looked up. Submitting the same authorization again cannot pay twice.

## Sources

- snarkVM 5.1.0 from crates.io, Apache-2.0, and its published source.
- `usdcx_stablecoin.aleo` as deployed on mainnet, for what a freeze-list proof has to show.
- `crates/aleo-prover` and `packages/aleo` in this repository, Apache-2.0: the worker's design, and what a wallet needs.
- Provable's public API documentation. It does not say how a view key is laid out for the scanner; that was found by
  sending throwaway accounts.
- `@provablehq/sdk` 0.13.2 was only run, for test vectors and to compare results: the public BIP-39 test phrase and three
  made-up seeds, made-up freeze lists, and the ID that the scanner gives a view key. No SDK source was used for this
  crate. Once, a failed run of the SDK's freeze-list code printed one line of it, an input check, in its error.
- `tests/fixtures/programs.json` comes from Provable's public node.
