//! v13 beside v12: real PIR over a v13 publication, rows shared with
//! post-quantum entries, the saved-v12 upgrade, and the NU8 cutoff.
mod v13_service;
use base64::{engine::general_purpose::STANDARD, Engine};
use transparent_events::TransparentEvent as Event12;
use v13_service::service;
use z_transparent_pir_v2::*;
use zakura_pir_protocol::transparent::{
    events::{ReceiveEvent, SpendEvent, TransparentEvent, Txid},
    filter::{LookupKey, MAINNET_GENESIS_DISPLAY},
};

fn script(tag: u8) -> Vec<u8> {
    [&[0x76, 0xa9, 0x14][..], &[tag; 20], &[0x88, 0xac]].concat()
}
fn receive(height: u32, txid: u8, value: u64, pq: bool) -> TransparentEvent {
    TransparentEvent::Receive(ReceiveEvent {
        metadata: None,
        height,
        txid: Txid([txid; 32]),
        transaction_index: 0,
        output_index: 0,
        value,
        coinbase: false,
        pq,
    })
}
fn spend(height: u32, txid: u8, spent: u8) -> TransparentEvent {
    TransparentEvent::Spend(SpendEvent {
        metadata: None,
        height,
        spending_txid: Txid([txid; 32]),
        transaction_index: 0,
        input_index: 0,
        spent_txid: Txid([spent; 32]),
        spent_output_index: 0,
        pq: false,
    })
}
/// Script 1 has more than two events, so its history reaches a page row.
fn ordinary(base: u32) -> Vec<(LookupKey, TransparentEvent)> {
    let one = LookupKey::legacy(script(1));
    vec![
        (one.clone(), receive(base + 1, 7, 50_000, false)),
        (one.clone(), spend(base + 2, 8, 7)),
        (one.clone(), receive(base + 3, 11, 900, false)),
        (one, receive(base + 4, 12, 901, false)),
        (
            LookupKey::legacy(script(2)),
            receive(base + 3, 9, 17_000, false),
        ),
    ]
}
fn expected(base: u32) -> Vec<String> {
    let mut all: Vec<_> = ordinary(base)
        .iter()
        .map(|(_, event)| hex::encode(event.to_bytes().unwrap()))
        .collect();
    all.sort();
    all
}
fn recovered(cp: &Checkpoint) -> Vec<String> {
    for record in &cp.records {
        Event12::from_bytes(&hex::decode(&record.event).unwrap()).unwrap();
    }
    let mut all: Vec<_> = cp.records.iter().map(|r| r.event.clone()).collect();
    all.sort();
    all
}
fn scope(base: u64) -> Scope {
    let point = |height: u64| Anchor {
        height,
        hash: service::synthetic(height).to_display_hex(),
    };
    Scope {
        source_id: "1".repeat(64),
        generation: 1,
        scope_id: "2".repeat(64),
        anchor: point(base + 10),
        scripts: (1..=3)
            .map(|i| Script {
                script: hex::encode(script(i)),
                required_from: base,
            })
            .collect(),
        accepted_headers: std::iter::once(Anchor {
            height: 0,
            hash: MAINNET_GENESIS_DISPLAY.into(),
        })
        .chain((base - 1..=base + 10).map(point))
        .collect(),
    }
}
fn table(table: Table) -> String {
    match table {
        Table::Directory => "directory".into(),
        Table::Pages { child } => format!("pages-{child}"),
    }
}
/// The route below its version prefix, and a query's body.
fn route(operation: Operation) -> (String, Option<Vec<u8>>) {
    match operation {
        Operation::Init => ("shards/init".into(), None),
        Operation::Map => ("filters/shards".into(), None),
        Operation::Filter { shard_id } => (format!("filters/shards/{shard_id}/filter"), None),
        Operation::Manifest { shard_id, revision } => (
            format!("shards/{shard_id}/revisions/{revision}/manifest"),
            None,
        ),
        Operation::Setup {
            shard_id,
            revision,
            table: t,
            segment,
        } => (
            format!(
                "shards/{shard_id}/revisions/{revision}/setup/{}/{segment}",
                table(t)
            ),
            None,
        ),
        Operation::Query {
            shard_id,
            revision,
            table: t,
            body,
        } => (
            format!("shards/{shard_id}/revisions/{revision}/query/{}", table(t)),
            Some(STANDARD.decode(body).unwrap()),
        ),
    }
}
fn drive(
    pass: &mut Pass,
    mut fetch: impl FnMut(String, Option<Vec<u8>>) -> Vec<u8>,
) -> (Status, Vec<Checkpoint>) {
    let mut checkpoints = vec![];
    for _ in 0..2_000 {
        match pass.advance().unwrap() {
            Step::Exchange {
                request_id,
                operation,
            } => {
                let (path, body) = route(operation);
                let body = STANDARD.encode(fetch(path, body));
                pass.accept(request_id, Reply::Data { body }).unwrap();
            }
            Step::NeedChain { height, hash } => pass.accept_chain(height, hash).unwrap(),
            Step::Checkpoint { checkpoint } => {
                pass.acknowledge(&checkpoint.checkpoint_id).unwrap();
                checkpoints.push(checkpoint);
            }
            Step::Stopped { status } => return (status, checkpoints),
        }
    }
    panic!("did not converge")
}
fn served(server: &service::InProcess) -> impl FnMut(String, Option<Vec<u8>>) -> Vec<u8> + '_ {
    |path, body| {
        let response = server.answer(
            http::Request::builder()
                .method(if body.is_some() { "POST" } else { "GET" })
                .uri(format!("/transparent/v1/{path}"))
                .body(body.unwrap_or_default())
                .unwrap(),
        );
        assert_eq!(response.status(), 200, "{path}");
        response.into_body()
    }
}
type Events = Vec<(LookupKey, TransparentEvent)>;
fn v13(base: u64, events: Events) -> (tempfile::TempDir, service::InProcess) {
    let dir = tempfile::tempdir().unwrap();
    let shard = service::ShardSpec::first(base, base + 10, true, events);
    service::publish(
        dir.path(),
        &[shard],
        service::SEAL,
        service::synthetic,
        vec![],
    );
    let server = service::InProcess::serve(dir.path());
    (dir, server)
}
fn v12(base: u64) -> (tempfile::TempDir, service::InProcess) {
    let dir = tempfile::tempdir().unwrap();
    let shard = service::ShardSpec::first(base, base + 10, true, ordinary(base as u32));
    service::publish_v12(dir.path(), &[shard], service::SEAL, service::synthetic);
    let server = service::InProcess::serve(dir.path());
    (dir, server)
}

