//! The native methods of `org.zstack.aleo.AleoProverLibrary`. Text crosses as UTF-8 bytes, because Java's own
//! encoding for native code is another one.

use crate::Engine;
use jni::{
    JNIEnv,
    objects::{JByteArray, JClass},
    sys::{jbyteArray, jint, jlong},
};
use std::{path::PathBuf, ptr::null_mut};

/// Minimal JNI byte-array and exception-clearing bridge so allocation-failure
/// handling can be unit-tested without launching a JVM.
trait JniByteBridge {
    type ByteArray;

    fn read_byte_array(&self, array: &Self::ByteArray) -> Result<Vec<u8>, ()>;
    fn new_byte_array(&self, bytes: &[u8]) -> Result<Self::ByteArray, ()>;
    fn has_pending_exception(&self) -> bool;
    fn clear_exception(&self);
}

impl<'local> JniByteBridge for JNIEnv<'local> {
    type ByteArray = JByteArray<'local>;

    fn read_byte_array(&self, array: &Self::ByteArray) -> Result<Vec<u8>, ()> {
        self.convert_byte_array(array).map_err(|_| ())
    }

    fn new_byte_array(&self, bytes: &[u8]) -> Result<Self::ByteArray, ()> {
        self.byte_array_from_slice(bytes).map_err(|_| ())
    }

    fn has_pending_exception(&self) -> bool {
        self.exception_check().unwrap_or(true)
    }

    fn clear_exception(&self) {
        let _ = self.exception_clear();
    }
}

fn clear_pending_exception<B: JniByteBridge>(bridge: &B) {
    if bridge.has_pending_exception() {
        bridge.clear_exception();
    }
}

fn decode_bytes<B: JniByteBridge>(bridge: &B, bytes: &B::ByteArray) -> Option<Vec<u8>> {
    match bridge.read_byte_array(bytes) {
        Ok(raw) => Some(raw),
        Err(()) => {
            clear_pending_exception(bridge);
            None
        }
    }
}

fn encode_bytes<B: JniByteBridge>(bridge: &B, bytes: &[u8]) -> Option<B::ByteArray> {
    match bridge.new_byte_array(bytes) {
        Ok(array) => Some(array),
        Err(()) => {
            // Clear any pending Java OutOfMemoryError so Kotlin receives null
            // and runs its recoverable fatal-error path instead of an uncaught Error.
            clear_pending_exception(bridge);
            None
        }
    }
}

fn text(env: &JNIEnv, bytes: &JByteArray) -> Option<String> {
    String::from_utf8(decode_bytes(env, bytes)?).ok()
}

/// Returns 0 on failure. Any pending JNI exception is cleared before returning.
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

/// Returns null if Java cannot allocate the answer or read the request.
/// Any pending JNI exception (such as `OutOfMemoryError`) is cleared before returning null.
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
    let Some(raw) = decode_bytes(&env, &message) else {
        return null_mut();
    };
    let answer = engine.call(&String::from_utf8(raw).unwrap_or_default());
    encode_bytes(&env, answer.as_bytes()).map_or(null_mut(), |answer| answer.into_raw())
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    struct FakeJni {
        fail_alloc: bool,
        fail_read: bool,
        pending_exception: Cell<bool>,
        clears: Cell<usize>,
    }

    impl FakeJni {
        fn new(fail_alloc: bool, fail_read: bool) -> Self {
            Self {
                fail_alloc,
                fail_read,
                pending_exception: Cell::new(false),
                clears: Cell::new(0),
            }
        }
    }

    impl JniByteBridge for FakeJni {
        type ByteArray = Vec<u8>;

        fn read_byte_array(&self, array: &Self::ByteArray) -> Result<Vec<u8>, ()> {
            if self.fail_read {
                self.pending_exception.set(true);
                return Err(());
            }
            Ok(array.clone())
        }

        fn new_byte_array(&self, bytes: &[u8]) -> Result<Self::ByteArray, ()> {
            if self.fail_alloc {
                // Simulates JNI NewByteArray leaving java.lang.OutOfMemoryError pending.
                self.pending_exception.set(true);
                return Err(());
            }
            Ok(bytes.to_vec())
        }

        fn has_pending_exception(&self) -> bool {
            self.pending_exception.get()
        }

        fn clear_exception(&self) {
            self.pending_exception.set(false);
            self.clears.set(self.clears.get() + 1);
        }
    }

    #[test]
    fn clears_pending_oom_when_result_allocation_fails() {
        let jni = FakeJni::new(true, false);
        assert!(encode_bytes(&jni, br#"{"result":"ok"}"#).is_none());
        assert!(!jni.pending_exception.get(), "pending OutOfMemoryError must be cleared before returning null");
        assert_eq!(jni.clears.get(), 1);
    }

    #[test]
    fn returns_bytes_without_clearing_when_allocation_succeeds() {
        let jni = FakeJni::new(false, false);
        let out = encode_bytes(&jni, b"hello").expect("allocation succeeded");
        assert_eq!(out, b"hello");
        assert!(!jni.pending_exception.get());
        assert_eq!(jni.clears.get(), 0);
    }

    #[test]
    fn clears_pending_exception_when_reading_input_fails() {
        let jni = FakeJni::new(false, true);
        assert!(decode_bytes(&jni, &b"{}".to_vec()).is_none());
        assert!(!jni.pending_exception.get(), "pending JNI exception must be cleared on read failure");
        assert_eq!(jni.clears.get(), 1);
    }
}
