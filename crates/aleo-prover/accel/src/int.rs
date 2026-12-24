//! Field elements, two at a time, as 30-bit (`Fq`) or 29-bit (`Fr`) limbs multiplied with
//! `u64x2.extmul_{low,high}_u32x4`. Both moduli are 1 mod 2^46, so the quotient digit is a
//! negation and the lowest product of every reduction row is free.
//!
//! Vector `k` holds limbs `2k` and `2k + 1` of both elements: `[a(2k), b(2k), a(2k+1), b(2k+1)]`.

/// The base field of BLS12-377 (13 limbs of 30 bits, Montgomery radix 2^390).
pub mod fq {
    const B: u32 = 30;
    pub const N: usize = 13;
    pub const V: usize = 7;
    const P: [u32; N] = [
        1, 337838080, 8, 47665420, 155713559, 227065576, 288944623, 914145341, 154868258, 385987205, 246178736,
        293990724, 110138,
    ];
    const PADDING: i64 = 2;
    const BORROW_GUARD: i64 = 1;
    const FLUSH_MUL: bool = true;
    const CARRY_SUB: bool = true;
    include!("int_arith.rs");

    /// Brings a value below 64p, with limbs below 2^31, to [0, 2p) with limbs below 2^30.
    #[inline(always)]
    pub fn norm(a: &Fe) -> Fe {
        // Limb 12 counts 2^360, and p is a little under 110139 of those.
        let q = u64x2_shr(u64x2_extmul_low_u32x4(a.0[6], u32x4_splat(QINV)), 40);
        let q = i32x4_shuffle::<0, 2, 0, 2>(q, q);
        let m = i64x2_splat(MASK as i64);
        let mut c = i64x2_splat(0);
        let mut r = *a;
        let mut k = 0;
        while k < 6 {
            let v = i64x2_add(i64x2_sub(u64x2_extend_low_u32x4(a.0[k]), u64x2_extmul_low_u32x4(q, PV[k])), c);
            let lo = v128_and(v, m);
            c = i64x2_shr(v, B);
            let v = i64x2_add(i64x2_sub(u64x2_extend_high_u32x4(a.0[k]), u64x2_extmul_high_u32x4(q, PV[k])), c);
            let hi = v128_and(v, m);
            c = i64x2_shr(v, B);
            r.0[k] = i32x4_shuffle::<0, 2, 4, 6>(lo, hi);
            k += 1;
        }
        let v = i64x2_add(i64x2_sub(u64x2_extend_low_u32x4(a.0[6]), u64x2_extmul_low_u32x4(q, PV[6])), c);
        r.0[6] = i32x4_shuffle::<0, 2, 4, 6>(v, i64x2_splat(0));
        r
    }
    /// floor(2^40 / (p / 2^360 + 1)): the quotient estimate never exceeds the true quotient.
    const QINV: u32 = ((1u64 << 40) / (P[12] as u64 + 1)) as u32;

    #[inline(always)]
    pub fn unpack(a: &[u64; 6], b: &[u64; 6]) -> Fe {
        let limb = |k: usize| -> v128 {
            let bit = k as u32 * B;
            let (w, s) = ((bit / 64) as usize, bit % 64);
            let mut v = u64x2_shr(u64x2(a[w], b[w]), s);
            if s > 34 && w + 1 < 6 {
                v = v128_or(v, i64x2_shl(u64x2(a[w + 1], b[w + 1]), 64 - s));
            }
            v128_and(v, i64x2_splat(MASK as i64))
        };
        let mut r = [i64x2_splat(0); V];
        let mut k = 0;
        while k < 6 {
            r[k] = i32x4_shuffle::<0, 2, 4, 6>(limb(2 * k), limb(2 * k + 1));
            k += 1;
        }
        r[6] = i32x4_shuffle::<0, 2, 4, 6>(limb(12), i64x2_splat(0));
        Fe(r)
    }