#[test]
fn v13_rows_shared_with_post_quantum_entries_yield_the_ordinary_history() {
    // Enough post-quantum keys that every directory row holds some.
    let mut events = ordinary(100);
    for i in 0..6_000u32 {
        let mut commitment = [0; 32];
        commitment[..4].copy_from_slice(&i.to_le_bytes());
        let mut event = receive(105, 0, 5, true);
        if let TransparentEvent::Receive(e) = &mut event {
            e.txid.0[..4].copy_from_slice(&(i + 1).to_le_bytes());
            e.txid.0[31] = 1;
        }
        events.push((LookupKey::pq(0, 0, commitment), event));
    }
    let (_dir, server) = v13(100, events);
    let mut pass = Pass::new(scope(100), None, Limits::default()).unwrap();
    let (status, checkpoints) = drive(&mut pass, served(&server));
    assert_eq!(status, Status::Complete);
    assert_eq!(recovered(checkpoints.last().unwrap()), expected(100));
}

#[test]
fn saved_v12_history_restarts_once_under_v13_and_never_goes_back() {
    let (_old_dir, old) = v12(100);
    let mut pass = Pass::new(scope(100), None, Limits::default()).unwrap();
    let (status, checkpoints) = drive(&mut pass, served(&old));
    assert_eq!(status, Status::Complete);
    let saved = checkpoints.last().unwrap().clone();
    assert_eq!(recovered(&saved), expected(100));

    let (_new_dir, new) = v13(100, ordinary(100));
    let mut pass = Pass::new(scope(100), Some(saved), Limits::default()).unwrap();
    let (status, checkpoints) = drive(&mut pass, served(&new));
    assert_eq!(status, Status::Complete);
    let rewind = checkpoints[0].rewind_to.as_ref().unwrap();
    assert_eq!(
        (rewind.height, rewind.hash.as_str()),
        (0, MAINNET_GENESIS_DISPLAY)
    );
    assert!(checkpoints[1..].iter().all(|cp| cp.rewind_to.is_none()));
    let upgraded = checkpoints.last().unwrap().clone();
    assert_eq!(recovered(&upgraded), expected(100));

    let mut pass = Pass::new(scope(100), Some(upgraded.clone()), Limits::default()).unwrap();
    let mut queries = 0;
    let mut fetch = served(&new);
    let (status, _) = drive(&mut pass, |path, body| {
        queries += usize::from(body.is_some());
        fetch(path, body)
    });
    assert_eq!((status, queries), (Status::Complete, 0));

    let mut pass = Pass::new(scope(100), Some(upgraded), Limits::default()).unwrap();
    let (status, checkpoints) = drive(&mut pass, served(&old));
    assert!(matches!(status, Status::Incomplete { .. }));
    assert!(checkpoints.iter().all(|cp| recovered(cp) == expected(100)));
}

