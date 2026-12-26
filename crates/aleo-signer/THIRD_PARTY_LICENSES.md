# Third-party crates

Made by `node scripts/build-aleo-signer.mjs` from `Cargo.lock`; continuous integration fails if it is out of date, or if a
crate has a licence that the script does not accept. The build puts the full licence texts of what is in the module next
to it, as `THIRD_PARTY_LICENSES.txt`. The TypeScript client has no dependencies.

## Left out: MPL-2.0

snarkVM 5.1.0 depends on these two. `stubs/` stands in for `colored` and `dirs` with a few lines of our own, so neither
MPL-2.0 crate is compiled or shipped here. `crates/aleo-prover` and its fee signer still use the originals.

| Crate | Version | Licence | Why snarkVM has it |
| --- | --- | --- | --- |
| colored | 3.1.1 | MPL-2.0 | colours in messages |
| option-ext | 0.2.0 | MPL-2.0 | through `dirs`, to find a home directory for files |

## In the module

| Crate | Version | Licence |
| --- | --- | --- |
| aead | 0.5.2 | MIT OR Apache-2.0 |
| ahash | 0.8.17 | MIT OR Apache-2.0 |
| allocator-api2 | 0.2.22 | MIT OR Apache-2.0 |
| anyhow | 1.0.105 | MIT OR Apache-2.0 |
| arrayvec | 0.7.9 | MIT OR Apache-2.0 |
| base16ct | 1.0.0 | Apache-2.0 OR MIT |
| bech32 | 0.11.1 | MIT |
| bincode | 1.3.3 | MIT |
| blake2 | 0.10.6 | MIT OR Apache-2.0 |
| blake2s_simd | 1.0.5 | MIT |
| block-buffer | 0.10.4 | MIT OR Apache-2.0 |
| block-buffer | 0.12.3 | MIT OR Apache-2.0 |
| bs58 | 0.5.1 | MIT/Apache-2.0 |
| bytes | 1.12.2 | MIT |
| cfg-if | 1.0.5 | MIT OR Apache-2.0 |
| chacha20 | 0.10.2 | MIT OR Apache-2.0 |
| cipher | 0.4.4 | MIT OR Apache-2.0 |
| cmov | 0.5.4 | Apache-2.0 OR MIT |
| const-oid | 0.10.3 | Apache-2.0 OR MIT |
| constant_time_eq | 0.4.2 | CC0-1.0 OR MIT-0 OR Apache-2.0 |
| cpubits | 0.1.1 | MIT OR Apache-2.0 |
| crossbeam-deque | 0.8.8 | MIT OR Apache-2.0 |
| crossbeam-epoch | 0.9.21 | MIT OR Apache-2.0 |
| crossbeam-utils | 0.8.23 | MIT OR Apache-2.0 |
| crunchy | 0.2.4 | MIT |
| crypto-bigint | 0.7.12 | Apache-2.0 OR MIT |
| crypto-common | 0.1.7 | MIT OR Apache-2.0 |
| crypto-common | 0.2.2 | MIT OR Apache-2.0 |
| crypto_box | 0.9.1 | Apache-2.0 OR MIT |
| crypto_secretbox | 0.1.1 | Apache-2.0 OR MIT |
| ctutils | 0.4.9 | Apache-2.0 OR MIT |
| curve25519-dalek | 4.1.3 | BSD-3-Clause |
| der | 0.8.3 | Apache-2.0 OR MIT |
| digest | 0.10.7 | MIT OR Apache-2.0 |
| digest | 0.11.3 | MIT OR Apache-2.0 |
| ecdsa | 0.17.1 | Apache-2.0 OR MIT |
| either | 1.19.0 | MIT OR Apache-2.0 |
| elliptic-curve | 0.14.3 | Apache-2.0 OR MIT |
| encoding | 0.2.33 | MIT |
| encoding-index-japanese | 1.20141219.5 | CC0-1.0 |
| encoding-index-korean | 1.20141219.5 | CC0-1.0 |
| encoding-index-simpchinese | 1.20141219.5 | CC0-1.0 |
| encoding-index-singlebyte | 1.20141219.5 | CC0-1.0 |
| encoding-index-tradchinese | 1.20141219.5 | CC0-1.0 |
| encoding_index_tests | 0.1.4 | CC0-1.0 |
| enum-iterator | 2.3.0 | 0BSD |
| equivalent | 1.0.3 | Apache-2.0 OR MIT |
| fastrand | 2.5.0 | Apache-2.0 OR MIT |
| ff | 0.14.0 | MIT/Apache-2.0 |
| foldhash | 0.2.0 | Zlib |
| futures-core | 0.3.34 | MIT OR Apache-2.0 |
| futures-task | 0.3.34 | MIT OR Apache-2.0 |
| futures-util | 0.3.34 | MIT OR Apache-2.0 |
| generic-array | 0.14.7 | MIT |
| getrandom | 0.4.4 | MIT OR Apache-2.0 |
| group | 0.14.0 | MIT/Apache-2.0 |
| hashbrown | 0.17.2 | MIT OR Apache-2.0 |
| hex | 0.4.3 | MIT OR Apache-2.0 |
| hmac | 0.13.0 | MIT OR Apache-2.0 |
| hybrid-array | 0.4.16 | MIT OR Apache-2.0 |
| indexmap | 2.15.0 | Apache-2.0 OR MIT |
| inout | 0.1.4 | MIT OR Apache-2.0 |
| itertools | 0.15.0 | MIT OR Apache-2.0 |
| itoa | 1.0.19 | MIT OR Apache-2.0 |
| js-sys | 0.3.104 | MIT OR Apache-2.0 |
| k256 | 0.14.0 | Apache-2.0 OR MIT |
| lazy_static | 1.5.1 | MIT OR Apache-2.0 |
| lock_api | 0.4.14 | MIT OR Apache-2.0 |
| lru | 0.19.2 | MIT |
| memchr | 2.8.4 | Unlicense OR MIT |
| minimal-lexical | 0.2.1 | MIT/Apache-2.0 |
| nom | 7.1.3 | MIT |
| num-bigint | 0.5.1 | MIT OR Apache-2.0 |
| num-integer | 0.1.47 | MIT OR Apache-2.0 |
| num-traits | 0.2.19 | MIT OR Apache-2.0 |
| once_cell | 1.21.4 | MIT OR Apache-2.0 |
| opaque-debug | 0.3.1 | MIT OR Apache-2.0 |
| parking_lot | 0.12.5 | MIT OR Apache-2.0 |
| parking_lot_core | 0.9.12 | MIT OR Apache-2.0 |
| pin-project-lite | 0.2.19 | Apache-2.0 OR MIT |
| poly1305 | 0.8.0 | Apache-2.0 OR MIT |
| ppv-lite86 | 0.2.21 | MIT OR Apache-2.0 |
| primefield | 0.14.0 | Apache-2.0 OR MIT |
| primeorder | 0.14.0 | Apache-2.0 OR MIT |
| rand | 0.10.5 | MIT OR Apache-2.0 |
| rand_chacha | 0.10.1 | MIT OR Apache-2.0 |
| rand_core | 0.10.1 | MIT OR Apache-2.0 |
| rand_core | 0.6.4 | MIT OR Apache-2.0 |
| rayon | 1.12.0 | MIT OR Apache-2.0 |
| rayon-core | 1.13.0 | MIT OR Apache-2.0 |
| rfc6979 | 0.6.0 | Apache-2.0 OR MIT |
| salsa20 | 0.10.2 | MIT OR Apache-2.0 |
| scopeguard | 1.2.0 | MIT OR Apache-2.0 |
| sec1 | 0.8.1 | Apache-2.0 OR MIT |
| serde | 1.0.230 | MIT OR Apache-2.0 |
| serde_core | 1.0.230 | MIT OR Apache-2.0 |
| serde_json | 1.0.157 | MIT OR Apache-2.0 |
| sha2 | 0.11.3 | MIT OR Apache-2.0 |
| signature | 3.0.0 | Apache-2.0 OR MIT |
| slab | 0.4.12 | MIT |
| smallvec | 1.16.7 | MIT OR Apache-2.0 |
| smol_str | 0.3.7 | MIT OR Apache-2.0 |
| snarkvm-algorithms | 5.1.0 | Apache-2.0 |
| snarkvm-circuit | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-account | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-algorithms | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-collections | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-environment | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-network | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-program | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types-address | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types-boolean | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types-field | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types-group | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types-integers | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types-scalar | 5.1.0 | Apache-2.0 |
| snarkvm-circuit-types-string | 5.1.0 | Apache-2.0 |
| snarkvm-console | 5.1.0 | Apache-2.0 |
| snarkvm-console-account | 5.1.0 | Apache-2.0 |
| snarkvm-console-algorithms | 5.1.0 | Apache-2.0 |
| snarkvm-console-collections | 5.1.0 | Apache-2.0 |
| snarkvm-console-network | 5.1.0 | Apache-2.0 |
| snarkvm-console-network-environment | 5.1.0 | Apache-2.0 |
| snarkvm-console-program | 5.1.0 | Apache-2.0 |
| snarkvm-console-types | 5.1.0 | Apache-2.0 |
| snarkvm-console-types-address | 5.1.0 | Apache-2.0 |
| snarkvm-console-types-boolean | 5.1.0 | Apache-2.0 |
| snarkvm-console-types-field | 5.1.0 | Apache-2.0 |
| snarkvm-console-types-group | 5.1.0 | Apache-2.0 |
| snarkvm-console-types-integers | 5.1.0 | Apache-2.0 |
| snarkvm-console-types-scalar | 5.1.0 | Apache-2.0 |
| snarkvm-console-types-string | 5.1.0 | Apache-2.0 |
| snarkvm-curves | 5.1.0 | Apache-2.0 |
| snarkvm-fields | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-authority | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-block | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-committee | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-narwhal-batch-certificate | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-narwhal-batch-header | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-narwhal-data | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-narwhal-subdag | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-narwhal-transmission-id | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-puzzle | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-query | 5.1.0 | Apache-2.0 |
| snarkvm-ledger-store | 5.1.0 | Apache-2.0 |
| snarkvm-parameters | 5.1.0 | Apache-2.0 |
| snarkvm-synthesizer-error | 5.1.0 | Apache-2.0 |
| snarkvm-synthesizer-process | 5.1.0 | Apache-2.0 |
| snarkvm-synthesizer-program | 5.1.0 | Apache-2.0 |
| snarkvm-synthesizer-snark | 5.1.0 | Apache-2.0 |
| snarkvm-utilities | 5.1.0 | Apache-2.0 |
| subtle | 2.6.1 | BSD-3-Clause |
| tempfile | 3.27.0 | MIT OR Apache-2.0 |
| thiserror | 2.0.24 | MIT OR Apache-2.0 |
| tiny-keccak | 2.0.2 | CC0-1.0 |
| tracing | 0.1.45 | MIT |
| tracing-core | 0.1.37 | MIT |
| typenum | 1.20.1 | MIT OR Apache-2.0 |
| unicode-ident | 1.0.27 | (MIT OR Apache-2.0) AND Unicode-3.0 |
| universal-hash | 0.5.1 | MIT OR Apache-2.0 |
| wasm-bindgen | 0.2.127 | MIT OR Apache-2.0 |
| wasm-bindgen-shared | 0.2.127 | MIT OR Apache-2.0 |
| web-sys | 0.3.104 | MIT OR Apache-2.0 |
| wnaf | 0.14.1 | Apache-2.0 OR MIT |
| zerocopy | 0.8.66 | BSD-2-Clause OR Apache-2.0 OR MIT |
| zeroize | 1.9.2 | Apache-2.0 OR MIT |
| zmij | 1.0.23 | MIT |

