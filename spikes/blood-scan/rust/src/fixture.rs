//! Deterministic compact outputs: payments to our keys, payments to strangers,
//! and the malformed or tampered outputs a server could send.

use blake2b_simd::blake2b;
use chacha20::{
    ChaCha20,
    cipher::{KeyIvInit, StreamCipher, StreamCipherSeek},
};
use orchard::{
    Address, Note,
    keys::{
        Diversifier, FullViewingKey, IncomingViewingKey, PreparedIncomingViewingKey, Scope,
        SpendingKey,
    },
    note::{ExtractedNoteCommitment, NoteVersion, Nullifier, RandomSeed, Rho},
    note_encryption::{DomainVersion, IronwoodVersion, NoteEncryptionDomain, OrchardVersion},
    value::NoteValue,
};
use zcash_note_encryption::{Domain, EphemeralKeyBytes, NoteEncryption};

use crate::{KEY_LEN, OUTPUT_LEN, RESULT_LEN};

#[derive(Clone)]
pub struct Fixture {
    pub pool: u32,
    pub keys: Vec<u8>,
    pub outputs: Vec<u8>,
    /// Length of the buffer for the results.
    pub results_len: usize,
    /// For each output that was sealed for one of our keys, the number of that key.
    pub recipients: Vec<Option<usize>>,
}

/// Which outputs a fixture holds.
#[derive(Clone, Copy, Debug)]
pub enum Mix {
    /// Payments between strangers, which is what nearly every block holds.
    Strangers,
    /// One output in `n` pays one of our keys.
    OursEvery(usize),
    /// The outputs with these numbers do.
    OursAt(&'static [usize]),
    /// Every kind of output, a third of them tampered with or malformed.
    Hostile,
}

struct Stream(u64, u64);

impl Stream {
    fn bytes<const N: usize>(&mut self) -> [u8; N] {
        self.1 += 1;
        let hash = blake2b(&[self.0.to_le_bytes(), self.1.to_le_bytes()].concat());
        hash.as_bytes()[..N].try_into().unwrap()
    }

    fn until<const N: usize, T>(&mut self, parse: impl Fn([u8; N]) -> Option<T>) -> T {
        loop {
            if let Some(value) = parse(self.bytes()) {
                return value;
            }
        }
    }

    fn viewing_key(&mut self) -> FullViewingKey {
        FullViewingKey::from(&self.until(|bytes| SpendingKey::from_bytes(bytes).into_option()))
    }

