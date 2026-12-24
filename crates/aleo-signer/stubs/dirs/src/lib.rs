//! What snarkVM 5.1.0 calls of the `dirs` crate. A signer keeps no files, so there is no home directory.

use std::path::PathBuf;

pub fn home_dir() -> Option<PathBuf> {
    None
}
