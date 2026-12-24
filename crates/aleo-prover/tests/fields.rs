//! Runs the tests of the vendored WebAssembly field multiplication, which the vendored crate cannot run by itself:
//! its published sources lack a development dependency.

#[allow(clippy::needless_range_loop)]
#[path = "../../../vendor/snarkvm/snarkvm-fields/src/wasm32.rs"]
mod wasm32;