#[test]
fn v12_is_refused_from_mainnet_nu8_and_v13_is_not() {
    let base = 3_685_000 - 5;
    let (_dir, old) = v12(base);
    let mut pass = Pass::new(scope(base), None, Limits::default()).unwrap();
    let (status, _) = drive(&mut pass, served(&old));
    assert_eq!(
        status,
        Status::Incomplete {
            reason: "publication_profile".into()
        }
    );
    let (_dir, new) = v13(base, ordinary(base as u32));
    let mut pass = Pass::new(scope(base), None, Limits::default()).unwrap();
    let (status, checkpoints) = drive(&mut pass, served(&new));
    assert_eq!(status, Status::Complete);
    assert_eq!(
        recovered(checkpoints.last().unwrap()),
        expected(base as u32)
    );
}

/// Reads a public address from a live service with `curl` and prints its
/// events. Trusts the publisher's block hashes, so it checks the protocol only:
/// PIR_LIVE_URL, PIR_LIVE_SCRIPT (hex), PIR_LIVE_FROM.
#[test]
#[ignore = "network; set PIR_LIVE_URL, PIR_LIVE_SCRIPT and PIR_LIVE_FROM"]
fn live_service_reads_one_public_script() {
    let var = |name: &str| std::env::var(name).expect(name);
    let base = var("PIR_LIVE_URL");
    let fetch = |path: String, body: Option<Vec<u8>>| {
        let mut args = vec!["-sSf".to_owned(), "-m".into(), "90".into()];
        let file = tempfile::NamedTempFile::new().unwrap();
        if let Some(body) = body {
            std::fs::write(file.path(), body).unwrap();
            args.extend([
                "-H".into(),
                "content-type: application/octet-stream".into(),
                "--data-binary".into(),
                format!("@{}", file.path().display()),
            ]);
        }
        args.push(format!("{base}/v2/{path}"));
        let out = std::process::Command::new("curl")
            .args(args)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{path}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    };
    let map: serde_json::Value =
        serde_json::from_slice(&fetch("filters/shards".into(), None)).unwrap();
    let last = map["shards"].as_array().unwrap().last().unwrap();
    let mut live = scope(100);
    live.anchor = Anchor {
        height: last["end_height"].as_u64().unwrap(),
        hash: last["terminal_block_hash"].as_str().unwrap().into(),
    };
    live.accepted_headers.truncate(1);
    live.accepted_headers.push(live.anchor.clone());
    live.scripts = vec![Script {
        script: var("PIR_LIVE_SCRIPT"),
        required_from: var("PIR_LIVE_FROM").parse().unwrap(),
    }];
    let mut pass = Pass::new(live, None, Limits::default()).unwrap();
    let (status, checkpoints) = drive(&mut pass, fetch);
    let cp = checkpoints.last().unwrap();
    for record in &cp.records {
        println!(
            "{:?}",
            Event12::from_bytes(&hex::decode(&record.event).unwrap()).unwrap()
        );
    }
    println!(
        "anchor {} covered {} {status:?}",
        cp.anchor.height, cp.covered_through
    );
    assert_eq!(status, Status::Complete);
}
