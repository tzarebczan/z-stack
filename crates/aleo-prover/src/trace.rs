//! Logs snarkVM's timing spans and the growth of memory to the console, for profiling. Not in released builds.

use std::{
    cell::RefCell,
    collections::HashMap,
    sync::atomic::{AtomicU64, AtomicUsize, Ordering},
};
use tracing::{Event, Metadata, Subscriber, span};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console)]
    fn log(text: &str);
}

/// Spans shorter than this are left out.
const SHORTEST_MS: f64 = 20.0;

static NEXT: AtomicU64 = AtomicU64::new(1);
/// The most memory seen so far, in pages of 64 KB.
static PAGES: AtomicUsize = AtomicUsize::new(0);
thread_local! {
    static OPEN: RefCell<HashMap<u64, (&'static str, f64)>> = Default::default();
}

struct Timings;

impl Subscriber for Timings {
    fn enabled(&self, metadata: &Metadata<'_>) -> bool {
        metadata.is_span()
    }

    fn new_span(&self, span: &span::Attributes<'_>) -> span::Id {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        OPEN.with_borrow_mut(|open| open.insert(id, (span.metadata().name(), js_sys::Date::now())));
        span::Id::from_u64(id)
    }

    fn record(&self, _: &span::Id, _: &span::Record<'_>) {}

    fn record_follows_from(&self, _: &span::Id, _: &span::Id) {}

    fn event(&self, _: &Event<'_>) {}

    fn enter(&self, _: &span::Id) {}

    fn exit(&self, _: &span::Id) {}

    fn try_close(&self, id: span::Id) -> bool {
        OPEN.with_borrow_mut(|open| {
            if let Some((name, start)) = open.remove(&id.into_u64()) {
                let time = js_sys::Date::now() - start;
                let pages = core::arch::wasm32::memory_size(0);
                let grown = pages - PAGES.fetch_max(pages, Ordering::Relaxed).min(pages);
                if time >= SHORTEST_MS || grown > 0 {
                    let grown = if grown > 0 {
                        format!(", memory up {} to {} MB", grown / 16, pages / 16)
                    } else {
                        String::new()
                    };
                    log(&format!("{}{name}: {time:.0} ms{grown}", "  ".repeat(open.len())));
                }
            }
        });
        true
    }
}

pub fn install() {
    let _ = tracing::subscriber::set_global_default(Timings);
}
