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
    /// In the order asked. A block that this wallet read, and that is still in its chain,
    /// spends it; none up to `height` does; or `None`: this wallet cannot tell. What a
    /// server claims without such a block gives `None`. A payment that only waits to be
    /// mined spends nothing yet on web. Native wallets never say `true`, never fill
    /// `spent_by`, return `None` for every transparent coin, and return `None` whenever any
    /// stored spender of a note exists (mined or unmined).
    pub spent: Vec<Option<bool>>,
    /// In the order asked: what spends it in that block, where `spent` is true.
    pub spent_by: Vec<Option<Spender>>,
}

/// A mined transaction. Its id identifies the payment on the chain, like the inputs.
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spender {
    /// Display order.
    pub txid: String,
    pub height: u32,
}

impl InputsSpent {
    pub(crate) fn new(height: u32, inputs: Vec<(Option<bool>, Option<Spender>)>) -> Self {
        let (spent, spent_by) = inputs.into_iter().unzip();
        Self {
            height,
            spent,
            spent_by,
        }
    }
}

// No derived Debug: it would print the inputs into a log.
impl std::fmt::Debug for PaymentInputs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "PaymentInputs({} inputs)", self.inputs.len())
    }
}
impl std::fmt::Debug for Spender {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Spender(at {})", self.height)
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

/// Whether the library refused a shorter expiry because all wallets share this payment's.
pub(crate) fn is_expiry_conflict<DE, TE, SE, FE, CE, N>(
    error: &zcash_client_backend::data_api::error::Error<DE, TE, SE, FE, CE, N>,
) -> bool {
    matches!(
        error,
        zcash_client_backend::data_api::error::Error::ExpiryHeightConflictsWithCanonicalCrossing { .. }
    )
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
    fn the_shared_expiry_refusal_has_its_own_code() {
        use zcash_client_backend::data_api::error::Error;
        type Refusal = Error<(), (), (), (), (), ()>;
        let requested = 472.into();
        assert!(is_expiry_conflict(
            &Refusal::ExpiryHeightConflictsWithCanonicalCrossing { requested }
        ));
        assert!(!is_expiry_conflict(&Refusal::ScanRequired));
        let error = EngineError::ExpiryConflict;
        assert_eq!(error.code(), "expiry_conflict");
        // Also after it crossed a string boundary, as from a worker or the native signer.
        let text = format!("create send tx: {error}");
        assert_eq!(
            crate::error::classify_wallet_error_code(&text),
            "expiry_conflict"
        );
        assert_eq!(
            EngineError::from(anyhow::Error::from(error)).code(),
            "expiry_conflict"
        );
    }

    #[test]
    fn a_life_can_only_be_shorter_than_the_default() {
        assert_eq!(expiry_height(1_000, 40).unwrap(), 1_040);
        for blocks in [0, 19, 121, u32::MAX] {
            assert!(expiry_height(1_000, blocks).is_err());
        }
    }
}
