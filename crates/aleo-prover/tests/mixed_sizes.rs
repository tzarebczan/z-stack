//! One proof for circuits of different sizes. The prover treats those apart from circuits of one size, which is all that
//! the fixture transfer has. The hashes are of proofs made before the third round combined the matrices.
use sha2::{Digest, Sha256};
use snarkvm_algorithms::{
    AlgebraicSponge, SNARK,
    crypto_hash::PoseidonSponge,
    snark::varuna::{TestCircuit, VarunaHidingMode, VarunaSNARK, VarunaVersion},
};
use snarkvm_curves::bls12_377::{Bls12_377, Fq};
use snarkvm_utilities::{ToBytes, rand::TestRng};
use std::collections::BTreeMap;

type Sponge = PoseidonSponge<Fq, 2, 1>;
type Varuna = VarunaSNARK<Bls12_377, Sponge, VarunaHidingMode>;

#[test]
fn proofs_of_mixed_sizes_stay_the_same() {
    let rng = &mut TestRng::fixed(1004);
    let srs = Varuna::universal_setup(1 << 13).unwrap();
    let (prover, verifier) = (srs.to_universal_prover().unwrap(), srs.to_universal_verifier().unwrap());
    let parameters = Sponge::sample_parameters();
    // Constraints, variables and instances of each circuit.
    let (circuits, inputs): (Vec<_>, Vec<_>) = [(200, 1000, 3), (200, 60, 1), (900, 200, 2)]
        .into_iter()
        .enumerate()
        .map(|(i, (constraints, variables, instances))| {
            (0..instances)
                .map(|_| TestCircuit::gen_rand(2 + i, constraints, variables, rng))
                .unzip::<_, _, Vec<_>, Vec<_>>()
        })
        .unzip();
    let first = circuits.iter().map(|instances| &instances[0]).collect::<Vec<_>>();
    let keys = Varuna::batch_circuit_setup(&srs, &first).unwrap();
    let to_prove = keys.iter().zip(&circuits).map(|((key, _), c)| (key, c.as_slice())).collect::<BTreeMap<_, _>>();
    let to_verify = keys.iter().zip(&inputs).map(|((_, key), i)| (key, i.as_slice())).collect::<BTreeMap<_, _>>();
    for (version, expected) in [
        (VarunaVersion::V2, "f2e6e1afee8f1a6b045a184c4f4e46ac96801405163fe43f128fe9c3fcda125f"),
        (VarunaVersion::V3, "127b200531812c836922510e2280b41896568a2bdaeb14f6538fa48e0cd76183"),
    ] {
        let proof = Varuna::prove_batch(&prover, &parameters, version, &to_prove, rng).unwrap();
        assert!(Varuna::verify_batch(&verifier, &parameters, version, &to_verify, &proof).unwrap());
        let hash = Sha256::digest(proof.to_bytes_le().unwrap()).iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(hash, expected, "{version:?}");
    }
}
