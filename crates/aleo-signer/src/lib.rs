//! What an Aleo wallet does with its keys: derives them, reads its records and signs calls.
//!
//! It proves nothing. A signed call is an `Authorization`, which `aleo-prover` or a proving service turns into a
//! transaction. Written against snarkVM only; see the README for the sources.

use anyhow::{Context, Result, ensure};
use rand::CryptoRng;
use serde::Serialize;
use snarkvm_circuit::AleoV0;
use snarkvm_console::{
    account::{Address, PrivateKey, ViewKey},
    network::{MainnetV0, prelude::*},
    program::{Ciphertext, Entry, Identifier, Literal, Plaintext, ProgramID, Record},
    types::Field,
};
use snarkvm_synthesizer_process::{Authorization, Process};
use snarkvm_synthesizer_program::{Program, StackTrait as _};
use std::str::FromStr;

mod freeze_list;
mod seal;
#[cfg(target_arch = "wasm32")]
mod wasm;
pub use freeze_list::freeze_list_proof;
pub use seal::{seal, seal_view_key};

/// The network this build signs for.
pub type N = MainnetV0;

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub private_key: String,
    pub view_key: String,
    pub address: String,
}

/// The account of a 32-byte seed, which is read as a little-endian number and reduced to a field element.
pub fn account(seed: &[u8]) -> Result<Account> {
    ensure!(seed.len() == 32, "An account seed has 32 bytes");
    let seed = Field::<N>::new(<N as Environment>::Field::from_bytes_le_mod_order(seed));
    let private_key = PrivateKey::try_from(seed)?;
    Ok(Account {
        private_key: private_key.to_string(),
        view_key: ViewKey::try_from(&private_key)?.to_string(),
        address: Address::try_from(&private_key)?.to_string(),
    })
}

/// The plaintext of an encrypted record, or nothing if it belongs to someone else.
pub fn decrypt_record(record: &str, view_key: &str) -> Result<Option<String>> {
    let view_key = ViewKey::<N>::from_str(view_key).ok().context("The view key is malformed")?;
    let record = Record::<N, Ciphertext<N>>::from_str(record).context("The record is malformed")?;
    if !record.is_owner(&view_key) {
        return Ok(None);
    }
    Ok(Some(record.decrypt(&view_key)?.to_string()))
}

pub struct Signer(Process<N>);

impl Signer {
    /// Knows `credits.aleo` only.
    pub fn new() -> Result<Self> {
        Ok(Self(Process::load_web()?))
    }

    /// Adds a deployed program. Its imports come first.
    ///
    /// The caller has to know that the source is right: a changed one could make a call reveal its private inputs.
    pub fn add_program(&self, source: &str, edition: u16) -> Result<()> {
        let program = Program::<N>::from_str(source)?;
        if self.0.contains_program(program.id()) {
            let known = self.0.get_stack(program.id())?;
            let is_same = known.program() == &program && *known.program_edition() == edition;
            ensure!(is_same, "Another version of {} is loaded", program.id());
            return Ok(());
        }
        self.0.lock().add_program_with_edition(&program, edition)?;
        Ok(())
    }

    /// Signs a call. The result holds the call's inputs, but not the private key.
    ///
    /// This evaluates the program without building its circuits, which whoever proves the call does anyway.
    ///
    /// snarkVM panics when a program's arithmetic overflows, which in WebAssembly ends the module. [`check_amounts`]
    /// refuses the USDCx calls that would do that. For other programs, that is up to the caller.
    pub fn authorize(
        &self,
        private_key: &str,
        program: &str,
        function: &str,
        inputs: &[String],
        rng: &mut impl CryptoRng,
    ) -> Result<Authorization<N>> {
        // The original error could quote the key.
        let private_key = PrivateKey::<N>::from_str(private_key).ok().context("The private key is malformed")?;
        let (program, function) = (ProgramID::<N>::from_str(program)?, Identifier::<N>::from_str(function)?);
        check_amounts(&program.to_string(), &function.to_string(), inputs)?;
        Ok(self.0.authorize_unchecked::<AleoV0, _>(&private_key, program, function, inputs.iter(), rng)?)
    }
}

/// Refuses a USDCx call whose amounts do not work out, before snarkVM panics over it.
fn check_amounts(program: &str, function: &str, inputs: &[String]) -> Result<()> {
    if program != "usdcx_stablecoin.aleo" {
        return Ok(());
    }
    let input = |index: usize| inputs.get(index).context("The call has too few inputs");
    // The record a call takes from, and the amount.
    let (record, amount) = match function {
        "transfer_private" | "transfer_private_to_public" | "transfer_private_with_creds" => (input(2)?, input(1)?),
        "split" => (input(0)?, input(1)?),
        "join" => {
            let sum = record_amount(input(0)?)?.checked_add(record_amount(input(1)?)?);
            sum.context("The records hold too much to join")?;
            return Ok(());
        }
        _ => return Ok(()),
    };
    let Ok(Literal::U128(amount)) = Literal::<N>::from_str(amount) else { bail!("The amount is malformed") };
    ensure!(record_amount(record)? >= *amount, "The record holds less than the amount");
    Ok(())
}

fn record_amount(record: &str) -> Result<u128> {
    // The original error could quote the record.
    let record = Record::<N, Plaintext<N>>::from_str(record).ok().context("The record is malformed")?;
    match record.data().get(&Identifier::from_str("amount")?) {
        Some(Entry::Private(Plaintext::Literal(Literal::U128(amount), _))) => Ok(**amount),
        _ => bail!("The record has no private amount"),
    }
}
