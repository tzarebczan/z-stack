//! Feature-gated (`fixture-server`) synthetic v9/native two-mask protocol fixture
//! with a real cryptographic
//! server evaluation. No wallet, keys, fullnode or live network. The in-memory
//! server is the exact composition upstream uses in its own round-trip tests:
//! the logical-row database packed as u16 little-endian coefficients
//! (`db[col][row]`, one unit), full-shape shard masks restricted to the logical
//! prefix, `zakura-pir-query-server`'s test database answering at whichever
//! accepted width the client's upload has.
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use zakura_pir_client::enhance::types::{
    parameter_id, session_public_len, setup_seed, unit_parameter_id, Geometry, Lifecycle, Manifest,
    SessionRef, ShardSession, UnitIdentity, HEADER_BYTES, PROTOCOL_REVISION, QUERY_ROW_QUANTUM,
    RECORDS_PER_ROW, SCHEMA_VERSION,
};
use zakura_pir_client::enhance::{native as client_native, parameters};
use zakura_pir_query_server::enhance::native as server_native;
use zakura_pir_query_server::native::test_server::Database;

/// Records of 67 fit one minimum shard; the fixture always uses that geometry.
pub const FIXTURE_LOGICAL_ROWS: u64 = 4096;

/// Marker type so existing callers can pass `&profile()` without owning state.
/// v9 shapes are protocol constants, so there is no profile object.
pub struct Profile;
pub fn profile() -> Profile {
    Profile
}

/// Deterministic record content: reproducible across tests, no wallet plaintext.
pub fn record(position: u64) -> [u8; 653] {
    let mut record = [0; 653];
    for (i, byte) in record[..640].iter_mut().enumerate() {
        *byte = (i as u64 + position * 13) as u8;
    }
    record
}

pub struct Fixture {
    database: Database,
    pub manifest: Vec<u8>,
    pub material: Vec<u8>,
    pub records: u64,
    pub anchor_height: u64,
    pub anchor_hash: [u8; 32],
}

impl Fixture {
    pub fn new(_profile: &Profile) -> Self {
        Self::with_records(
            _profile,
            &(0..67).map(record).collect::<Vec<_>>(),
            [0xef; 32],
        )
    }

