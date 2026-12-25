// Copyright (c) 2026 the z-stack contributors.
// SPDX-License-Identifier: Apache-2.0

//! Montgomery multiplication and squaring for `wasm32`, after the backend in `vendor/zakura`.
//!
//! WebAssembly has no 64x64->128 multiply, so each `mac` of the portable code costs a call or four multiplies, and
//! its carries cost comparisons. This backend works on 29-bit limbs: a limb product fits in 58 bits, so a `u64` column
//! collects all of its products without a carry, and each product is one `i64.mul` and one `i64.add`.
//!
//! The representation does not change. The quotient digits add up to 256 or 384 bits, so a result equals the portable
//! one limb for limb. The modulus may be any odd number below 2^255 or 2^383; one that is 1 mod 2^29, like both of
//! BLS12-377's, saves the multiplication that finds a quotient digit.

const M29: u64 = (1 << 29) - 1;

macro_rules! montgomery {
    ($name:ident, $words:literal, $limbs:literal) => {
        pub(crate) mod $name {
            use super::M29;

            /// Bits in the last quotient digit; the others have 29.
            const LAST: usize = 64 * $words - 29 * ($limbs - 1);

            #[inline(always)]
            const fn split(x: &[u64; $words]) -> [u64; $limbs] {
                let mut r = [0; $limbs];
                let mut i = 0;
                while i < $limbs {
                    let (word, shift) = (29 * i / 64, 29 * i % 64);
                    r[i] = x[word] >> shift;
                    if shift > 35 && word + 1 < $words {
                        r[i] |= x[word + 1] << (64 - shift);
                    }
                    r[i] &= M29;
                    i += 1;
                }
                r
            }

            /// Returns `x * y / 2^(64 * WORDS) mod p`, for `y < p` and any `x`.
            #[inline(always)]
            pub(crate) const fn mul(
                x: &[u64; $words],
                y: &[u64; $words],
                p: &[u64; $words],
                inv: u64,
            ) -> [u64; $words] {
                let (a, b) = (split(x), split(y));
                let mut t = [0u64; 2 * $limbs];
                let mut i = 0;
                while i < $limbs {
                    let mut j = 0;
                    while j < $limbs {
                        t[i + j] += a[i] * b[j];
                        j += 1;
                    }
                    i += 1;
                }
                reduce(t, p, inv)
            }

            /// Returns `x / 2^(64 * WORDS) mod p`, skipping the zero product terms of `mul(x, 1)`.
            #[allow(dead_code)]
            #[inline(always)]
            pub(crate) const fn reduce_one(
                x: &[u64; $words],
                p: &[u64; $words],
                inv: u64,
            ) -> [u64; $words] {
                let a = split(x);
                let mut t = [0u64; 2 * $limbs];
                let mut i = 0;
                while i < $limbs {
                    t[i] = a[i];
                    i += 1;
                }
                reduce(t, p, inv)
            }

            /// Returns `x * x / 2^(64 * WORDS) mod p`, for `x < p`.
            #[inline(always)]
            pub(crate) const fn square(x: &[u64; $words], p: &[u64; $words], inv: u64) -> [u64; $words] {
                let a = split(x);
                let mut t = [0u64; 2 * $limbs];
                let mut i = 0;
                while i < $limbs {
                    t[2 * i] += a[i] * a[i];
                    let double = a[i] << 1;
                    let mut j = i + 1;
                    while j < $limbs {
                        t[i + j] += double * a[j];
                        j += 1;
                    }
                    i += 1;
                }
                reduce(t, p, inv)
            }

            /// Reduces the columns of a product. A column holds at most `LIMBS` products from the caller, as many
            /// here, and a carry: below 2^63 even for fourteen limbs.
            #[inline(always)]
            const fn reduce(mut t: [u64; 2 * $limbs], p: &[u64; $words], inv: u64) -> [u64; $words] {
                let q = split(p);
                let mut k = 0;
                while k < $limbs {
                    let mask = if k + 1 < $limbs { M29 } else { (1 << LAST) - 1 };
                    let m = if q[0] == 1 {
                        t[k].wrapping_neg() & mask
                    } else {
                        (t[k] & M29).wrapping_mul(inv & M29) & mask
                    };
                    t[k] += m * q[0];
                    let mut j = 1;
                    while j < $limbs {
                        t[k + j] += m * q[j];
                        j += 1;
                    }
                    if k + 1 < $limbs {
                        t[k + 1] += t[k] >> 29;
                    }
                    k += 1;
                }

                // The low LAST bits of column LIMBS - 1 are zero now. Carry, then drop them while repacking.
                let mut i = $limbs - 1;
                while i < 2 * $limbs - 1 {
                    t[i + 1] += t[i] >> 29;
                    t[i] &= M29;
                    i += 1;
                }
                let mut r = [0u64; $words];
                r[0] = t[$limbs - 1] >> LAST;
                let mut i = 1;
                while i <= $limbs {
                    let bit = 29 * i - LAST;
                    let (word, shift) = (bit / 64, bit % 64);
                    if word < $words {
                        r[word] |= t[$limbs - 1 + i] << shift;
                        if shift > 35 && word + 1 < $words {
                            r[word + 1] |= t[$limbs - 1 + i] >> (64 - shift);
                        }
                    }
                    i += 1;
                }

                // The value is below 2p.
                let mut d = [0u64; $words];
                let mut borrow = false;
                let mut i = 0;
                while i < $words {
                    let (v, b0) = r[i].overflowing_sub(p[i]);
                    let (v, b1) = v.overflowing_sub(borrow as u64);
                    d[i] = v;
                    borrow = b0 | b1;
                    i += 1;
                }
                let keep = 0u64.wrapping_sub(borrow as u64);
                let mut i = 0;
                while i < $words {
                    r[i] = (r[i] & keep) | (d[i] & !keep);
                    i += 1;
                }
                r
            }
        }
    };
}
montgomery!(fp256, 4, 9);
montgomery!(fp384, 6, 14);

