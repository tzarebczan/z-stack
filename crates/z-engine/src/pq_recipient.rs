//! Recipient resolution shared by the PQ transparent payment flows (web wasm
//! snapshot wallet and native sqlite wallet).
//!
//! `Destination::from_payment_address` returns `None` for every unified
//! address with a payable shielded receiver; that `None` is the library's
//! parsing split, not a spending restriction: `propose` constructs and prices
//! Ironwood outputs for transparent-coin inputs, and the PCZT flow proves
//! them at signing time. Sapling recipients stay out of scope — this engine
//! never proves Sapling — as do Orchard-encoded recipients and any address
//! with expiry metadata. PQ transparent payments carry no memos: Ironwood
//! outputs are constructed with empty memos by the payment API itself.

use zcash_client_backend::pq_transparent::payment::Destination;
use zcash_protocol::consensus::{BlockHeight, Parameters};

use crate::error::EngineError;
use crate::Network;

fn failed(message: impl Into<String>) -> EngineError {
    EngineError::Message(message.into())
}

/// Resolve a payment address into the proposal's recipient: transparent, PQ
/// transparent, or a unified address whose Orchard receiver is paid into the
/// Ironwood pool (every post-NU6.3 payment to an Orchard receiver lands there,
/// so the recipient's wallet sees it in its shielded balance).
pub(crate) fn resolve_pq_recipient(
    network: &Network,
    target: BlockHeight,
    to: &str,
) -> Result<Destination, EngineError> {
    match Destination::from_payment_address(network, target, to)
        .map_err(|e| failed(format!("pq_recipient: {e:?}")))?
    {
        Some(recipient) => Ok(recipient),
        None => {
            use zcash_keys::address::Address;
            match Address::decode(network, to).ok_or_else(|| failed("pq_recipient_invalid"))? {
                Address::Unified(ua) => {
                    if ua.expiry_height().is_some() || ua.expiry_time().is_some() {
                        return Err(failed(
                            "pq_recipient_expiry: unified addresses with expiry are not payable from PQ transparent funds",
                        ));
                    }
                    let orchard = ua.orchard().copied().ok_or_else(|| {
                        failed(
                            "pq_recipient_sapling: PQ transparent payments pay Orchard receivers only",
                        )
                    })?;
                    let user_address = zcash_address::ZcashAddress::try_from_encoded(to)
                        .map_err(|_| failed("pq_recipient_invalid"))?;
                    Ok(Destination::Ironwood {
                        network: network.network_type(),
                        address: orchard,
                        ovk: None,
                        user_address: Some(user_address),
                    })
                }
                _ => Err(failed("pq_recipient_invalid")),
            }
        }
    }
}
