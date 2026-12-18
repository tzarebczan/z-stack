use z_enhance_pir::{fixture_server as fixture, ChainAnchor, Session};

#[test]
fn v9_session_semantics_over_synthetic_material() {
    let fixture = fixture::fixture();
    let anchor = ChainAnchor {
        height: fixture.anchor_height,
        hash: fixture.anchor_hash,
        ironwood_tree_size: fixture.records,
    };
    let session = Session::open(&fixture.manifest, &fixture.material, &anchor, 100).unwrap();
    // Fresh randomness per query: the payload after the 116-byte EPQ7 binding differs.
    let first = session.prepare(33, 100).unwrap().body().unwrap();
    assert_ne!(
        &first[116..],
        &session.prepare(33, 100).unwrap().body().unwrap()[116..]
    );
    for position in [0, 1, 32, 33, 66] {
        let query = session.prepare(position, 100).unwrap();
        let body = query.body().unwrap();
        assert!(body.len() <= z_enhance_pir::QUERY_LIMIT);
        assert!(
            body.starts_with(b"EPQ7"),
            "v9 keeps the EPQ7 binding envelope"
        );
    }
    // One-use contexts: consumed, cancelled, refreshed and invalid replies all retire.
    let mut invalid = session.prepare(0, 100).unwrap();
    assert_eq!(
        invalid.finish(&[0], 100).unwrap_err(),
        "enhance_reply_invalid"
    );
    assert_eq!(invalid.body().unwrap_err(), "enhance_context_consumed");
    let mut wrong_size = session.prepare(0, 100).unwrap();
    assert_eq!(
        wrong_size
            .finish(&vec![0u8; z_enhance_pir::REPLY_BYTES + 1], 100)
            .unwrap_err(),
        "enhance_reply_invalid"
    );
    // A correctly sized garbage reply cannot decode into a valid record row.
    let mut garbage = session.prepare(0, 100).unwrap();
    let reply = vec![0u8; z_enhance_pir::REPLY_BYTES];
    assert!(matches!(
        garbage.finish(&reply, 100).unwrap_err(),
        "enhance_reply_invalid" | "enhance_record_invalid"
    ));
    let mut cancelled = session.prepare(0, 100).unwrap();
    cancelled.cancel();
    assert_eq!(cancelled.body().unwrap_err(), "enhance_context_consumed");
    // Coverage and freshness guards.
    assert!(session.prepare(67, 100).is_err());
    assert!(session.prepare(0, 130).is_err());
    let mut late = session.prepare(0, 100).unwrap();
    assert_eq!(
        late.finish(&vec![0u8; z_enhance_pir::REPLY_BYTES], 130)
            .unwrap_err(),
        "enhance_routing_refresh_required"
    );
    assert_eq!(late.body().unwrap_err(), "enhance_context_consumed");
    // Anchor mismatches refuse before any material is accepted.
    let wrong_anchor = ChainAnchor {
        hash: [0; 32],
        ..anchor
    };
    assert!(Session::open(&fixture.manifest, &fixture.material, &wrong_anchor, 100).is_err());
    let wrong_height = ChainAnchor {
        height: fixture.anchor_height + 1,
        ..anchor
    };
    assert!(Session::open(&fixture.manifest, &fixture.material, &wrong_height, 100).is_err());
    let wrong_tree = ChainAnchor {
        ironwood_tree_size: fixture.records + 1,
        ..anchor
    };
    assert!(Session::open(&fixture.manifest, &fixture.material, &wrong_tree, 100).is_err());
}

#[test]
fn v9_full_server_roundtrip_recovers_fixture_records() {
    use zakura_pir_client::enhance::{
        EnhanceRecord, EnhanceRecordParts, EnhanceTransactionMetadata,
    };
    // Offline but cryptographically real: the fixture server's evaluation is the
    // exact composition upstream qualifies in its own round-trip tests.
    let valid = |position: u64| {
        let mut suffix = [0u8; 528];
        for (i, byte) in suffix.iter_mut().enumerate() {
            *byte = (i as u64 ^ (position * 31)) as u8;
        }
        EnhanceRecord::from_parts(EnhanceRecordParts {
            enc_ciphertext_suffix: suffix,
            cv_net: [7; 32],
            out_ciphertext: [9; 80],
            has_transparent_inputs: false,
            has_transparent_outputs: false,
            metadata: EnhanceTransactionMetadata::new(3_500_500, Some(10_000)).unwrap(),
        })
    };
    let records: Vec<[u8; 653]> = (0..67u64).map(|p| *valid(p).as_bytes()).collect();
    let fixture = fixture::Fixture::with_records(&fixture::profile(), &records, [0xef; 32]);
    let anchor = ChainAnchor {
        height: fixture.anchor_height,
        hash: fixture.anchor_hash,
        ironwood_tree_size: fixture.records,
    };
    let session = Session::open(&fixture.manifest, &fixture.material, &anchor, 100).unwrap();
    for position in [0u64, 1, 32, 33, 66] {
        let mut query = session.prepare(position, 100).unwrap();
        let reply = fixture.answer(&query.body().unwrap());
        assert_eq!(reply.len(), z_enhance_pir::REPLY_BYTES);
        let record = query.finish(&reply, 100).unwrap();
        assert_eq!(
            record.as_bytes(),
            &records[position as usize],
            "position {position} must round-trip its fixture record"
        );
        assert_eq!(record, valid(position));
    }
}
