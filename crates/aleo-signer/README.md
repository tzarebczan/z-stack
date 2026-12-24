# Aleo signer

What an Aleo wallet does with its keys, without `@provablehq/sdk`: that SDK and its WebAssembly are GPL-3.0, while
snarkVM is Apache-2.0. It derives an account from a 32-byte seed, opens the account's records and signs calls. It proves
nothing: `aleo-prover` or Provable's proving service turns a signed call into a transaction.

Stage one, a proof that it works. No package uses it yet. Still missing: the freeze-list proof, and clients for the
record scanner and the proving service.

## Measured

snarkVM 5.1.0, in a Chromium worker on a busy machine. Not measured on a phone.

| | |
| --- | --- |
| WebAssembly, without names | 3.5 MB, 664 kB with gzip |
| Load, prepare, and read the four USDCx programs | about 0.5 s |
| First signature | about 1.1 s; it sets up tables |
| Later signatures | 8 ms public, about 40 to 90 ms private |

## Check

```sh
cargo test --release --manifest-path crates/aleo-signer/Cargo.toml
node scripts/fetch-aleo-setup.mjs <directory>   # 91 MB
cargo run --release --manifest-path crates/aleo-signer/check/Cargo.toml -- <directory>
```

The second one proves and verifies a public and a private USDCx transfer with `aleo-prover`, on a made-up ledger. For
WebAssembly, build with `--cfg getrandom_backend="wasm_js"` and remove the name section, which more than doubles the size.

## Know before using it

- A call that the program itself refuses, such as spending more than a record holds, panics in snarkVM. Nothing is
  signed, but the WebAssembly module is finished and has to be loaded again. Run it in a worker.
- The caller has to check program sources against known hashes, as `packages/aleo` does for proving on the device.
- Keys enter and leave as strings, which JavaScript cannot erase.

## Sources

- snarkVM 5.1.0 from crates.io, Apache-2.0: `snarkvm-console`, `snarkvm-synthesizer-process` and
  `snarkvm-synthesizer-program`, and their published source.
- `crates/aleo-prover` and its fee signer in this repository, Apache-2.0.
- Provable's public API documentation, for how a signed call reaches the proving service.
- `tests/fixtures/accounts.json`: made by running `@provablehq/sdk` 0.13.2 on the public BIP-39 test phrase and three
  made-up seeds. `packages/aleo`, including the interface it
  declares for the SDK, was read to see what a wallet needs. No SDK source was used for this crate.
- `tests/fixtures/programs.json`: the programs as deployed on mainnet, from Provable's public node.
