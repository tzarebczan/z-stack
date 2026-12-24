use anyhow::{Context, Result, ensure};
use rand::CryptoRng;
use serde::Serialize;
use snarkvm_algorithms::snark::varuna::{CircuitVerifyingKey, VarunaHidingMode, known_keys};
use snarkvm_circuit::{AleoV0, Assignment};
use snarkvm_console::{
    account::PrivateKey,
    network::{ConsensusVersion, MainnetV0, Network, prelude::*, varuna_version_from_consensus},
    program::{
        Identifier, InputID, Locator, Plaintext, ProgramID, Record, StatePath, TRANSACTION_DEPTH, TRANSITION_DEPTH,
        TransactionLeaf, TransitionLeaf,
    },
    types::{Field, Group},
};
use snarkvm_curves::bls12_377::G1Affine;
use snarkvm_ledger_block::{Execution, Fee, Transaction, Transition};
use snarkvm_parameters::mainnet::PowersFile;
use snarkvm_synthesizer_process::{
    Authorization, InclusionAssignment, InclusionVersion, Process, Trace, execution_cost_for_authorization,
};
use snarkvm_synthesizer_program::{Program, StackTrait as _};
use snarkvm_synthesizer_snark::{Proof, ProvingKey, UniversalSRS, VerifyingKey};
use std::{collections::HashMap, str::FromStr};

/// The network this build proves for.
pub type N = MainnetV0;
type A = AleoV0;
type StateRoot = <N as Network>::StateRoot;

/// The largest circuit that this proves, by [`Prover::setup_exponent`].
pub const MAX_EXPONENT: u32 = 19;

/// A part of the universal setup, as published by Provable.
#[derive(Clone, Debug, Serialize)]
pub struct SetupFile {
    pub name: String,
    pub size: usize,
    /// SHA-256, in hex.
    pub checksum: String,
}

/// See [`Prover::quote`].
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    /// The execution a fee has to name.
    pub execution_id: String,
    /// The least the network accepts as a fee.
    pub microcredits: u64,
    /// The commitments of the spent records, which need state paths.
    pub commitments: Vec<String>,
}

/// What a proof needs from the ledger.
pub struct Ledger {
    pub height: u32,
    /// Used when no input is a record; otherwise the paths name the root.
    pub state_root: Option<StateRoot>,
    /// Paths for the commitments of the spent records.
    pub paths: Vec<StatePath<N>>,
}

pub struct Prover {
    process: Process<N>,
    srs: UniversalSRS<N>,
    inclusion: Option<ProvingKey<N>>,
}

fn exponent(key: &CircuitVerifyingKey<<N as Environment>::PairingCurve>) -> Result<u32> {
    let degree = key.circuit_info.max_committed_degree::<<N as Environment>::Field, VarunaHidingMode>()?;
    Ok((degree + 1).next_power_of_two().ilog2())
}

impl Prover {
    pub fn new() -> Result<Self> {
        let process = Process::<N>::load()?;
        let inclusion = N::inclusion_verifying_key();
        known_keys::insert(inclusion)?;
        for name in ["fee_public", "fee_private", "transfer_public"] {
            known_keys::insert(N::get_credits_verifying_key(name.into())?)?;
        }
        let srs = process.universal_srs().clone();
        Ok(Self { process, srs, inclusion: None })
    }

    /// The setup files still to be added for circuits up to a size, in the order [`Self::add_setup_file`] takes them.
    ///
    /// A circuit's size is the exponent that [`Self::setup_exponent`] gives for its verifying key.
    pub fn missing_setup_files(&self, exponent: u32) -> Result<Vec<SetupFile>> {
        let files = self.missing(exponent)?;
        Ok(files
            .iter()
            .map(|f| SetupFile { name: f.name().into(), size: f.size(), checksum: f.checksum().into() })
            .collect())
    }

    /// How much of the setup proving a circuit takes: the first and the last 2^exponent points.
    pub fn setup_exponent(verifying_key: &str) -> Result<u32> {
        exponent(&*VerifyingKey::<N>::from_str(verifying_key)?)
    }

