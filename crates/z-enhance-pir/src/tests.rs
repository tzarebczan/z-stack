use super::*;
#[test]
fn protocol_and_bounds_are_exact_upstream_v9() {
    assert_eq!(
        PROTOCOL_REVISION,
        "ironwood-enhance-pir-v9-native-two-mask-m29"
    );
    assert_eq!(RECORD_BYTES, 653);
    assert_eq!(
        zakura_pir_client::enhance::ROW_BYTES,
        21549,
        "33 records of 653 bytes"
    );
    // The wire bounds exported to transport layers must match the protocol
    // crate exactly at the largest qualified shard shape.
    assert_eq!(
        zakura_pir_client::enhance::types::request_len(32_768).unwrap(),
        QUERY_LIMIT
    );
    assert_eq!(
        zakura_pir_client::enhance::types::response_len(32_768).unwrap(),
        REPLY_BYTES
    );
}
#[test]
fn rejects_foreign_protocol_and_network() {
    let valid = br#"{"network":"main","pool":"ironwood"}"#;
    // Full validation is upstream's; here only the facade guards are pinned.
    assert!(serde_json::from_slice::<Manifest>(valid).is_err());
    assert!(manifest_anchor(b"{}").is_err());
    assert!(manifest_anchor(&vec![b'x'; MANIFEST_LIMIT + 1]).is_err());
}
