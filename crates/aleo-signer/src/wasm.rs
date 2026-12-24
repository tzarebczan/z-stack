use wasm_bindgen::prelude::*;

fn js(error: anyhow::Error) -> JsError {
    JsError::new(&format!("{error:#}"))
}

/// Keeps a panic's text out of the console: snarkVM's name the values it failed on, such as private amounts. The caller
/// still sees a `WebAssembly.RuntimeError`.
#[wasm_bindgen(start)]
pub fn start() {
    std::panic::set_hook(Box::new(|_| {}));
}

/// `{ privateKey, viewKey, address }` as JSON, from a 32-byte seed.
#[wasm_bindgen]
pub fn account(seed: &[u8]) -> Result<String, JsError> {
    Ok(serde_json::to_string(&crate::account(seed).map_err(js)?)?)
}

/// The record's plaintext, or `undefined` if it belongs to someone else.
#[wasm_bindgen(js_name = decryptRecord)]
pub fn decrypt_record(record: &str, view_key: &str) -> Result<Option<String>, JsError> {
    crate::decrypt_record(record, view_key).map_err(js)
}

/// The proof that an address is not on USDCx's freeze list, or `undefined` if it is.
#[wasm_bindgen(js_name = freezeListProof)]
pub fn freeze_list_proof(address: &str, tree: Vec<String>, root: &str) -> Result<Option<String>, JsError> {
    crate::freeze_list_proof(address, &tree, root).map_err(js)
}

/// A libsodium sealed box, which only the holder of the X25519 key opens.
#[wasm_bindgen]
pub fn seal(public_key: &[u8], message: &[u8]) -> Result<Vec<u8>, JsError> {
    crate::seal(public_key, message, &mut rand::rng()).map_err(js)
}

/// The sealed registration that lets Provable's scanner read an account's records from a block on.
#[wasm_bindgen(js_name = sealViewKey)]
pub fn seal_view_key(public_key: &[u8], view_key: &str, start: u32) -> Result<Vec<u8>, JsError> {
    crate::seal_view_key(public_key, view_key, start, &mut rand::rng()).map_err(js)
}

#[wasm_bindgen]
pub struct AleoSigner(crate::Signer);

#[wasm_bindgen]
impl AleoSigner {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Result<Self, JsError> {
        crate::Signer::new().map(Self).map_err(js)
    }

    #[wasm_bindgen(js_name = addProgram)]
    pub fn add_program(&self, source: &str, edition: u16) -> Result<(), JsError> {
        self.0.add_program(source, edition).map_err(js)
    }

    /// The signed call as JSON: `{ requests, transitions }`.
    pub fn authorize(
        &self,
        private_key: &str,
        program: &str,
        function: &str,
        inputs: Vec<String>,
    ) -> Result<String, JsError> {
        Ok(self.0.authorize(private_key, program, function, &inputs, &mut rand::rng()).map_err(js)?.to_string())
    }
}