    /// The same for the circuits built into the network: that of a public fee, and that of spent records' existence.
    pub fn builtin_setup_exponents() -> Result<[u32; 2]> {
        Ok([exponent(N::get_credits_verifying_key("fee_public".into())?)?, exponent(N::inclusion_verifying_key())?])
    }

    fn missing(&self, exponent: u32) -> Result<Vec<PowersFile>> {
        ensure!(exponent <= MAX_EXPONENT, "No circuit may be that large");
        let (count, end) = (1 << exponent, self.srs.max_degree() + 1);
        let mut files = self.srs.missing_files_for(0..count)?;
        files.extend(self.srs.missing_files_for(end - count..end)?);
        Ok(files)
    }

    /// Adds a setup file, after checking its size and SHA-256 against the ones built into snarkVM.
    pub fn add_setup_file(&self, name: &str, bytes: &[u8]) -> Result<()> {
        let files = self.missing(MAX_EXPONENT)?;
        let file =
            files.iter().find(|f| f.name() == name).with_context(|| format!("The setup needs no file {name}"))?;
        self.srs.add_powers_file(file, bytes)
    }

    /// The first points of the setup, for measurements.
    pub fn setup_points(&self, count: usize) -> Result<Vec<G1Affine>> {
        self.srs.powers_of_beta_g(0, count)
    }

    /// Remembers a verifying key, which makes the first proof with its circuit much faster to prepare.
    ///
    /// A key that belongs to no circuit here is never used, and with a wrong one a proof fails its verification.
    pub fn add_verifying_key(&self, key: &str) -> Result<()> {
        let key = VerifyingKey::<N>::from_str(key)?;
        known_keys::insert(&*key)
    }

    /// The verifying key of a function whose proving key is ready.
    pub fn verifying_key(&self, program: &str, function: &str) -> Result<String> {
        let key = self.process.get_verifying_key(ProgramID::from_str(program)?, Identifier::from_str(function)?)?;
        Ok(key.to_string())
    }

    /// Adds a deployed program. Its imports come first.
    pub fn add_program(&self, source: &str, edition: u16) -> Result<()> {
        let program = Program::<N>::from_str(source)?;
        if self.process.contains_program(program.id()) {
            let known = self.process.get_stack(program.id())?;
            let is_same = known.program() == &program && *known.program_edition() == edition;
            ensure!(is_same, "Another version of {} is loaded", program.id());
            return Ok(());
        }
        self.process.lock().add_program_with_edition(&program, edition)?;
        Ok(())
    }

    /// Builds the proving keys of a function, and of those it calls, ahead of its first proof.
    pub fn prepare(&self, program: &str, function: &str, rng: &mut impl CryptoRng) -> Result<()> {
        self.process.synthesize_key::<A, _>(&ProgramID::from_str(program)?, &Identifier::from_str(function)?, rng)?;
        Ok(())
    }

    /// Builds the proving key that shows spent records exist, ahead of the first proof that spends one.
    pub fn prepare_inclusion(&mut self) -> Result<()> {
        if self.inclusion.is_none() {
            self.inclusion_key(&sample_inclusion()?.to_circuit_assignment::<A>()?)?;
        }
        Ok(())
    }

    /// Signs a call, without proving it.
    pub fn authorize(
        &self,
        private_key: &str,
        program: &str,
        function: &str,
        inputs: &[String],
        rng: &mut impl CryptoRng,
    ) -> Result<Authorization<N>> {
        // Its own error could quote the key.
        let private_key = PrivateKey::<N>::from_str(private_key).ok().context("The private key is malformed")?;
        let (program, function) = (ProgramID::<N>::from_str(program)?, Identifier::<N>::from_str(function)?);
        Ok(self.process.authorize::<A, _>(&private_key, program, function, inputs.iter(), rng)?)
    }

    /// What it takes to prove `authorization` and pay for it at `height`.
    pub fn quote(&self, authorization: &Authorization<N>, height: u32) -> Result<Quote> {
        let consensus = N::CONSENSUS_VERSION(height)?;
        let (microcredits, _) = execution_cost_for_authorization(&self.process, authorization, consensus)?;
        let commitments = spends(authorization).into_values().map(|(commitment, _)| commitment.to_string()).collect();
        Ok(Quote { execution_id: authorization.to_execution_id()?.to_string(), microcredits, commitments })
    }

