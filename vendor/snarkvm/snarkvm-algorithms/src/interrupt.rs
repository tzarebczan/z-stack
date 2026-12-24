//! [z-stack] Ends a proof that nobody waits for any more, where the thread that runs it cannot be ended.

use std::{
    cell::RefCell,
    panic::resume_unwind,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

thread_local! {
    static FLAG: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

/// What an interrupted proof unwinds with.
pub struct Interrupted;

/// Ends proofs on this thread soon after `flag` is set. Every thread of the pool that proves has to call this.
pub fn watch(flag: Arc<AtomicBool>) {
    FLAG.with(|slot| *slot.borrow_mut() = Some(flag));
}

/// Unwinds if this thread's flag is set. Called where a proof spends its time, ahead of each sum and transform.
#[inline]
pub(crate) fn check() {
    if FLAG.with(|slot| slot.borrow().as_ref().is_some_and(|flag| flag.load(Ordering::Relaxed))) {
        // Unlike a panic, this prints nothing.
        resume_unwind(Box::new(Interrupted));
    }
}
