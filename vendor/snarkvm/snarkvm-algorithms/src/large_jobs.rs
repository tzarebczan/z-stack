//! [z-stack] Jobs that each hold much memory and are parallel within.

#[cfg(not(any(target_arch = "wasm32", feature = "low-memory")))]
pub(crate) use snarkvm_utilities::ExecutionPool as LargeJobs;

/// Runs its jobs one after the other. In a browser or on a phone, where memory is short, that is worth more than the little time it
/// takes, and all threads work on each job anyway.
#[cfg(any(target_arch = "wasm32", feature = "low-memory"))]
pub(crate) struct LargeJobs<'a, T>(Vec<Box<dyn FnOnce() -> T + Send + 'a>>);

#[cfg(any(target_arch = "wasm32", feature = "low-memory"))]
impl<'a, T> LargeJobs<'a, T> {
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
        self.0.into_iter().map(|job| job()).collect()
    }
}
