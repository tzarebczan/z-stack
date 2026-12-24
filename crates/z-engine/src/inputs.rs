//! What a payment of this wallet spends, and whether the scanned chain spent it.
//!
//! An input is named `pool:nullifier` (`sapling`, `orchard` or `ironwood`, 32 bytes as
//! hex) or `transparent:txid:index` (txid in display order). Whoever sees these names can
//! recognize the payment on the chain: never log them or put them into an error or a URL.

use crate::error::{EngineError, Result};
use serde::Serialize;
use zcash_protocol::TxId;

/// Shortest and longest life that a caller may ask for. A wallet may be 10 blocks behind
/// when it signs, and nodes refuse what expires within 3. The longest is the default.
pub const MIN_EXPIRY_BLOCKS: u32 = 20;
pub const MAX_EXPIRY_BLOCKS: u32 = 120;
/// More than any payment spends.
const MAX_INPUTS: usize = 5_000;

/// Of a signed payment, for the application's receipt before it is sent.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaymentInputs {
    pub fee_zat: u64,
    /// The last block that may contain it.
    pub expiry_height: u32,
    pub inputs: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputsSpent {
    /// Every block up to here was read.
    pub height: u32,
    /// In the order asked. A block up to `height` spends it, none does, or `None`: this
    /// wallet cannot tell, for example because it does not hold the input. A payment that
    /// only waits to be mined spends nothing yet.
    pub spent: Vec<Option<bool>>,
}

// No derived Debug: it would print the inputs into a log.
impl std::fmt::Debug for PaymentInputs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PaymentInputs({} inputs)", self.inputs.len())
    }
}
impl std::fmt::Debug for InputsSpent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "InputsSpent({} inputs)", self.spent.len())
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum InputPool {
    Sapling,
    Orchard,
    Ironwood,
}

impl InputPool {
    pub(crate) const ALL: [Self; 3] = [Self::Sapling, Self::Orchard, Self::Ironwood];

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Sapling => "sapling",
            Self::Orchard => "orchard",
            Self::Ironwood => "ironwood",
        }
    }
}

pub(crate) enum Input {
    Note { pool: InputPool, nf: [u8; 32] },
    Outpoint { txid: TxId, index: u32 },
}

impl Input {
    pub(crate) fn parse(name: &str) -> Result<Self> {
        let invalid = || EngineError::Message("invalid payment input".into());
        let mut parts = name.split(':');
        let (Some(kind), Some(id), index, None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err(invalid());
        };
        if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        if kind == "transparent" {
            return Ok(Self::Outpoint {
                txid: TxId::from_hex(id).ok_or_else(invalid)?,
                index: index.and_then(|i| i.parse().ok()).ok_or_else(invalid)?,
            });
        }
        let pool = InputPool::ALL.into_iter().find(|pool| pool.name() == kind);
        let (Some(pool), None) = (pool, index) else {
            return Err(invalid());
        };
        let mut nf = [0; 32];
        for (byte, pair) in nf.iter_mut().zip(id.as_bytes().as_chunks::<2>().0) {
            let pair = std::str::from_utf8(pair).map_err(|_| invalid())?;
            *byte = u8::from_str_radix(pair, 16).map_err(|_| invalid())?;
        }
        Ok(Self::Note { pool, nf })
    }

    pub(crate) fn parse_all(names: &[String]) -> Result<Vec<Self>> {
        if names.is_empty() || names.len() > MAX_INPUTS {
            return Err(EngineError::Message("invalid payment input".into()));
        }
        names.iter().map(|name| Self::parse(name)).collect()
    }

    pub(crate) fn note(pool: &str, nf_hex: &str) -> String {
        format!("{pool}:{nf_hex}")
    }

    pub(crate) fn outpoint(txid: &TxId, index: u32) -> String {
        format!("transparent:{txid}:{index}")
    }
}

/// The payment may be mined in the next `blocks` blocks after `scanned`.
pub(crate) fn expiry_height(scanned: u32, blocks: u32) -> Result<u32> {
    if !(MIN_EXPIRY_BLOCKS..=MAX_EXPIRY_BLOCKS).contains(&blocks) {
        return Err(EngineError::Message(format!(
            "a payment can expire after {MIN_EXPIRY_BLOCKS} to {MAX_EXPIRY_BLOCKS} blocks"
        )));
    }
    Ok(scanned.saturating_add(blocks))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_exact_names_and_quotes_none_in_an_error() {
        let id = "ab".repeat(32);
        for good in [
            format!("sapling:{id}"),
            format!("orchard:{id}"),
            format!("ironwood:{id}"),
            format!("transparent:{id}:7"),
        ] {
            assert!(Input::parse(&good).is_ok());
        }
        for bad in [
            String::new(),
            id.clone(),
            format!("other:{id}"),
            format!("orchard:{id}:1"),
            format!("transparent:{id}"),
            format!("transparent:{id}:-1"),
            format!("transparent:{id}:1:2"),
            format!("orchard:{id}00"),
            format!("orchard:{}", "é".repeat(32)),
        ] {
            let error = Input::parse(&bad).err().expect("refused").to_string();
            assert!(!error.contains("abab"), "an error must not name the input");
        }
        assert!(Input::parse_all(&[]).is_err());
        let shown = PaymentInputs {
            fee_zat: 1,
            expiry_height: 2,
            inputs: vec![format!("orchard:{id}")],
        };
        assert!(!format!("{shown:?}").contains("abab"));
    }

    #[test]
    fn a_life_can_only_be_shorter_than_the_default() {
        assert_eq!(expiry_height(1_000, 40).unwrap(), 1_040);
        for blocks in [0, 19, 121, u32::MAX] {
            assert!(expiry_height(1_000, blocks).is_err());
        }
    }
}
