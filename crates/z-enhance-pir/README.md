# Enhance v9 client

This transport-neutral Rust client speaks wallet-pir's native two-mask protocol
revision `ironwood-enhance-pir-v9-native-two-mask-m29`, through the independently
published `zakura-pir-client` crate (`zakura-core/wallet-libraries`). The v9
profile is upstream's only served Enhance protocol: v7 servers were retired at
the NU8 cutover and v7/v9 cryptographic packings are mutually unintelligible.

A caller must validate the historical manifest anchor against independently scanned wallet state, then open the accepted manifest and fetch only its canonical public session identifiers. Each query owns a fresh private response context. Success, malformed replies, stale routing and cancellation consume that context. Responses are exactly 33,908 bytes; query bodies are at most 207,988 bytes at the largest qualified shard; decoded records are exactly 653 bytes. Record decoding alone does not authenticate a note or authorize a wallet update.

The `protocol-bindings` WASM feature exposes standalone qualification bindings. Production wallet bindings retain positions and action identities in Rust. The feature-gated `fixture-server` module composes `zakura-pir-query-server`'s published test server (`testing` feature) into a fully offline cryptographic fixture: logical-row records packed into the u16 column database, full-shape shard masks restricted to the logical prefix, EPQ7 binding echo verbatim. It costs about two seconds and 96 MiB per fixture construction and is never part of shipped builds. Unit tests and the z-engine native wallet integration tests round-trip real queries against it end to end.
