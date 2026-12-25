use aleo_prover::{Ledger, N, Prover};
use anyhow::{Context, Result, bail, ensure};
use rayon::{ThreadPool, ThreadPoolBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use snarkvm_algorithms::interrupt::{self, Interrupted};
use snarkvm_console::{network::prelude::*, program::StatePath};
use snarkvm_synthesizer_process::Authorization;
use std::{
    fs,
    panic::{AssertUnwindSafe, catch_unwind},
    path::PathBuf,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};

/// Circuits are deep, and the main thread's stack is all that snarkVM is tested with.
const STACK_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(tag = "call", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Call {
    /// Creates the prover, which takes a moment and little memory.
    Start,
    /// The setup files still to add for circuits up to a size, in order: `[{ name, size, checksum }]`.
    Missing { setup_exponent: u32 },
    /// Checks and loads a file from the setup directory. One that is wrong is deleted.
    Add { name: String },
    /// Adds programs, imports first, and verifying keys.
    Load { programs: Vec<Source>, verifying_keys: Vec<String> },
    /// What an authorization needs: `{ executionId, microcredits, commitments }`.
    Quote { authorization: String, height: u32 },
    /// Returns the transaction, as JSON in a string.
    Prove { request: Request },
    /// Builds a function's keys, or those for spending records, ahead of the first proof.
    Prepare { circuit: Circuit },
}

#[derive(Deserialize)]
struct Source {
    source: String,
    edition: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    authorization: String,
    fee: String,
    height: u32,
    /// Used only when no record is spent.
    state_root: Option<String>,
    state_paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Circuit {
    Function {
        program: String,
        function: String,
    },
    /// `"inclusion"`
    Named(String),
}

#[derive(Serialize)]
#[serde(untagged)]
enum Answer {
    Done {
        result: Value,
    },
    /// After a fatal error, the engine answers nothing but errors.
    Failed {
        error: String,
        fatal: bool,
    },
}

/// A prover with threads of its own. Dropping it frees all of its memory.
pub struct Engine {
    setup: PathBuf,
    pool: ThreadPool,
    prover: Mutex<Option<Prover>>,
    interrupted: Arc<AtomicBool>,
}

impl Engine {
    /// `setup` is the directory that setup files are read from.
    pub fn new(setup: PathBuf, threads: usize) -> Result<Self> {
        snarkvm_algorithms::set_low_memory(should_use_low_memory());
        let interrupted = Arc::new(AtomicBool::new(false));
        let flag = interrupted.clone();
        let pool = ThreadPoolBuilder::new()
            .num_threads(threads.max(1))
            .stack_size(STACK_BYTES)
            .thread_name(|index| format!("aleo-prover-{index}"))
            .start_handler(move |_| {
                interrupt::watch(flag.clone());
                prioritize();
            })
            .build()?;
        Ok(Self { setup, pool, prover: Mutex::new(None), interrupted })
    }

    pub fn threads(&self) -> usize {
        self.pool.current_num_threads()
    }

    /// Ends the running call soon, and fails all later ones. Any thread may do so.
    pub fn interrupt(&self) {
        self.interrupted.store(true, Ordering::Relaxed);
    }

    /// Answers one call, given as JSON, with `{ "result": … }` or `{ "error": …, "fatal": … }`. Blocks until it is done,
    /// and until the calls before it are.
    pub fn call(&self, message: &str) -> String {
        let answer = match self.answer(message) {
            Ok(result) => Answer::Done { result },
            Err((error, fatal)) => Answer::Failed { error, fatal },
        };
        serde_json::to_string(&answer).expect("answers are plain JSON")
    }

    fn answer(&self, message: &str) -> Result<Value, (String, bool)> {
        let mut prover = self.prover.lock().unwrap_or_else(PoisonError::into_inner);
        let cancelled = || ("The proof was cancelled".to_string(), true);
        if self.interrupted.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let call = serde_json::from_str(message).map_err(|error| (format!("Malformed call: {error}"), false))?;
        let slot = &mut *prover;
        let outcome = catch_unwind(AssertUnwindSafe(|| self.pool.install(|| self.run(call, slot))));
        if self.interrupted.load(Ordering::Relaxed) {
            *prover = None;
            return Err(cancelled());
        }
        match outcome {
            Ok(result) => result.map_err(|error| (format!("{error:#}"), false)),
            Err(panic) => {
                // It may have left anything half done, so that no later call may use it.
                *prover = None;
                self.interrupt();
                let text = panic.downcast_ref::<String>().map(String::as_str);
                let text = text.or_else(|| panic.downcast_ref::<&str>().copied());
                debug_assert!(!panic.is::<Interrupted>());
                Err((format!("The prover failed: {}", text.unwrap_or("unknown")), true))
            }
        }
    }

    fn run(&self, call: Call, slot: &mut Option<Prover>) -> Result<Value> {
        if let Call::Start = call {
            if slot.is_none() {
                *slot = Some(Prover::new()?);
            }
            return Ok(json!({ "threads": self.threads(), "gpu": false }));
        }
        let prover = slot.as_mut().context("The prover has not started")?;
        let rng = &mut rand::rng();
        match call {
            Call::Start => unreachable!("handled above"),
            Call::Missing { setup_exponent } => Ok(serde_json::to_value(prover.missing_setup_files(setup_exponent)?)?),
            Call::Add { name } => {
                let is_name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_');
                ensure!(!name.starts_with('.') && name.chars().all(is_name), "Not the name of a setup file");
                let path = self.setup.join(&name);
                let bytes = fs::read(&path).with_context(|| format!("Cannot read {name}"))?;
                if let Err(error) = prover.add_setup_file(&name, &bytes) {
                    let _ = fs::remove_file(&path);
                    return Err(error);
                }
                Ok(Value::Null)
            }
            Call::Load { programs, verifying_keys } => {
                verifying_keys.iter().try_for_each(|key| prover.add_verifying_key(key))?;
                programs.iter().try_for_each(|program| prover.add_program(&program.source, program.edition))?;
                Ok(Value::Null)
            }
            Call::Quote { authorization, height } => {
                Ok(serde_json::to_value(prover.quote(&authorized(&authorization)?, height)?)?)
            }
            Call::Prove { request } => {
                let authorization = authorized(&request.authorization)?;
                let fee = Authorization::from_str(&request.fee).context("The fee is malformed")?;
                let state_root = request.state_root.map(|root| <N as Network>::StateRoot::from_str(&root).ok());
                let state_root = state_root.map(|root| root.context("The state root is malformed")).transpose()?;
                let paths = request.state_paths.iter().map(|path| StatePath::from_str(path)).collect::<Result<_>>()?;
                let ledger = Ledger { height: request.height, state_root, paths };
                Ok(prover.prove(authorization, Some(fee), &ledger, rng)?.to_string().into())
            }
            Call::Prepare { circuit } => {
                match circuit {
                    Circuit::Function { program, function } => prover.prepare(&program, &function, rng)?,
                    Circuit::Named(name) if name == "inclusion" => prover.prepare_inclusion()?,
                    Circuit::Named(name) => bail!("No circuit is called {name}"),
                }
                Ok(Value::Null)
            }
        }
    }
}

fn authorized(text: &str) -> Result<Authorization<N>> {
    Authorization::from_str(text).context("The authorization is malformed")
}

/// Detects available device RAM and picks high-RAM fast mode when >= 2.5 GiB headroom is available,
/// falling back to low-memory mode on iOS jetsam-tight devices or low-RAM Android phones.
fn should_use_low_memory() -> bool {
    const FAST_MODE_MIN_BYTES: u64 = 2_500 * 1024 * 1024;
    #[cfg(target_os = "ios")]
    {
        // iOS jetsam kills apps well below physical RAM; ask the kernel for this process's remaining headroom.
        unsafe extern "C" {
            fn os_proc_available_memory() -> usize;
        }
        // SAFETY: side-effect-free Darwin query returning remaining memory before jetsam termination.
        let avail = unsafe { os_proc_available_memory() } as u64;
        return avail < FAST_MODE_MIN_BYTES;
    }
    #[cfg(any(target_os = "android", target_os = "linux"))]
    {
        if let Ok(meminfo) = fs::read_to_string("/proc/meminfo") {
            let mut avail_kb: Option<u64> = None;
            let mut total_kb: Option<u64> = None;
            for line in meminfo.lines() {
                let mut parts = line.split_whitespace();
                match (parts.next(), parts.next().and_then(|v| v.parse::<u64>().ok())) {
                    (Some("MemAvailable:"), Some(kb)) => avail_kb = Some(kb),
                    (Some("MemTotal:"), Some(kb)) => total_kb = Some(kb),
                    _ => {}
                }
            }
            if let Some(avail) = avail_kb {
                return avail.saturating_mul(1024) < FAST_MODE_MIN_BYTES;
            }
            if let Some(total) = total_kb {
                return total.saturating_mul(1024) < 6 * 1024 * 1024 * 1024;
            }
        }
        return true;
    }
    #[cfg(not(any(target_os = "ios", target_os = "android", target_os = "linux")))]
    {
        false
    }
}

/// Asks for the fast cores: the user is waiting. Android goes by whether the app is in front.
fn prioritize() {
    #[cfg(target_vendor = "apple")]
    // SAFETY: it only changes the calling thread's class.
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INITIATED, 0);
    }
}
