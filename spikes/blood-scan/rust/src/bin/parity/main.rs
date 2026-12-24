//! Runs the Blood port and the shipping Rust on the same bytes.
//!
//!   parity check LIB FROM TO     compare every result for a range of seeds, stop at the first difference
//!   parity bench LIB             time both, one after the other, on one thread
//!   parity dump DIR              write the fixtures that wasm.mjs reads
//!   parity blocks LIB FILE PACK  compare both on the real blocks that blocks.mjs fetched, time them, and
//!                                write what it scanned for the WebAssembly modules

#[cfg(not(target_arch = "wasm32"))]
mod native;

fn main() {
    #[cfg(not(target_arch = "wasm32"))]
    native::main();
}
