use crate::N;
use anyhow::{Context, Result};
use crypto_box::{
    PublicKey,
    aead::rand_core::{CryptoRng as OldCryptoRng, Error, RngCore},
};
use rand::CryptoRng;
use snarkvm_console::{account::ViewKey, network::prelude::*};

/// `crypto_box` asks for the randomness traits of an older `rand_core`.
struct Bridge<'a, R>(&'a mut R);

impl<R: CryptoRng> OldCryptoRng for Bridge<'_, R> {}

impl<R: CryptoRng> RngCore for Bridge<'_, R> {
    fn next_u32(&mut self) -> u32 {
        self.0.next_u32()
    }

    fn next_u64(&mut self) -> u64 {
        self.0.next_u64()
    }

    fn fill_bytes(&mut self, bytes: &mut [u8]) {
        self.0.fill_bytes(bytes);
    }

    fn try_fill_bytes(&mut self, bytes: &mut [u8]) -> Result<(), Error> {
        self.0.fill_bytes(bytes);
        Ok(())
    }
}

/// Seals a message as libsodium's `crypto_box_seal` does. Only the holder of the X25519 key opens it.
///
/// This is how a signed call reaches Provable's proving service.
pub fn seal(public_key: &[u8], message: &[u8], rng: &mut impl CryptoRng) -> Result<Vec<u8>> {
    let public_key: [u8; 32] = public_key.try_into().ok().context("The service's key has the wrong length")?;
    PublicKey::from(public_key).seal(&mut Bridge(rng), message).ok().context("The message could not be sealed")
}

/// Seals a view key for Provable's record scanner, which from then on can read the account's records from block `start`.
///
/// The documentation leaves the layout open. The scanner took the key's 32 bytes and the height, both little-endian.
pub fn seal_view_key(public_key: &[u8], view_key: &str, start: u32, rng: &mut impl CryptoRng) -> Result<Vec<u8>> {
    let view_key = ViewKey::<N>::from_str(view_key).ok().context("The view key is malformed")?;
    let mut message = view_key.to_bytes_le()?;
    message.extend(start.to_le_bytes());
    seal(public_key, &message, rng)
}