    fn nullifier(&mut self) -> Nullifier {
        self.until(|bytes: [u8; 32]| Nullifier::from_bytes(&bytes).into_option())
    }
}

/// Builds `count` outputs for `accounts` accounts, each with an external and an internal key.
pub fn build(seed: u64, pool: u32, accounts: usize, count: usize, mix: Mix) -> Fixture {
    match pool {
        2 => build_pool::<OrchardVersion>(seed, pool, accounts, count, mix),
        3 => build_pool::<IronwoodVersion>(seed, pool, accounts, count, mix),
        _ => panic!("no such pool"),
    }
}

fn build_pool<V: DomainVersion>(
    seed: u64,
    pool: u32,
    accounts: usize,
    count: usize,
    mix: Mix,
) -> Fixture {
    let mut stream = Stream(seed, 0);
    let ours: Vec<_> = (0..accounts).map(|_| stream.viewing_key()).collect();
    let scopes = [Scope::External, Scope::Internal];
    let mut keys: Vec<u8> = ours
        .iter()
        .flat_map(|key| scopes.map(|scope| key.to_ivk(scope).to_bytes()))
        .flatten()
        .collect();
    assert_eq!(keys.len(), accounts * 2 * KEY_LEN);
    if matches!(mix, Mix::Hostile) && accounts > 1 {
        // A key given twice: the first one to open an output must be the one reported.
        keys.extend_from_within(..KEY_LEN);
    }

    let mut outputs = Vec::with_capacity(count * OUTPUT_LEN);
    let mut recipients = Vec::with_capacity(count);
    for i in 0..count {
        let pays_us = match mix {
            Mix::Strangers => false,
            Mix::OursEvery(n) => i % n == n / 2,
            Mix::OursAt(numbers) => numbers.contains(&i),
            Mix::Hostile => i % 4 != 0,
        };
        let pick = u64::from_le_bytes(stream.bytes()) as usize;
        let diversifier = Diversifier::from_bytes(stream.bytes());
        let (account, scope) = (pick % accounts, (pick >> 32) % 2);
        recipients.push(pays_us.then_some(2 * account + scope));
        let recipient = if pays_us {
            ours[account].address(diversifier, scopes[scope])
        } else {
            stream.viewing_key().address(diversifier, Scope::External)
        };
        // The other pool's note version, sealed correctly, must not be accepted.
        let other = matches!(mix, Mix::Hostile) && i % 12 == 5;
        let version = match (V::NOTE_VERSION, other) {
            (NoteVersion::V2, false) | (NoteVersion::V3, true) => NoteVersion::V2,
            _ => NoteVersion::V3,
        };
        // An ephemeral key that opens the output, but that the note itself does not lead to.
        let foreign = matches!(mix, Mix::Hostile) && i % 30 == 13;
        let value = match i % 7 {
            0 => 0,
            1 => 21_000_000 * 100_000_000,
            2 => 1 << 51,
            3 => 1 << 63,
            4 => u64::MAX,
            _ => u64::from_le_bytes(stream.bytes()),
        };
        let mut output = seal::<V>(&mut stream, recipient, value, version, foreign);
        if matches!(mix, Mix::Hostile) {
            tamper(&mut stream, i, &mut output);
            if i % 30 == 14 {
                negate_ephemeral_key::<V>(&mut output, &ours[account].to_ivk(scopes[scope]));
            }
        }
        outputs.extend_from_slice(&output);
    }
    Fixture {
        pool,
        keys,
        outputs,
        results_len: count * RESULT_LEN,
        recipients,
    }
}

/// The outputs of one transaction in one pool. One that uses both pools is there twice.
#[derive(Clone)]
pub struct Transaction {
    pub height: u32,
    pub pool: u32,
    pub outputs: Vec<u8>,
}

/// A payment that `hide` made.
#[derive(Debug, PartialEq)]
pub struct Payment {
    pub height: u32,
    /// Where it is in the list of transactions, and in that transaction.
    pub transaction: usize,
    pub output: usize,
    /// The number of the key, from 0.
    pub key: usize,
    pub value: u64,
}

/// Makes up a wallet with two accounts, and adds a payment to it to every tenth transaction, somewhere
/// between the outputs that are there. Returns the wallet's keys and the payments in their order.
pub fn hide(seed: u64, transactions: &mut [Transaction]) -> (Vec<u8>, Vec<Payment>) {
    let mut stream = Stream(seed, 0);
    let ours = [stream.viewing_key(), stream.viewing_key()];
    let scopes = [Scope::External, Scope::Internal];
    let keys = ours
        .iter()
        .flat_map(|key| scopes.map(|scope| key.to_ivk(scope).to_bytes()))
        .flatten()
        .collect();
    let mut payments = Vec::new();
    for (i, transaction) in transactions.iter_mut().enumerate().step_by(10) {
        let [key, at, value] = [(); 3].map(|()| u64::from_le_bytes(stream.bytes::<8>()) as usize);
        let (key, value) = (key % 4, value as u64 % (1_000 * 100_000_000));
        let diversifier = Diversifier::from_bytes(stream.bytes());
        let recipient = ours[key / 2].address(diversifier, scopes[key % 2]);
        let output = match transaction.pool {
            2 => seal::<OrchardVersion>(&mut stream, recipient, value, NoteVersion::V2, false),
            3 => seal::<IronwoodVersion>(&mut stream, recipient, value, NoteVersion::V3, false),
            _ => panic!("no such pool"),
        };
        let at = at % (transaction.outputs.len() / OUTPUT_LEN + 1);
        let start = at * OUTPUT_LEN;
        transaction.outputs.splice(start..start, output);
        payments.push(Payment {
            height: transaction.height,
            transaction: i,
            output: at,
            key,
            value,
        });
    }
    (keys, payments)
}

fn seal<V: DomainVersion>(
    stream: &mut Stream,
    recipient: Address,
    value: u64,
    version: NoteVersion,
    foreign_ephemeral_key: bool,
) -> [u8; OUTPUT_LEN] {
    let nullifier = stream.nullifier();
    let rho = Rho::from_bytes(&nullifier.to_bytes()).unwrap();
    let value = NoteValue::from_raw(value);
    let mut note = || -> Note {
        stream.until(|bytes| {
            let rseed = RandomSeed::from_bytes(bytes, &rho).into_option()?;
            Note::from_parts(recipient, value, rho, rseed, version).into_option()
        })
    };
    let (note, other) = (note(), note());
    let mut encryption = NoteEncryption::<NoteEncryptionDomain<V>>::new(None, note, [0; 512]);
    if foreign_ephemeral_key {
        let esk = NoteEncryptionDomain::<V>::derive_esk(&other).unwrap();
        encryption = NoteEncryption::new_with_esk(esk, None, note, [0; 512]);
    }

    let mut output = [0; OUTPUT_LEN];
    output[..32].copy_from_slice(&nullifier.to_bytes());
    output[32..64].copy_from_slice(&ExtractedNoteCommitment::from(note.commitment()).to_bytes());
    output[64..96].copy_from_slice(&NoteEncryptionDomain::<V>::epk_bytes(encryption.epk()).0);
    output[96..].copy_from_slice(&encryption.encrypt_note_plaintext()[..52]);
    output
}

/// Seals an output again under its ephemeral key with the other sign. It still opens, and only that sign
/// is not what the note leads to.
fn negate_ephemeral_key<V: DomainVersion>(
    output: &mut [u8; OUTPUT_LEN],
    recipient: &IncomingViewingKey,
) {
    let recipient = PreparedIncomingViewingKey::new(recipient);
    for sign in [0, 0x80] {
        output[95] ^= sign;
        let bytes = EphemeralKeyBytes(output[64..96].try_into().unwrap());
        let point = NoteEncryptionDomain::<V>::epk(&bytes).unwrap();
        let secret = NoteEncryptionDomain::<V>::ka_agree_dec(
            &recipient,
            &NoteEncryptionDomain::<V>::prepare_epk(point),
        );
        let key = NoteEncryptionDomain::<V>::kdf(secret, &bytes);
        let mut stream = ChaCha20::new_from_slices(key.as_ref(), &[0; 12]).unwrap();
        stream.seek(64);
        stream.apply_keystream(&mut output[96..]);
    }
}

/// The modulus of the Pallas base field, little-endian.
const P: [u8; 32] = [
    0x01, 0x00, 0x00, 0x00, 0xed, 0x30, 0x2d, 0x99, 0x1b, 0xf9, 0x4c, 0x09, 0xfc, 0x98, 0x46, 0x22,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x40,
];

fn tamper(stream: &mut Stream, i: usize, output: &mut [u8; OUTPUT_LEN]) {
    let at = u64::from_le_bytes(stream.bytes()) as usize;
    match i % 30 {
        // The ciphertext: a flipped bit in the diversifier, value or seed still has a valid lead byte.
        1 => output[97 + at % 51] ^= 1 << (at >> 32 & 7),
        2 => output[96] ^= 1 << (at % 8),
        // Another note's commitment, nullifier or key.
        3 => output[32..64].copy_from_slice(&stream.nullifier().to_bytes()),
        4 => output[..32].copy_from_slice(&stream.nullifier().to_bytes()),
        // An ephemeral key with the other sign, off the curve, the identity, or not canonical.
        6 => output[95] ^= 0x80,
        7 => output[64..96].copy_from_slice(&stream.nullifier().to_bytes()),
        8 => output[64..96].fill(0),
        9 => {
            output[64..96].fill(0);
            output[95] = 0x80;
        }
        10 => {
            output[64..96].copy_from_slice(&P);
            output[64] += (at % 200) as u8;
            output[95] |= (at >> 32) as u8 & 0x80;
        }
        11 => output[64..96].fill(0xff),
        _ => {}
    }
}
