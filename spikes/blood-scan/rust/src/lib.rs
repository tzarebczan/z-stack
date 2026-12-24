//! Trial decryption of compact outputs with the crates that z-engine ships.
//!
//! `scan` is the call that `zcash_client_backend` makes for the actions of one
//! transaction in one pool, or, in `scan_cached_blocks`, for at least 100
//! actions of several. Its byte layout is shared with the Blood port, so that
//! either side can be fed the same input and compared byte for byte.

#[cfg(not(target_arch = "wasm32"))]
pub mod fixture;

use orchard::{
    keys::{IncomingViewingKey, PreparedIncomingViewingKey},
    note::{ExtractedNoteCommitment, Nullifier},
    note_encryption::{
        CompactAction, DomainVersion, IronwoodVersion, NoteEncryptionDomain, OrchardVersion,
    },
};
use zcash_note_encryption::{EphemeralKeyBytes, batch};

/// nullifier (32), cmx (32), ephemeral key (32), ciphertext (52).
pub const OUTPUT_LEN: usize = 148;
/// Raw incoming viewing key: dk (32), ivk (32).
pub const KEY_LEN: usize = 64;
/// key number + 1 or 0 (1), raw address (43), value (8), rseed (32).
pub const RESULT_LEN: usize = 84;

/// As many as the first byte of a result can tell apart.
pub const MAX_KEYS: usize = 255;
/// Returned when an argument is malformed, where block parsing would have refused it.
pub const MALFORMED: u32 = u32::MAX;

/// Decrypts `outputs` with `keys` and writes one result for each. Returns the number found.
/// `pool` is the note plaintext version: 2 for Orchard, 3 for Ironwood.
pub fn scan(pool: u32, keys: &[u8], outputs: &[u8], results: &mut [u8]) -> u32 {
    match pool {
        2 => scan_pool::<OrchardVersion>(keys, outputs, results),
        3 => scan_pool::<IronwoodVersion>(keys, outputs, results),
        _ => None,
    }
    .unwrap_or(MALFORMED)
}

fn scan_pool<V: DomainVersion>(keys: &[u8], outputs: &[u8], results: &mut [u8]) -> Option<u32> {
    let (keys, []) = keys.as_chunks::<KEY_LEN>() else {
        return None;
    };
    if keys.len() > MAX_KEYS {
        return None;
    }
    let (outputs, []) = outputs.as_chunks::<OUTPUT_LEN>() else {
        return None;
    };
    let (results, []) = results.as_chunks_mut::<RESULT_LEN>() else {
        return None;
    };
    if results.len() != outputs.len() {
        return None;
    }
    let keys = keys
        .iter()
        .map(|key| {
            let key: Option<IncomingViewingKey> = IncomingViewingKey::from_bytes(key).into();
            key.map(|key| PreparedIncomingViewingKey::new(&key))
        })
        .collect::<Option<Vec<_>>>()?;
    let outputs = outputs
        .iter()
        .map(|output| {
            let action = CompactAction::from_parts(
                Nullifier::from_bytes(output[..32].try_into().unwrap()).into_option()?,
                ExtractedNoteCommitment::from_bytes(output[32..64].try_into().unwrap())
                    .into_option()?,
                EphemeralKeyBytes(output[64..96].try_into().unwrap()),
                output[96..].try_into().unwrap(),
            );
            Some((
                NoteEncryptionDomain::<V>::for_compact_action(&action),
                action,
            ))
        })
        .collect::<Option<Vec<_>>>()?;

    let mut found = 0;
    for (note, result) in batch::try_compact_note_decryption(&keys, &outputs)
        .into_iter()
        .zip(results)
    {
        result.fill(0);
        if let Some(((note, recipient), key)) = note {
            found += 1;
            result[0] = key as u8 + 1;
            result[1..44].copy_from_slice(&recipient.to_raw_address_bytes());
            result[44..52].copy_from_slice(&note.value().inner().to_le_bytes());
            result[52..].copy_from_slice(note.rseed().as_bytes());
        }
    }
    Some(found)
}

/// # Safety
/// Each pointer must be valid for its length, and `results` must not overlap the others. A pointer
/// may be null if its length is zero.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn rust_scan(
    pool: u32,
    keys: *const u8,
    keys_len: usize,
    outputs: *const u8,
    outputs_len: usize,
    results: *mut u8,
    results_len: usize,
) -> u32 {
    let slice = |data, len| match len {
        0 => &[],
        _ => unsafe { std::slice::from_raw_parts(data, len) },
    };
    let results = match results_len {
        0 => &mut [],
        _ => unsafe { std::slice::from_raw_parts_mut(results, results_len) },
    };
    scan(
        pool,
        slice(keys, keys_len),
        slice(outputs, outputs_len),
        results,
    )
}

#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn rust_alloc(len: usize) -> *mut u8 {
    Box::leak(vec![0u8; len].into_boxed_slice()).as_mut_ptr()
}
