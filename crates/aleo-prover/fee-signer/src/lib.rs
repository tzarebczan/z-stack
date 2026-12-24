//! Pays the Aleo network fee of a transaction that a user proves.
//!
//! A fee names the execution it pays for by its ID, so whoever signs one has to know what they are paying for. The user
//! sends the execution's transitions, which are public once the transaction is, and [`inspect`] derives the ID from
//! them after checking every input and output against the program and function the transition claims, as far as they
//! commit to those (see [`Call`]). [`authorize`] then signs the fee. The user proves it together with the execution, so
//! signing needs neither proving nor its keys.

use anyhow::{Context, Result, ensure};
use rand::CryptoRng;
use serde::Serialize;
use snarkvm_console::{
    account::{Address, PrivateKey},
    network::{MainnetV0, prelude::*},
    program::{
        Argument, Future, Identifier, Literal, Locator, Plaintext, ProgramID, Register, Request, Response, Value,
        ValueType, compute_function_id,
    },
    types::{Field, U16, U64},
};
use snarkvm_ledger_block::{Input, Output, Transaction, Transition};

type N = MainnetV0;

/// What a list of transitions does.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    /// The ID of an execution with exactly these transitions, which is what a fee pays for.
    pub execution_id: String,
    /// The program and function of each transition, in order.
    pub calls: Vec<Call>,
}

/// The program and function a transition claims to call.
///
/// The transition's ID does not commit to them. Constant and public values and futures do, so a call that has one of
/// those is what it claims to be. One with only records and private values could be a call of something else.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Call {
    pub program: String,
    pub function: String,
    /// `constant`, `public`, `private` or `record` for each input.
    pub inputs: Vec<&'static str>,
    /// As for inputs, or `future`.
    pub outputs: Vec<&'static str>,
}

impl From<&Transition<N>> for Call {
    fn from(transition: &Transition<N>) -> Self {
        let inputs = transition.inputs().iter().map(|input| match input {
            Input::Constant(..) => "constant",
            Input::Public(..) => "public",
            Input::Private(..) => "private",
            _ => "record",
        });
        let outputs = transition.outputs().iter().map(|output| match output {
            Output::Constant(..) => "constant",
            Output::Public(..) => "public",
            Output::Private(..) => "private",
            Output::Future(..) => "future",
            _ => "record",
        });
        Self {
            program: transition.program_id().to_string(),
            function: transition.function_name().to_string(),
            inputs: inputs.collect(),
            outputs: outputs.collect(),
        }
    }
}

/// Reads a JSON list of transitions.
pub fn inspect(transitions: &str) -> Result<Inspection> {
    // Parsing compares every transition with its ID.
    let transitions: Vec<Transition<N>> = serde_json::from_str(transitions).context("The transitions are malformed")?;
    for transition in &transitions {
        // The ID commits to the inputs and outputs, and those to the function.
        let function = compute_function_id(&U16::new(N::ID), transition.program_id(), transition.function_name())?;
        let inputs = transition.inputs().iter().enumerate().all(|(i, x)| x.verify(function, transition.tcm(), i));
        let first = transition.inputs().len();
        let outputs =
            transition.outputs().iter().enumerate().all(|(i, x)| x.verify(function, transition.tcm(), first + i));
        ensure!(inputs && outputs, "A transition is not a call of {}", transition.program_id());
    }
    let tree = Transaction::<N>::transitions_tree(transitions.iter())?;
    Ok(Inspection { execution_id: tree.root().to_string(), calls: transitions.iter().map(Call::from).collect() })
}

/// Signs a call of `credits.aleo/fee_public` that pays `microcredits` for an execution. Returns an authorization.
pub fn authorize(
    private_key: &str,
    execution_id: &str,
    microcredits: u64,
    rng: &mut impl CryptoRng,
) -> Result<String> {
    let private_key = private_key_from(private_key)?;
    let id = Field::<N>::from_str(execution_id).ok().context("The execution ID is malformed")?;
    ensure!(!id.is_zero() && microcredits > 0, "The fee pays for nothing");

    let program = ProgramID::<N>::from_str("credits.aleo")?;
    let function = Identifier::<N>::from_str("fee_public")?;
    let amount = Literal::U64(U64::new(microcredits));
    let inputs = [amount.clone(), Literal::U64(U64::new(0)), Literal::Field(id)].map(Value::from);
    let input_types = ["u64.public", "u64.public", "field.public"].map(ValueType::<N>::from_str);
    let input_types = input_types.into_iter().collect::<Result<Vec<_>>>()?;
    let request =
        Request::sign(&private_key, program, function, inputs.into_iter(), &input_types, None, true, None, false, rng)?;

    // `async fee_public self.signer r3 into r4; output r4`, where `r3` is the whole fee.
    let arguments = [Literal::Address(*request.signer()), amount].map(|x| Argument::Plaintext(Plaintext::from(x)));
    let outputs = vec![Value::Future(Future::new(program, function, arguments.to_vec()))];
    let output_types = [ValueType::Future(Locator::new(program, function))];
    let output_registers = [Some(Register::Locator(4))];
    let response = Response::new(
        request.signer(),
        request.network_id(),
        &program,
        &function,
        request.inputs().len(),
        request.tvk(),
        request.tcm(),
        outputs,
        &output_types,
        &output_registers,
    )?;
    let transition = Transition::from(&request, &response, &output_types, &output_registers)?;
    Ok(serde_json::json!({ "requests": [request], "transitions": [transition] }).to_string())
}

/// The address that pays the fees `private_key` signs.
pub fn address(private_key: &str) -> Result<String> {
    Ok(Address::try_from(private_key_from(private_key)?)?.to_string())
}

/// Parses a private key without letting it into an error message.
fn private_key_from(private_key: &str) -> Result<PrivateKey<N>> {
    PrivateKey::from_str(private_key).ok().context("The private key is malformed")
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use wasm_bindgen::prelude::*;

    fn js(error: anyhow::Error) -> JsError {
        JsError::new(&format!("{error:#}"))
    }

    #[wasm_bindgen(start)]
    pub fn start() {
        console_error_panic_hook::set_once();
    }

    #[wasm_bindgen]
    pub fn inspect(transitions: &str) -> Result<String, JsError> {
        Ok(serde_json::to_string(&crate::inspect(transitions).map_err(js)?)?)
    }

    #[wasm_bindgen]
    pub fn authorize(private_key: &str, execution_id: &str, microcredits: u64) -> Result<String, JsError> {
        crate::authorize(private_key, execution_id, microcredits, &mut rand::rng()).map_err(js)
    }

    #[wasm_bindgen]
    pub fn address(private_key: &str) -> Result<String, JsError> {
        crate::address(private_key).map_err(js)
    }
}
