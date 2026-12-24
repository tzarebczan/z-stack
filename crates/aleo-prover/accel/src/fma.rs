//! Field elements, two at a time, as 51-bit limbs held in doubles.
//!
//! `fma(a, b, C1)` rounds `a * b` to a multiple of 2^51, and `fma(a, b, C1 + C2 - hi)` recovers the exact
//! remainder, so one limb product costs two fused multiply-adds. Limbs are signed and centred, so a difference
//! of two reduced elements is a valid operand without a carry pass. The Montgomery radix is 2^(51 N).

/// The base field of BLS12-377.
pub mod fq {
    pub const N: usize = 8;
    /// The modulus with centred limbs.
    const P: [f64; N] = [
        211106232532993.0,
        147334558126241.0,
        40819375222133.0,
        500894012610525.0,
        459791804665681.0,
        -550301924683146.0,
        428746255020431.0,
        881106.0,
    ];
    /// `-1 / p mod 2^51`, centred (`3 * 2^46 - 1`).
    const Q_SHIFT: u32 = 46;
    include!("fma_arith.rs");

    /// Unpacks two 384-bit little-endian integers below 2^377 (already in Montgomery form, radix 2^408).
    #[inline(always)]
    pub fn unpack(a: &[u64; 6], b: &[u64; 6]) -> Fe {
        let mut w = [i64x2_splat(0); 6];
        let mut i = 0;
        while i < 3 {
            w[2 * i] = u64x2(a[2 * i], b[2 * i]);
            w[2 * i + 1] = u64x2(a[2 * i + 1], b[2 * i + 1]);
            i += 1;
        }
        let mut r = [f64x2_splat(0.0); N];
        let mask = i64x2_splat(MASK);
        let e = i64x2_splat(E52B);
        let mut k = 0;
        while k < N {
            let bit = k as u32 * B;
            let (wi, s) = ((bit / 64) as usize, bit % 64);
            let mut v = u64x2_shr(w[wi], s);
            if s > 13 && wi + 1 < 6 {
                v = v128_or(v, i64x2_shl(w[wi + 1], 64 - s));
            }
            r[k] = f64x2_sub(v128_or(v128_and(v, mask), e), sp(E52));
            k += 1;
        }
        norm(&Fe(r))
    }

    /// Fully reduced 384-bit integers of both lanes, still in Montgomery form.
    pub fn pack(a: &Fe) -> [[u64; 6]; 2] {
        let mut out = [[0u64; 6]; 2];
        for lane in 0..2 {
            let mut acc = [0i128; 9];
            for i in 0..N {
                let d = if lane == 0 { f64x2_extract_lane::<0>(a.0[i]) } else { f64x2_extract_lane::<1>(a.0[i]) };
                acc[i] = d as i64 as i128 + 8 * P[i] as i128;
            }
            let mut limbs = [0u64; 9];
            let mut c = 0i128;
            for i in 0..9 {
                let v = acc[i] + c;
                limbs[i] = (v & MASK as i128) as u64;
                c = v >> B;
            }
            let mut words = [0u64; 7];
            for i in 0..9 {
                let bit = i * 51;
                let (w, s) = (bit / 64, bit % 64);
                if w < 7 {
                    words[w] |= limbs[i] << s;
                    if s > 13 && w + 1 < 7 {
                        words[w + 1] |= limbs[i] >> (64 - s);
                    }
                }
            }
            out[lane] = crate::reduce(words);
        }
        out
    }
}

/// The scalar field of BLS12-377.
pub mod fr {
    pub const N: usize = 5;
    /// The modulus with centred limbs.
    const P: [f64; N] = [422212465065985.0, -41781441846974.0, 244916305701340.0, 751174112677678.0, 328437590500042.0];
    /// `-1 / p mod 2^51`, centred (`3 * 2^47 - 1`).
    const Q_SHIFT: u32 = 47;
    include!("fma_arith.rs");

    /// Unpacks two integers below 2^255.
    #[inline(always)]
    pub fn unpack(a: &[u64; 4], b: &[u64; 4]) -> Fe {
        let w = unsafe {
            let (a0, b0) = (v128_load(a.as_ptr().cast()), v128_load(b.as_ptr().cast()));
            let (a1, b1) = (v128_load(a.as_ptr().add(2).cast()), v128_load(b.as_ptr().add(2).cast()));
            [
                i64x2_shuffle::<0, 2>(a0, b0),
                i64x2_shuffle::<1, 3>(a0, b0),
                i64x2_shuffle::<0, 2>(a1, b1),
                i64x2_shuffle::<1, 3>(a1, b1),
            ]
        };
        let limb = |v: v128| f64x2_sub(v128_or(v128_and(v, i64x2_splat(MASK)), i64x2_splat(E52B)), sp(E52));
        norm(&Fe([
            limb(w[0]),
            limb(v128_or(u64x2_shr(w[0], 51), i64x2_shl(w[1], 13))),
            limb(v128_or(u64x2_shr(w[1], 38), i64x2_shl(w[2], 26))),
            limb(v128_or(u64x2_shr(w[2], 25), i64x2_shl(w[3], 39))),
            limb(u64x2_shr(w[3], 12)),
        ]))
    }

    /// Packs two elements between -p and 2p as integers below p.
    #[inline(always)]
    pub fn pack(v: &Fe, a: &mut [u64; 4], b: &mut [u64; 4]) {
        let m = i64x2_splat(MASK);
        // Limbs of v + p, then of v: whichever lies in [0, p) is the answer, or v - p if neither does.
        let whole: [v128; N] = {
            let mut r = [i64x2_splat(0); N];
            let mut i = 0;
            while i < N {
                r[i] = i64x2_sub(f64x2_add(v.0[i], sp(C2)), i64x2_splat(C2B));
                i += 1;
            }
            r
        };
        let carried = |k: i64| {
            let mut r = [i64x2_splat(0); N];
            let mut c = i64x2_splat(0);
            let mut i = 0;
            while i < N {
                let s = i64x2_add(i64x2_add(whole[i], i64x2_splat(k * P[i] as i64)), c);
                r[i] = if i < N - 1 { v128_and(s, m) } else { s };
                c = i64x2_shr(s, B);
                i += 1;
            }
            // The sign fills `c`.
            (r, i64x2_shr(r[N - 1], 63))
        };
        let (plus, _) = carried(1);
        let (same, same_negative) = carried(0);
        let (minus, minus_negative) = carried(-1);
        let mut r = [i64x2_splat(0); N];
        let mut i = 0;
        while i < N {
            let nonnegative = v128_bitselect(same[i], minus[i], minus_negative);
            r[i] = v128_bitselect(plus[i], nonnegative, same_negative);
            i += 1;
        }
        let w0 = v128_or(r[0], i64x2_shl(r[1], 51));
        let w1 = v128_or(u64x2_shr(r[1], 13), i64x2_shl(r[2], 38));
        let w2 = v128_or(u64x2_shr(r[2], 26), i64x2_shl(r[3], 25));
        let w3 = v128_or(u64x2_shr(r[3], 39), i64x2_shl(r[4], 12));
        unsafe {
            v128_store(a.as_mut_ptr().cast(), i64x2_shuffle::<0, 2>(w0, w1));
            v128_store(a.as_mut_ptr().add(2).cast(), i64x2_shuffle::<0, 2>(w2, w3));
            v128_store(b.as_mut_ptr().cast(), i64x2_shuffle::<1, 3>(w0, w1));
            v128_store(b.as_mut_ptr().add(2).cast(), i64x2_shuffle::<1, 3>(w2, w3));
        }
    }
}