#[cfg(test)]
mod tests {
    //! These run on every target, against textbook arithmetic.

    use rand::{RngExt, SeedableRng, rngs::StdRng};

    fn less(a: &[u64], b: &[u64]) -> bool {
        a.iter().rev().lt(b.iter().rev())
    }

    /// `x * y / 2^(64 n) mod p`, one word at a time.
    fn reference(x: &[u64], y: &[u64], p: &[u64], inv: u64) -> Vec<u64> {
        let n = p.len();
        let mut t = vec![0u64; n + 2];
        let add = |t: &mut Vec<u64>, by: u64, v: &[u64]| {
            let mut carry = 0u128;
            for j in 0..n + 2 {
                let sum = t[j] as u128 + by as u128 * *v.get(j).unwrap_or(&0) as u128 + carry;
                t[j] = sum as u64;
                carry = sum >> 64;
            }
            assert_eq!(carry, 0);
        };
        for &word in x {
            add(&mut t, word, y);
            let m = t[0].wrapping_mul(inv);
            add(&mut t, m, p);
            assert_eq!(t.remove(0), 0);
            t.push(0);
        }
        let mut p = p.to_vec();
        p.extend([0, 0]);
        if !less(&t, &p) {
            let mut borrow = false;
            for (t, p) in t.iter_mut().zip(p) {
                let (v, b0) = t.overflowing_sub(p);
                let (v, b1) = v.overflowing_sub(borrow as u64);
                (*t, borrow) = (v, b0 | b1);
            }
        }
        t.truncate(n);
        t
    }

    macro_rules! check {
        ($module:ident, $words:literal, $p:expr) => {{
            const WORDS: usize = $words;
            let p: [u64; WORDS] = $p;
            let mut inv = 1u64;
            for _ in 0..6 {
                inv = inv.wrapping_mul(2u64.wrapping_sub(p[0].wrapping_mul(inv)));
            }
            let inv = inv.wrapping_neg();

            let mut rng = StdRng::seed_from_u64(1);
            let mut last = p;
            last[0] -= 1;
            let mut values = vec![[0; WORDS], core::array::from_fn(|i| (i == 0) as u64), last];
            while values.len() < 100 {
                let mut v: [u64; WORDS] = core::array::from_fn(|_| rng.random());
                v[WORDS - 1] >>= p[WORDS - 1].leading_zeros();
                if less(&v, &p) {
                    values.push(v);
                }
            }
            for x in &values {
                for y in &values {
                    assert_eq!(super::$module::mul(x, y, &p, inv).to_vec(), reference(x, y, &p, inv));
                }
                assert_eq!(super::$module::square(x, &p, inv).to_vec(), reference(x, x, &p, inv));
                // The left operand may be unreduced.
                let any = core::array::from_fn(|_| rng.random());
                assert_eq!(super::$module::mul(&any, x, &p, inv).to_vec(), reference(&any, x, &p, inv));
                assert_eq!(
                    super::$module::mul(&[u64::MAX; WORDS], x, &p, inv).to_vec(),
                    reference(&[u64::MAX; WORDS], x, &p, inv)
                );
            }
        }};
    }

    #[test]
    fn matches_textbook_arithmetic() {
        // The scalar and the base field of BLS12-377, and the scalar field of Edwards BLS12.
        check!(fp256, 4, [0x0a11800000000001, 0x59aa76fed0000001, 0x60b44d1e5c37b001, 0x12ab655e9a2ca556]);
        check!(
            fp384,
            6,
            [
                0x8508c00000000001,
                0x170b5d4430000000,
                0x1ef3622fba094800,
                0x1a22d9f300f5138f,
                0xc63b05c06ca1493b,
                0x01ae3a4617c510ea
            ]
        );
        check!(fp256, 4, [0xb95aee9ac33fd9ff, 0x5293a3afc43c8afe, 0x982d1347970dec00, 0x04aad957a68b2955]);
    }
}