    /// Packs 653-byte records into the 12288-column logical row format
    /// (33 slots per row, u16 little-endian coefficients), then transposes
    /// into the server's column-major database. Zero padding fills the rest
    /// of the 4096-row logical shard, exactly as prescribed publication gaps.
    pub fn with_records(_profile: &Profile, records: &[[u8; 653]], anchor_hash: [u8; 32]) -> Self {
        let logical_rows = FIXTURE_LOGICAL_ROWS as usize;
        let columns = client_native::COLS;
        assert!(
            records.len() <= logical_rows * RECORDS_PER_ROW,
            "fixture records must fit one minimum shard"
        );
        // Row-major u16 rows, then transpose to db[col][row].
        let mut rows = vec![0u16; records.len().div_ceil(33).max(1) * columns];
        for (position, record) in records.iter().enumerate() {
            let (row, slot) = (position / 33, position % 33);
            if row >= rows.len() / columns {
                break;
            }
            let mut bytes = vec![0u8; columns * 2];
            for (value, pair) in rows[row * columns..(row + 1) * columns]
                .iter()
                .zip(bytes.as_chunks_mut::<2>().0.iter_mut())
            {
                pair.copy_from_slice(&value.to_le_bytes());
            }
            bytes[slot * 653..(slot + 1) * 653].copy_from_slice(record);
            for (value, pair) in rows[row * columns..(row + 1) * columns]
                .iter_mut()
                .zip(bytes.as_chunks::<2>().0.iter())
            {
                *value = u16::from_le_bytes([pair[0], pair[1]]);
            }
        }
        let padded_rows = logical_rows;
        let mut db = vec![vec![0u16; padded_rows]; columns];
        for (row, row_coefficients) in rows.chunks_exact(columns).enumerate() {
            for (col, value) in row_coefficients.iter().enumerate() {
                db[col][row] = *value;
            }
        }
        // The client derives masks over the maximal 32768-row shape; evaluation
        // over the logical prefix is bit-identical because trailing rows are
        // prescribed zero padding whose selection coefficients multiply zeros.
        let full_masks =
            server_native::public_query_masks(setup_seed(0), client_native::MAX_ROWS, columns);
        let masks: Vec<Vec<u64>> = full_masks[..padded_rows / server_native::D].to_vec();
        let database = Database::new(
            db,
            &masks,
            zakura_pir_client::enhance::types::setup_seed_bytes(),
        );
        let public = database.public().to_vec();

        let coverage = Lifecycle::default()
            .coverage(records.len() as u64, Geometry::default())
            .unwrap();
        assert_eq!(coverage.shards.len(), 1, "fixture uses one shard");
        assert_eq!(
            coverage.shards[0].logical_rows, FIXTURE_LOGICAL_ROWS,
            "67 records must stay inside one minimum shard"
        );
        let unit = coverage.shards[0].units[0].clone();
        let manifest = Manifest {
            recovery_epoch: 0,
            placement_revision: 1,
            domain_recovery_epochs: [(0, "0".into())].into(),
            schema_version: SCHEMA_VERSION,
            protocol_revision: PROTOCOL_REVISION.into(),
            network: "main".into(),
            pool: "ironwood".into(),
            generation: 1,
            anchor_height: 3_500_000,
            anchor_block_hash: hex::encode(anchor_hash),
            geometry: Geometry::default(),
            coverage,
            sessions: vec![SessionRef {
                shard_id: 0,
                public_params_sha256: hex::encode(Sha256::digest(&public)),
                parameter_id: parameter_id(FIXTURE_LOGICAL_ROWS).unwrap(),
            }],
            unit_identities: [(
                0,
                vec![UnitIdentity {
                    recovery_epoch: 0,
                    table: "enhance".into(),
                    shard_id: 0,
                    local_row_start: unit.local_row_start,
                    allocated_rows: unit.allocated_rows,
                    setup_sha256: hex::encode(Sha256::digest(setup_seed(0))),
                    parameter_id: unit_parameter_id(unit.allocated_rows).unwrap(),
                    content_sha256: "cd".repeat(32),
                }],
            )]
            .into(),
        };
        let material = ShardSession {
            session_id: hex::encode(manifest.session_id(0).unwrap()),
            generation: 1,
            shard_id: 0,
            params: parameters(FIXTURE_LOGICAL_ROWS).unwrap(),
            public_params_base64: STANDARD.encode(&public),
        };
        assert_eq!(
            session_public_len(FIXTURE_LOGICAL_ROWS).unwrap(),
            public.len()
        );
        let _ = QUERY_ROW_QUANTUM;
        Self {
            database,
            manifest: serde_json::to_vec(&manifest).unwrap(),
            material: serde_json::to_vec(&material).unwrap(),
            records: records.len() as u64,
            anchor_height: 3_500_000,
            anchor_hash,
        }
    }

    /// Answers one EPQ7-framed query exactly as the production service does:
    /// the binding round-trips verbatim and the upload past the 116-byte
    /// header is evaluated at whichever accepted width its length names.
    pub fn answer(&self, body: &[u8]) -> Vec<u8> {
        let binding = &body[..HEADER_BYTES];
        let reply = self.database.answer(&body[HEADER_BYTES..]);
        let mut out = Vec::with_capacity(HEADER_BYTES + reply.len());
        out.extend_from_slice(binding);
        out.extend_from_slice(&reply);
        out
    }
}

/// The standalone interop fixture: 67 deterministic records at positions 0..67.
pub fn fixture() -> Fixture {
    Fixture::new(&profile())
}
