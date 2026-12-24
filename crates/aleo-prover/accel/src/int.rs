//! Field elements, two at a time, as 28-bit limbs multiplied with
//! `i64x2.extmul_{low,high}_i32x4`. The Montgomery radix is 2^(28 N). Both moduli are
//! 1 mod 2^46, so the quotient digit is a
//! negation and the lowest product of every reduction row is free.
//!
//! Vector `k` holds limbs `2k` and `2k + 1` of both elements: `[a(2k), b(2k), a(2k+1), b(2k+1)]`.

/// The base field of BLS12-377.
pub mod fq {
    pub const N: usize = 14;
    const P: [u32; N] = [
        1, 9175040, 133, 97796864, 134223627, 50045076, 253686626, 1003832, 170056179, 169120689, 184926316, 17738851,
        172365765, 6883,
    ];
    const PADDING: i64 = 4;
    include!("int_arith.rs");

    /// Brings a value below 64p, with limbs below 2^32, to [0, 2p) with limbs below 2^28.
    #[inline(always)]
    pub fn norm(a: &Fe) -> Fe {
        // Limb 13 counts 2^364, and p is a little under 6886 of those. The limb below it can add at most 16.
        let q = u64x2_shr(u64x2_extmul_high_u32x4(a.0[6], u32x4_splat(QINV)), 40);
        let q = i32x4_shuffle::<0, 2, 0, 2>(q, q);
        let m = i64x2_splat(MASK as i64);
        let mut c = i64x2_splat(0);
        let mut r = *a;
        let mut k = 0;
        while k < 7 {
            let v = i64x2_add(i64x2_sub(u64x2_extend_low_u32x4(a.0[k]), u64x2_extmul_low_u32x4(q, PV[k])), c);
            let lo = v128_and(v, m);
            c = i64x2_shr(v, B);
            let v = i64x2_add(i64x2_sub(u64x2_extend_high_u32x4(a.0[k]), u64x2_extmul_high_u32x4(q, PV[k])), c);
            let hi = if k < 6 { v128_and(v, m) } else { v };
            c = i64x2_shr(v, B);
            r.0[k] = i32x4_shuffle::<0, 2, 4, 6>(lo, hi);
            k += 1;
        }
        r
    }
    /// floor(2^40 / (p / 2^364 + 1)): the quotient estimate never exceeds the true quotient.
    const QINV: u32 = ((1u64 << 40) / (P[13] as u64 + 1)) as u32;

    #[inline(always)]
    pub fn unpack(a: &[u64; 6], b: &[u64; 6]) -> Fe {
        let limb = |k: usize| -> v128 {
            let bit = k as u32 * B;
            let (w, s) = ((bit / 64) as usize, bit % 64);
            let mut v = u64x2_shr(u64x2(a[w], b[w]), s);
            if s > 36 && w + 1 < 6 {
                v = v128_or(v, i64x2_shl(u64x2(a[w + 1], b[w + 1]), 64 - s));
            }
            v128_and(v, i64x2_splat(MASK as i64))
        };
        let mut r = [i64x2_splat(0); 7];
        let mut k = 0;
        while k < 7 {
            r[k] = i32x4_shuffle::<0, 2, 4, 6>(limb(2 * k), limb(2 * k + 1));
            k += 1;
        }
        Fe(r)
    }

    /// Fully reduced integers of both lanes, still in Montgomery form.
    pub fn pack(a: &Fe) -> [[u64; 6]; 2] {
        let mut l = [[0u32; 4]; 7];
        for k in 0..7 {
            unsafe {
                v128_store(l[k].as_mut_ptr() as *mut v128, a.0[k]);
            }
        }
        core::array::from_fn(|lane| {
            let mut w = [0u64; 7];
            let mut c = 0u64;
            for i in 0..14 {
                let v = l[i / 2][lane + 2 * (i % 2)] as u64 + c;
                let limb = if i < 13 {
                    c = v >> B;
                    v & MASK as u64
                } else {
                    v
                };
                let bit = i * 28;
                w[bit / 64] |= limb << (bit % 64);
                if bit % 64 > 32 {
                    w[bit / 64 + 1] |= limb >> (64 - bit % 64);
                }
            }
            crate::reduce(w)
        })
    }
}

/// The scalar field of BLS12-377.
pub mod fr {
    pub const N: usize = 10;
    const P: [u32; N] = [1, 18350080, 266, 124775680, 88490, 31835003, 107000909, 161663573, 44787038, 1];
    const PADDING: i64 = 8;
    include!("int_arith.rs");