    /// Converts two snarkVM Montgomery elements (radix 2^384, below p) to this kernel's radix 2^390
    /// by shifting left by 6 bits and running one reduction step instead of a full multiplication.
    #[inline(always)]
    pub fn load_mont(a: &[u64; 6], b: &[u64; 6]) -> Fe {
        let mask = i64x2_splat(MASK as i64);
        let limb = |k: usize| -> v128 {
            if k == 0 {
                return v128_and(i64x2_shl(u64x2(a[0], b[0]), 6), mask);
            }
            let bit = k as u32 * B - 6;
            let (w, s) = ((bit / 64) as usize, bit % 64);
            let mut v = u64x2_shr(u64x2(a[w], b[w]), s);
            if s > 34 && w + 1 < 6 {
                v = v128_or(v, i64x2_shl(u64x2(a[w + 1], b[w + 1]), 64 - s));
            }
            v128_and(v, mask)
        };
        let mut r = [i64x2_splat(0); V];
        let mut k = 0;
        while k < 6 {
            r[k] = i32x4_shuffle::<0, 2, 4, 6>(limb(2 * k), limb(2 * k + 1));
            k += 1;
        }
        r[6] = i32x4_shuffle::<0, 2, 4, 6>(limb(12), i64x2_splat(0));
        norm(&Fe(r))
    }

    /// Fully reduced integers of both lanes, still in Montgomery form.
    pub fn pack(a: &Fe) -> [[u64; 6]; 2] {
        let mut l = [[0u32; 4]; V];
        for k in 0..V {
            unsafe {
                v128_store(l[k].as_mut_ptr() as *mut v128, a.0[k]);
            }
        }
        core::array::from_fn(|lane| {
            let mut w = [0u64; 7];
            let mut c = 0u64;
            for i in 0..N {
                let v = l[i / 2][lane + 2 * (i % 2)] as u64 + c;
                let limb = if i < N - 1 {
                    c = v >> B;
                    v & MASK as u64
                } else {
                    v
                };
                let bit = i * 30;
                w[bit / 64] |= limb << (bit % 64);
                if bit % 64 > 34 || (i == N - 1 && (limb >> (64 - bit % 64)) != 0) {
                    w[bit / 64 + 1] |= limb >> (64 - bit % 64);
                }
            }
            crate::reduce(w)
        })
    }
}

/// The scalar field of BLS12-377 (9 limbs of 29 bits, Montgomery radix 2^261).
pub mod fr {
    const B: u32 = 29;
    pub const N: usize = 9;
    pub const V: usize = 5;
    const P: [u32; N] = [1, 277610496, 66, 351141280, 452990362, 110046747, 358187729, 198395284, 1223525];
    const PADDING: i64 = 8;
    const BORROW_GUARD: i64 = 2;
    const FLUSH_MUL: bool = false;
    const CARRY_SUB: bool = false;
    include!("int_arith.rs");

    /// Brings a value below 16p, with limbs below 2^32, to [0, 2p) with limbs below 2^29.
    #[inline(always)]
    pub fn norm(a: &Fe) -> Fe {
        // Limb 8 counts 2^232, and p is a little under 1223526 of those.
        let q = u64x2_shr(u64x2_extmul_low_u32x4(a.0[4], u32x4_splat(QINV)), 40);
        let q = i32x4_shuffle::<0, 2, 0, 2>(q, q);
        let m = i64x2_splat(MASK as i64);
        let mut c = i64x2_splat(0);
        let mut r = *a;
        let mut k = 0;
        while k < 4 {
            let v = i64x2_add(i64x2_sub(u64x2_extend_low_u32x4(a.0[k]), u64x2_extmul_low_u32x4(q, PV[k])), c);
            let lo = v128_and(v, m);
            c = i64x2_shr(v, B);
            let v = i64x2_add(i64x2_sub(u64x2_extend_high_u32x4(a.0[k]), u64x2_extmul_high_u32x4(q, PV[k])), c);
            let hi = v128_and(v, m);
            c = i64x2_shr(v, B);
            r.0[k] = i32x4_shuffle::<0, 2, 4, 6>(lo, hi);
            k += 1;
        }
        let v = i64x2_add(i64x2_sub(u64x2_extend_low_u32x4(a.0[4]), u64x2_extmul_low_u32x4(q, PV[4])), c);
        r.0[4] = i32x4_shuffle::<0, 2, 4, 6>(v, i64x2_splat(0));
        r
    }
    /// floor(2^40 / (p / 2^232 + 1)): the quotient estimate never exceeds the true quotient.
    const QINV: u32 = ((1u64 << 40) / (P[8] as u64 + 1)) as u32;

