//! Print the transparent-only unified address of the regtest faucet account 0.
//! One-off regtest tooling: a send to this UA is an unshielding payment, which
//! creates the non-coinbase transparent outputs PQ migration spends.
fn main() {
    use zcash_keys::address::UnifiedAddress;
    use zcash_keys::keys::{UnifiedAddressRequest, UnifiedFullViewingKey};
    let network = z_engine::Network::Regtest;
    let mnemonic = z_engine::keys::REGTEST_FAUCET_MNEMONIC;
    let acct = z_engine::keys::account_from_mnemonic(mnemonic, network, 0).expect("faucet account");
    let ufvk = UnifiedFullViewingKey::decode(&network, &acct.ufvk).expect("ufvk");
    let (full, _) = ufvk
        .default_address(UnifiedAddressRequest::AllAvailableKeys)
        .expect("full address");
    let transparent = *full.transparent().expect("transparent receiver");
    let ua = UnifiedAddress::from_receivers(None, None, Some(transparent), None, None)
        .expect("transparent-only UA");
    println!("{}", ua.encode(&network));
}