## Used only while compiling

| Crate | Version | Licence |
| --- | --- | --- |
| async-trait | 0.1.92 | MIT OR Apache-2.0 |
| autocfg | 1.5.2 | Apache-2.0 OR MIT |
| bumpalo | 3.20.4 | MIT OR Apache-2.0 |
| enum-iterator-derive | 1.5.0 | 0BSD |
| num-derive | 0.5.1 | MIT OR Apache-2.0 |
| paste | 1.0.15 | MIT OR Apache-2.0 |
| proc-macro2 | 1.0.107 | MIT OR Apache-2.0 |
| quote | 1.0.47 | MIT OR Apache-2.0 |
| rustc_version | 0.4.1 | MIT OR Apache-2.0 |
| rustversion | 1.0.23 | MIT OR Apache-2.0 |
| semver | 1.0.28 | MIT OR Apache-2.0 |
| seq-macro | 0.3.6 | MIT OR Apache-2.0 |
| serde_derive | 1.0.230 | MIT OR Apache-2.0 |
| snarkvm-circuit-environment-witness | 5.1.0 | Apache-2.0 |
| snarkvm-utilities-derives | 5.1.0 | Apache-2.0 |
| syn | 2.0.119 | MIT OR Apache-2.0 |
| syn | 3.0.10 | MIT OR Apache-2.0 |
| thiserror-impl | 2.0.24 | MIT OR Apache-2.0 |
| version_check | 0.9.5 | MIT/Apache-2.0 |
| wasm-bindgen-macro | 0.2.127 | MIT OR Apache-2.0 |
| wasm-bindgen-macro-support | 0.2.127 | MIT OR Apache-2.0 |
| zeroize_derive | 1.5.0 | Apache-2.0 OR MIT |