    /// Unpacks two integers below 2^256.
    #[inline(always)]
    pub fn unpack(a: &[u64; 4], b: &[u64; 4]) -> Fe {
        let limb = |k: usize| -> v128 {
            let bit = k as u32 * B;
            let (w, s) = ((bit / 64) as usize, bit % 64);
            let mut v = u64x2_shr(u64x2(a[w], b[w]), s);
            if s > 35 && w + 1 < 4 {
                v = v128_or(v, i64x2_shl(u64x2(a[w + 1], b[w + 1]), 64 - s));
            }
            v128_and(v, i64x2_splat(MASK as i64))
        };
        let mut r = [i64x2_splat(0); V];
        let mut k = 0;
        while k < 4 {
            r[k] = i32x4_shuffle::<0, 2, 4, 6>(limb(2 * k), limb(2 * k + 1));
            k += 1;
        }
        r[4] = i32x4_shuffle::<0, 2, 4, 6>(limb(8), i64x2_splat(0));
        Fe(r)
    }

    /// Packs two elements below 2p, with limbs below 2^29, as integers below p.
    #[inline(always)]
    pub fn pack(v: &Fe, a: &mut [u64; 4], b: &mut [u64; 4]) {
        let m = i64x2_splat(MASK as i64);
        let limb = |v: &[v128; V], k: usize| {
            if k % 2 == 0 { u64x2_extend_low_u32x4(v[k / 2]) } else { u64x2_extend_high_u32x4(v[k / 2]) }
        };
        let mut less = [i64x2_splat(0); N];
        let mut c = i64x2_splat(0);
        let mut k = 0;
        while k < N {
            let s = i64x2_add(i64x2_sub(limb(&v.0, k), i64x2_splat(P[k] as i64)), c);
            less[k] = v128_and(s, m);
            c = i64x2_shr(s, B);
            k += 1;
        }
        // `c` is all ones where the value was below p.
        let l = |k: usize| v128_bitselect(limb(&v.0, k), less[k], c);
        let or = |a, b| v128_or(a, b);
        let w0 = or(or(l(0), i64x2_shl(l(1), 29)), i64x2_shl(l(2), 58));
        let w1 = or(or(u64x2_shr(l(2), 6), i64x2_shl(l(3), 23)), i64x2_shl(l(4), 52));
        let w2 = or(or(u64x2_shr(l(4), 12), i64x2_shl(l(5), 17)), i64x2_shl(l(6), 46));
        let w3 = or(or(u64x2_shr(l(6), 18), i64x2_shl(l(7), 11)), i64x2_shl(l(8), 40));
        unsafe {
            v128_store(a.as_mut_ptr().cast(), i64x2_shuffle::<0, 2>(w0, w1));
            v128_store(a.as_mut_ptr().add(2).cast(), i64x2_shuffle::<0, 2>(w2, w3));
            v128_store(b.as_mut_ptr().cast(), i64x2_shuffle::<1, 3>(w0, w1));
            v128_store(b.as_mut_ptr().add(2).cast(), i64x2_shuffle::<1, 3>(w2, w3));
        }
    }
}
