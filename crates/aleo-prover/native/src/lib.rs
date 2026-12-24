//! The prover as a library for Android and iOS apps.
//!
//! An app's web view asks for proofs in the messages of `packages/aleo/src/prover-protocol.ts`, and the app passes them
//! on to [`Engine::call`], as JSON. Only the setup files are left to the app, which downloads what `missing` names into
//! the directory it gave [`Engine::new`] and has each checked and loaded with `add`. Swift uses the C functions in
//! `include/aleo_prover.h`, and Kotlin those in `jni.rs`.

mod engine;
mod ffi;
// Android, and other systems for tests.
#[cfg(not(target_vendor = "apple"))]
mod jni;

pub use engine::Engine;
