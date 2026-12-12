//! Prepare the trial-decryption keys once per wallet scan context. Zakura's
//! inline scanner calls prepare for every transaction and pool, even for a
//! pool with no outputs. Keep the original key for scope and nullifier work.
use incrementalmerkletree::Position;
use orchard::note_encryption::{IronwoodDomain, OrchardDomain};
use sapling::note_encryption::SaplingDomain;
use std::{collections::HashMap, hash::Hash};
use zcash_client_backend::scanning::{ScanningKey, ScanningKeyOps, ScanningKeys};
use zcash_keys::keys::UnifiedFullViewingKey;
use zcash_note_encryption::Domain;
use zip32::Scope;

struct Prepared<K, P> {
    key: K,
    ivk: P,
}

impl<A, D, N, K> ScanningKeyOps<D, A, N> for Prepared<K, D::IncomingViewingKey>
where
    D: Domain,
    D::IncomingViewingKey: Clone,
    K: ScanningKeyOps<D, A, N>,
{
    fn prepare(&self) -> D::IncomingViewingKey {
        self.ivk.clone()
    }

    fn account_id(&self) -> &A {
        self.key.account_id()
    }

    fn key_scope(&self) -> Option<Scope> {
        self.key.key_scope()
    }

    fn nf(&self, note: &D::Note, position: Position) -> Option<N> {
        self.key.nf(note, position)
    }
}

type Key<D, A, N> = Box<dyn ScanningKeyOps<D, A, N> + Send + Sync>;

fn prepare<D: Domain, A, N>(
    key: impl ScanningKeyOps<D, A, N> + Send + Sync + 'static,
) -> Key<D, A, N>
where
    D::IncomingViewingKey: Clone + Send + Sync + 'static,
{
    Box::new(Prepared {
        ivk: key.prepare(),
        key,
    })
}

/// Match Zakura's from_account_ufvks for both scopes. Ironwood and Orchard
/// share viewing material but must keep distinct note-encryption domains.
pub(crate) fn for_accounts<A: Copy + Eq + Hash + Send + Sync + 'static>(
    accounts: impl IntoIterator<Item = (A, UnifiedFullViewingKey)>,
) -> ScanningKeys<A, (A, Scope)> {
    let mut sapling = HashMap::new();
    let mut orchard = HashMap::new();
    let mut ironwood = HashMap::new();
    for (id, account) in accounts {
        for scope in [Scope::External, Scope::Internal] {
            if let Some(k) = account.sapling() {
                sapling.insert(
                    (id, scope),
                    prepare::<SaplingDomain, _, _>(ScanningKey::new(
                        k.to_ivk(scope),
                        Some(k.to_nk(scope)),
                        id,
                        Some(scope),
                    )),
                );
            }
            if let Some(k) = account.orchard() {
                let key = || ScanningKey::new(k.to_ivk(scope), Some(k.clone()), id, Some(scope));
                orchard.insert((id, scope), prepare::<OrchardDomain, _, _>(key()));
                ironwood.insert((id, scope), prepare::<IronwoodDomain, _, _>(key()));
            }
        }
    }
    ScanningKeys::new(sapling, orchard, ironwood)
}
