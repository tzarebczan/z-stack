//! Proves Aleo transactions in the browser.
//!
//! The wallet signs with the Provable SDK, which yields an `Authorization`: the signed requests, without the private
//! key. This crate turns authorizations into a transaction. It never sees a key.
//!
//! Stock proving keys for a private transfer add up to half a gigabyte. Here a key is rebuilt from the circuit and the
//! powers of beta (the universal setup), a fifth of that size, which every circuit shares.

mod prover;
pub use prover::*;

#[cfg(all(target_arch = "wasm32", feature = "trace"))]
mod trace;
#[cfg(target_arch = "wasm32")]
mod wasm;
