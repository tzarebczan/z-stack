//! The proof that an address is not on USDCx's freeze list, which a transfer of private USDCx has to include.
//!
//! Written from what `usdcx_stablecoin.aleo/transfer_private` checks. The list is a Merkle tree over sorted leaves. The
//! proof shows two leaves next to each other with the address between them, or, for an address before the first or after
//! the last leaf, that leaf twice.

use crate::N;
use anyhow::{Context, Result, ensure};
use snarkvm_console::{
    account::Address,
    network::prelude::*,
    program::{Literal, Plaintext},
    types::Field,
};
use std::str::FromStr;

/// The length of `siblings` in the program's `MerkleProof`: the leaf itself, then one node for each level.
const SIBLINGS: usize = 16;

/// `nodes` are all nodes of the published tree as decimal numbers: leaves first, the root last. None means an empty list.
/// `root` is the one on the ledger. Returns `[MerkleProof; 2]`, or nothing if the address is frozen.
pub fn freeze_list_proof(address: &str, nodes: &[String], root: &str) -> Result<Option<String>> {
    let address = Address::<N>::from_str(address).ok().context("The address is malformed")?.to_field()?;
    let root = Field::<N>::from_str(root).ok().context("The freeze list's root is malformed")?;
    let nodes = match nodes {
        [] => vec![Field::zero(), Field::zero(), hash(true, Field::zero(), Field::zero())?],
        _ => nodes.iter().map(|node| field(node)).collect::<Result<Vec<_>>>()?,
    };
    let leaves = nodes.len().div_ceil(2);
    ensure!(
        nodes.len() % 2 == 1 && leaves.is_power_of_two() && (2..=1 << (SIBLINGS - 1)).contains(&leaves),
        "The freeze list is not a tree"
    );
    ensure!(nodes[..leaves].is_sorted(), "The freeze list is not sorted");
    if nodes[..leaves].contains(&address) {
        return Ok(None);
    }
    // The first leaf after the address.
    let next = nodes[..leaves].partition_point(|leaf| *leaf < address);
    let (low, high) = (next.saturating_sub(1), next.min(leaves - 1));
    let proofs = [path(&nodes, low, root)?, path(&nodes, high, root)?];
    Ok(Some(format!("[{}, {}]", proofs[0], proofs[1])))
}

/// The path of a leaf, after checking that it leads to `root`.
fn path(nodes: &[Field<N>], leaf: usize, root: Field<N>) -> Result<String> {
    let mut siblings = vec![nodes[leaf]];
    let (mut index, mut start, mut width) = (leaf, 0, nodes.len().div_ceil(2));
    let mut reached = nodes[leaf];
    while width > 1 {
        let sibling = nodes[start + (index ^ 1)];
        let (left, right) = if index % 2 == 0 { (reached, sibling) } else { (sibling, reached) };
        reached = hash(start == 0, left, right)?;
        siblings.push(sibling);
        (index, start, width) = (index / 2, start + width, width / 2);
        // The program reads a zero as the end of the path.
        ensure!(start == nodes.len() || siblings.len() == 2 || !sibling.is_zero(), "The freeze list has an empty node");
    }
    ensure!(reached == root, "The freeze list does not match the ledger");
    siblings.resize(SIBLINGS, Field::zero());
    let siblings = siblings.iter().map(ToString::to_string).collect::<Vec<_>>().join(", ");
    Ok(format!("{{siblings: [{siblings}], leaf_index: {leaf}u32}}"))
}

/// `hash.psd4` of `[1field, left, right]` for leaves and `[0field, left, right]` above them.
fn hash(leaves: bool, left: Field<N>, right: Field<N>) -> Result<Field<N>> {
    let prefix = if leaves { Field::one() } else { Field::zero() };
    let items = [prefix, left, right].map(|field| Plaintext::from(Literal::Field(field)));
    N::hash_psd4(&Plaintext::<N>::Array(items.to_vec(), Default::default()).to_fields()?)
}

fn field(decimal: &str) -> Result<Field<N>> {
    ensure!(!decimal.is_empty() && decimal.bytes().all(|b| b.is_ascii_digit()), "The freeze list is malformed");
    Field::from_str(&format!("{decimal}field")).ok().context("The freeze list is malformed")
}