    /// Brings a value below 16p, with limbs below 2^32, to [0, 2p) with limbs below 2^28.
    #[inline(always)]
    pub fn norm(a: &Fe) -> Fe {
        // The top limb alone counts multiples of 2^252, too coarse for p of 1.17 * 2^252, so twelve bits of the next
        // limb join it.
        let top = u64x2_extend_high_u32x4(a.0[4]);
        let next = u64x2_shr(u64x2_extend_low_u32x4(a.0[4]), 16);
        let q = u64x2_shr(u64x2_extmul_low_u32x4(even(i64x2_add(i64x2_shl(top, 12), next)), u32x4_splat(QINV)), 32);
        let q = even(q);
        let m = i64x2_splat(MASK as i64);
        let mut c = i64x2_splat(0);
        let mut r = *a;
        let mut k = 0;
        while k < N / 2 {
            let v = i64x2_add(i64x2_sub(u64x2_extend_low_u32x4(a.0[k]), u64x2_extmul_low_u32x4(q, PV[k])), c);
            let lo = v128_and(v, m);
            c = i64x2_shr(v, B);
            let v = i64x2_add(i64x2_sub(u64x2_extend_high_u32x4(a.0[k]), u64x2_extmul_high_u32x4(q, PV[k])), c);
            let hi = if k < N / 2 - 1 { v128_and(v, m) } else { v };
            c = i64x2_shr(v, B);
            r.0[k] = i32x4_shuffle::<0, 2, 4, 6>(lo, hi);
            k += 1;
        }
        r
    }
    /// floor(2^32 / (p / 2^240 + 1)): the quotient estimate never exceeds the true quotient.
    const QINV: u32 = ((1u64 << 32) / ((((P[9] as u64) << 28 | P[8] as u64) >> 16) + 1)) as u32;

    /// The low halves of both 64-bit lanes, twice.
    #[inline(always)]
    fn even(v: v128) -> v128 {
        i32x4_shuffle::<0, 2, 0, 2>(v, v)
    }

    /// Unpacks two integers below 2^256.
    #[inline(always)]
    pub fn unpack(a: &[u64; 4], b: &[u64; 4]) -> Fe {
        let limb = |k: usize| -> v128 {
            let bit = k as u32 * B;
            let (w, s) = ((bit / 64) as usize, bit % 64);
            let mut v = u64x2_shr(u64x2(a[w], b[w]), s);
            if s > 36 && w + 1 < 4 {
                v = v128_or(v, i64x2_shl(u64x2(a[w + 1], b[w + 1]), 64 - s));
            }
            v128_and(v, i64x2_splat(MASK as i64))
        };
        let mut r = [i64x2_splat(0); N / 2];
        let mut k = 0;
        while k < N / 2 {
            r[k] = i32x4_shuffle::<0, 2, 4, 6>(limb(2 * k), limb(2 * k + 1));
            k += 1;
        }
        Fe(r)
    }

    /// Packs two elements below 2p, with limbs below 2^28, as integers below p.
    #[inline(always)]
    pub fn pack(v: &Fe, a: &mut [u64; 4], b: &mut [u64; 4]) {
        let m = i64x2_splat(MASK as i64);
        let limb = |v: &[v128; N / 2], k: usize| {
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
        let w0 = or(or(l(0), i64x2_shl(l(1), 28)), i64x2_shl(l(2), 56));
        let w1 = or(or(u64x2_shr(l(2), 8), i64x2_shl(l(3), 20)), i64x2_shl(l(4), 48));
        let w2 = or(or(u64x2_shr(l(4), 16), i64x2_shl(l(5), 12)), i64x2_shl(l(6), 40));
        let w3 = or(or(u64x2_shr(l(6), 24), i64x2_shl(l(7), 4)), or(i64x2_shl(l(8), 32), i64x2_shl(l(9), 60)));
        unsafe {
            v128_store(a.as_mut_ptr().cast(), i64x2_shuffle::<0, 2>(w0, w1));
            v128_store(a.as_mut_ptr().add(2).cast(), i64x2_shuffle::<0, 2>(w2, w3));
            v128_store(b.as_mut_ptr().cast(), i64x2_shuffle::<1, 3>(w0, w1));
            v128_store(b.as_mut_ptr().add(2).cast(), i64x2_shuffle::<1, 3>(w2, w3));
        }
    }
}