    /// Proves `authorization` and, if given, the fee that pays for it.
    pub fn prove(
        &mut self,
        authorization: Authorization<N>,
        fee: Option<Authorization<N>>,
        ledger: &Ledger,
        rng: &mut impl CryptoRng,
    ) -> Result<Transaction<N>> {
        ensure!(!authorization.is_fee_public() && !authorization.is_fee_private(), "The transaction is itself a fee");
        let id = authorization.to_execution_id()?;
        if let Some(fee) = &fee {
            ensure!(fee.is_fee_public(), "The fee is not a public fee");
            let transitions = fee.transitions();
            let transition = transitions.values().next().context("The fee has no transition")?;
            let target =
                Fee::from_unchecked(transition.clone(), Default::default(), None).deployment_or_execution_id()?;
            ensure!(target == id, "The fee pays for another transaction");
        }
        let (execution, root) = {
            let (transitions, proof, root) = self.prove_one(authorization, ledger, rng)?;
            (Execution::from(transitions.into_iter(), root, Some(proof))?, root)
        };
        self.verify_execution(&execution, ledger.height)?;
        let fee = match fee {
            Some(fee) => {
                let ledger = Ledger { height: ledger.height, state_root: Some(root), paths: vec![] };
                let (transitions, proof, root) = self.prove_one(fee, &ledger, rng)?;
                let transition = transitions.into_iter().next().context("The fee has no transition")?;
                let fee = Fee::from_unchecked(transition, root, Some(proof));
                let consensus = N::CONSENSUS_VERSION(ledger.height)?;
                self.process.verify_fee(
                    consensus,
                    varuna_version_from_consensus(consensus),
                    InclusionVersion::V1,
                    &fee,
                    id,
                )?;
                Some(fee)
            }
            None => None,
        };
        Transaction::from_execution(execution, fee)
    }

    fn verify_execution(&self, execution: &Execution<N>, height: u32) -> Result<()> {
        let consensus = N::CONSENSUS_VERSION(height)?;
        let stacks = self.process.get_stacks(execution.transitions(), consensus >= ConsensusVersion::V18)?;
        Process::verify_execution(
            consensus,
            varuna_version_from_consensus(consensus),
            InclusionVersion::V1,
            execution,
            &stacks,
        )
    }

    /// Proves the transitions of one authorization, and that the records they spend exist.
    fn prove_one(
        &mut self,
        authorization: Authorization<N>,
        ledger: &Ledger,
        rng: &mut impl CryptoRng,
    ) -> Result<(Vec<Transition<N>>, Proof<N>, StateRoot)> {
        let consensus = N::CONSENSUS_VERSION(ledger.height)?;
        ensure!(consensus >= ConsensusVersion::V8, "Records spent before the inclusion upgrade are not supported");
        authorization.check_valid_edition(&self.process, consensus)?;
        authorization.check_valid_records(consensus)?;

        let request = authorization.peek_next()?;
        let locator = Locator::new(*request.program_id(), *request.function_name()).to_string();
        let spends = spends(&authorization);

        let (_, trace) = self.process.execute::<A, _>(authorization, rng)?;
        let transitions = trace.transitions().to_vec();
        let (inclusions, root) = inclusions(&transitions, &spends, ledger)?;

        let mut tasks: Vec<_> = trace.transition_tasks().values().cloned().collect();
        drop(trace);
        if !inclusions.is_empty() {
            let assignments = inclusions.iter().map(|i| i.to_circuit_assignment::<A>()).collect::<Result<Vec<_>>>()?;
            tasks.push((self.inclusion_key(&assignments[0])?, assignments));
        }
        let version = varuna_version_from_consensus(consensus);
        let (root, proof) = Trace::prove_batch::<A, _>(&locator, version, tasks, &[], &[], root, rng)?;
        Ok((transitions, proof, root))
    }

    fn inclusion_key(&mut self, assignment: &Assignment<<N as Environment>::Field>) -> Result<ProvingKey<N>> {
        if let Some(key) = &self.inclusion {
            return Ok(key.clone());
        }
        let (key, verifying_key) = self.srs.to_circuit_key("inclusion", assignment)?;
        ensure!(**N::inclusion_verifying_key() == *verifying_key, "The inclusion circuit is not the network's");
        self.inclusion = Some(key.clone());
        Ok(key)
    }
}

