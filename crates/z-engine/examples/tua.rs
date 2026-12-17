//! Print the transparent-only unified address of the regtest faucet account 0.
//! One-off regtest tooling: a send to this UA is an unshielding payment, which
//! creates the non-coinbase transparent outputs PQ migration spends.
fn main() {
    use zcash_keys::keys::UnifiedAddress;
    use zcash_protocol::consensus::NetworkType;
    let mnemonic = z_engine::keys::REGTEST_FAUCET_MNEMONIC;
    let acct = z_engine::keys::account_from_mnemonic(mnemonic, z_engine::Network::Regtest, 0)
        .expect("faucet account");
    let ufvk = acct.ufvk().expect("ufvk");
    let transparent = ufvk.transparent().expect("transparent receiver").clone();
    let ua =
        UnifiedAddress::from_receivers(None, None, Some(transparent)).expect("transparent-only UA");
    println!("{}", ua.encode(&NetworkType::Regtest));
}
