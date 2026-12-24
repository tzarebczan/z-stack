//! The two shard schemas this client reads for ordinary transparent scripts.
//!
//! v12 and v13 place, tag and encode those scripts identically. v13 rows can
//! also hold post-quantum entries, which the v12 codec refuses, so each schema
//! uses its own row codec. Table seeds and query bindings always use the exact
//! schema the service published.

use transparent_events::TransparentEvent;
use transparent_shard::page_row::{PageEntry, RunLink};
use transparent_shard::records::{DirectoryEntry, RecordError};
use zakura_pir_protocol::transparent::{events as events13, shard as shard13};

pub(crate) const V12: &str = transparent_shard::SCHEMA;
pub(crate) const V13: &str = shard13::SCHEMA;
/// Mainnet NU8. A v12 publication cannot describe history from here on.
pub(crate) const MAINNET_NU8: u64 = 3_685_000;

pub(crate) fn supported(schema: &str) -> bool {
    schema == V12 || schema == V13
}

/// Whether `schema` can describe a mainnet publication and target ending here.
pub(crate) fn covers_mainnet(schema: &str, end: u64) -> bool {
    schema == V13 || (schema == V12 && end < MAINNET_NU8)
}

fn malformed(error: impl std::fmt::Display) -> RecordError {
    RecordError::Malformed(error.to_string())
}

fn ordinary(events: &[events13::TransparentEvent]) -> Result<Vec<TransparentEvent>, RecordError> {
    events
        .iter()
        .map(|event| {
            let bytes = event.to_bytes().map_err(malformed)?;
            TransparentEvent::from_bytes(&bytes).map_err(RecordError::from)
        })
        .collect()
}

/// Decodes the whole row, then drops post-quantum entries: no script this
/// client asks for can own one.
pub(crate) fn decode_directory_row(
    schema: &str,
    raw: &[u8],
    children: u32,
) -> Result<Vec<DirectoryEntry>, RecordError> {
    if schema == V12 {
        return transparent_shard::records::decode_directory_row(raw, children);
    }
    shard13::decode_directory_row(raw, children)
        .map_err(malformed)?
        .into_iter()
        .filter(|entry| !entry.inline.iter().any(|event| event.is_pq()))
        .map(|entry| {
            Ok(DirectoryEntry {
                script: entry.script,
                tag: entry.tag,
                event_count: entry.event_count,
                inline: ordinary(&entry.inline)?,
                head_child: entry.head_child,
                head_row: entry.head_row,
            })
        })
        .collect()
}

/// As [`decode_directory_row`], for one page row.
pub(crate) fn decode_page_row(schema: &str, raw: &[u8]) -> Result<Vec<PageEntry>, RecordError> {
    if schema == V12 {
        return transparent_shard::page_row::decode_page_row(raw);
    }
    shard13::decode_page_row(raw)
        .map_err(malformed)?
        .into_iter()
        .filter(|entry| !entry.events.iter().any(|event| event.is_pq()))
        .map(|entry| {
            Ok(PageEntry {
                tag: entry.tag,
                ordinal: entry.ordinal,
                fragment_count: entry.fragment_count,
                events: ordinary(&entry.events)?,
                min_height: entry.min_height,
                max_height: entry.max_height,
                link: RunLink {
                    prev_child: entry.link.prev_child,
                    prev_row: entry.link.prev_row,
                    older_runs: entry.link.older_runs,
                },
            })
        })
        .collect()
}
