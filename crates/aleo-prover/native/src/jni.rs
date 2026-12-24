//! The native methods of `org.zstack.aleo.AleoProverLibrary`. Text crosses as UTF-8 bytes, because Java's own
//! encoding for native code is another one.

use crate::Engine;
use jni::{
    JNIEnv,
    objects::{JByteArray, JClass},
    sys::{jbyteArray, jint, jlong},
};
use std::{path::PathBuf, ptr::null_mut};

fn text(env: &JNIEnv, bytes: &JByteArray) -> Option<String> {
    String::from_utf8(env.convert_byte_array(bytes).ok()?).ok()
}

/// Returns 0 on failure.
#[unsafe(no_mangle)]
pub extern "system" fn Java_org_zstack_aleo_AleoProverLibrary_open(
    env: JNIEnv,
    _: JClass,
    setup: JByteArray,
    threads: jint,
) -> jlong {
    let engine = text(&env, &setup).and_then(|setup| Engine::new(PathBuf::from(setup), threads.max(1) as usize).ok());
    engine.map_or(0, |engine| Box::into_raw(Box::new(engine)) as jlong)
}

/// Returns null if there is no memory for the answer.
///
/// # Safety
/// `engine` is open.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_org_zstack_aleo_AleoProverLibrary_call(
    env: JNIEnv,
    _: JClass,
    engine: jlong,
    message: JByteArray,
) -> jbyteArray {
    // SAFETY: the caller's promise.
    let engine = unsafe { &*(engine as *const Engine) };
    let answer = engine.call(&text(&env, &message).unwrap_or_default());
    env.byte_array_from_slice(answer.as_bytes()).map_or(null_mut(), |answer| answer.into_raw())
}

/// # Safety
/// `engine` is open.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_org_zstack_aleo_AleoProverLibrary_interrupt(_: JNIEnv, _: JClass, engine: jlong) {
    // SAFETY: the caller's promise.
    unsafe { &*(engine as *const Engine) }.interrupt();
}

/// # Safety
/// `engine` is open, no call is running, and it is not used again.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_org_zstack_aleo_AleoProverLibrary_close(_: JNIEnv, _: JClass, engine: jlong) {
    // SAFETY: the caller's promise.
    drop(unsafe { Box::from_raw(engine as *mut Engine) });
}
