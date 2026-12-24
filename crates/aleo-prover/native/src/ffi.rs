//! The C functions of `include/aleo_prover.h`, which says how to use them.

use crate::Engine;
use std::{
    ffi::{CStr, CString, OsStr, c_char},
    path::PathBuf,
    ptr::null_mut,
};

/// # Safety
/// `setup` is a C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aleo_prover_open(setup: *const c_char, threads: u32) -> *mut Engine {
    // SAFETY: the caller's promise.
    let setup = unsafe { CStr::from_ptr(setup) };
    // SAFETY: these bytes came from the system's own idea of a path.
    let setup = PathBuf::from(unsafe { OsStr::from_encoded_bytes_unchecked(setup.to_bytes()) });
    Engine::new(setup, threads as usize).map_or(null_mut(), |engine| Box::into_raw(Box::new(engine)))
}

/// # Safety
/// `engine` is open, and `message` is a C string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aleo_prover_call(engine: *const Engine, message: *const c_char) -> *mut c_char {
    // SAFETY: the caller's promise.
    let (engine, message) = unsafe { (&*engine, CStr::from_ptr(message)) };
    let answer = engine.call(&message.to_string_lossy());
    CString::new(answer).expect("JSON has no zero bytes").into_raw()
}

/// # Safety
/// `text` came from [`aleo_prover_call`], and is not used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aleo_prover_free_text(text: *mut c_char) {
    // SAFETY: the caller's promise.
    drop(unsafe { CString::from_raw(text) });
}

/// # Safety
/// `engine` is open.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aleo_prover_interrupt(engine: *const Engine) {
    // SAFETY: the caller's promise.
    unsafe { &*engine }.interrupt();
}

/// # Safety
/// `engine` is open, no call is running, and it is not used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn aleo_prover_close(engine: *mut Engine) {
    // SAFETY: the caller's promise.
    drop(unsafe { Box::from_raw(engine) });
}
