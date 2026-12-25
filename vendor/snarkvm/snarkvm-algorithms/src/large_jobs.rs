//! [z-stack] Runtime memory-mode switch and bounded-RAM job runner.
//!
//! Devices with plenty of RAM (`low_memory() == false`) keep intermediate polynomials and run large jobs
//! concurrently for maximum speed. Constrained devices (iOS Safari, <= 4 GB phones, small `WebAssembly.Memory`
//! reservations, or native devices with low available RAM) flip `set_low_memory(true)` to drop `a_poly`/`b_poly`
//! early, run large jobs sequentially, and stay well under 1 GiB.

use core::sync::atomic::{AtomicBool, Ordering};

static LOW_MEMORY: AtomicBool = AtomicBool::new(cfg!(any(target_arch = "wasm32", feature = "low-memory")));

/// Whether the prover should minimize peak RAM at a slight CPU cost.
#[inline]
pub fn is_low_memory() -> bool {
    LOW_MEMORY.load(Ordering::Relaxed)
}

/// Switches low-memory mode at runtime based on detected device / WebAssembly memory headroom.
pub fn set_low_memory(enabled: bool) {
    LOW_MEMORY.store(enabled, Ordering::Relaxed);
}

/// Runs large parallel jobs concurrently when RAM allows, or one at a time in low-memory mode.
pub(crate) struct LargeJobs<'a, T>(Vec<Box<dyn FnOnce() -> T + Send + 'a>>);

impl<'a, T: Send + Sync> LargeJobs<'a, T> {
    pub(crate) fn new() -> Self {
        Self(Vec::new())
    }

    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self(Vec::with_capacity(capacity))
    }

    pub(crate) fn add_job(&mut self, job: impl FnOnce() -> T + Send + 'a) {
        self.0.push(Box::new(job));
    }

    pub(crate) fn execute_all(self) -> Vec<T> {
        if is_low_memory() {
            self.0.into_iter().map(|job| job()).collect()
        } else {
            let mut pool = snarkvm_utilities::ExecutionPool::with_capacity(self.0.len());
            for job in self.0 {
                pool.add_job(job);
            }
            pool.execute_all()
        }
    }
}