/// The records an authorization spends: the commitment and gamma behind each serial number, which a trace keeps to itself.
fn spends(authorization: &Authorization<N>) -> HashMap<Field<N>, (Field<N>, Group<N>)> {
    let ids = authorization.to_vec_deque().into_iter().flat_map(|request| request.input_ids().to_vec());
    ids.filter_map(|id| match id {
        InputID::Record(commitment, gamma, _, serial_number, _) => Some((serial_number, (commitment, gamma))),
        _ => None,
    })
    .collect()
}

/// The inclusion of a made-up record in a made-up transaction. All inclusions have the same circuit.
fn sample_inclusion() -> Result<InclusionAssignment<N>> {
    let (commitment, gamma, tcm) = (Field::one(), Group::generator(), Field::zero());
    let transition_leaf = TransitionLeaf::new(0, 3, commitment);
    let transition_tree = N::merkle_tree_bhp::<TRANSITION_DEPTH>(&[transition_leaf.to_bits_le()])?;
    let transition_root = *transition_tree.root();
    let transition_path = transition_tree.prove(0, &transition_leaf.to_bits_le())?;

    let transaction_leaf = TransactionLeaf::new_execution(0, N::hash_bhp512(&(transition_root, tcm).to_bits_le())?);
    let transaction_tree = N::merkle_tree_bhp::<TRANSACTION_DEPTH>(&[transaction_leaf.to_bits_le()])?;
    let transaction_path = transaction_tree.prove(0, &transaction_leaf.to_bits_le())?;
    let local_root: <N as Network>::TransactionID = (*transaction_tree.root()).into();

    let path = StatePath::new_local(
        Field::<N>::zero().into(),
        local_root,
        transaction_path,
        transaction_leaf,
        transition_root,
        tcm,
        transition_path,
        transition_leaf,
    )?;
    let serial_number = Record::<N, Plaintext<N>>::serial_number_from_gamma(&gamma, commitment)?;
    Ok(InclusionAssignment::new(path, commitment, gamma, serial_number, false, 0, local_root, false))
}

/// The inclusion circuits of a transaction, as `Trace::prepare` makes them, and the state root they share.
fn inclusions(
    transitions: &[Transition<N>],
    spends: &HashMap<Field<N>, (Field<N>, Group<N>)>,
    ledger: &Ledger,
) -> Result<(Vec<InclusionAssignment<N>>, StateRoot)> {
    let root = match ledger.paths.first() {
        Some(path) => path.global_state_root(),
        None => ledger.state_root.context("The transaction needs a state root")?,
    };
    ensure!(ledger.paths.iter().all(|path| path.global_state_root() == root), "The state paths have different roots");
    let mut paths: HashMap<_, _> = ledger.paths.iter().map(|path| (path.transition_leaf().id(), path)).collect();

    let mut assignments = vec![];
    let mut tree = N::merkle_tree_bhp::<TRANSACTION_DEPTH>(&[])?;
    for (index, transition) in transitions.iter().enumerate() {
        for serial_number in transition.serial_numbers() {
            let &(commitment, gamma) = spends.get(serial_number).context("A spent record was not requested")?;
            let path = paths.remove(&commitment).with_context(|| format!("Missing the state path of {commitment}"))?;
            // Null for programs other than `credits.aleo`, whose records had to be upgraded.
            let (reached, height) = match transition.is_credits() {
                true => (!transition.is_upgrade(), N::INCLUSION_UPGRADE_HEIGHT()?.saturating_add(1)),
                false => (true, 0),
            };
            let local_root = (*tree.root()).into();
            assignments.push(InclusionAssignment::new(
                path.clone(),
                commitment,
                gamma,
                *serial_number,
                reached,
                height,
                local_root,
                true,
            ));
        }
        let leaf = TransactionLeaf::<N>::new_execution(u16::try_from(index)?, **transition.id());
        tree.append(&[leaf.to_bits_le()])?;
    }
    Ok((assignments, root))
}
