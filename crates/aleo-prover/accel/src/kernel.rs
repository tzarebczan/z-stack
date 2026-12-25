//! The two field kernels behind one interface.
use core::arch::wasm32::*;

/// Two BLS12-377 base field elements at a time.
///
/// `mul` and `sqr` return reduced elements. A `sub` of two reduced elements may be one operand of `mul` if the other
/// is reduced; anything stored goes through `norm` first.
pub trait Kernel: Copy + Send + Sync + 'static {
    type V: Copy;
    const CHOICE: crate::Choice;
    const FROM: [u64; 6];
    const TO: [u64; 6];
    const ONE: [u64; 6];
    fn mul(a: &Self::V, b: &Self::V) -> Self::V;
    fn sqr(a: &Self::V) -> Self::V;
    fn sub(a: &Self::V, b: &Self::V) -> Self::V;
    /// Changes the sign of a reduced element in the lanes that ask for it. The result is reduced.
    fn negate(a: &Self::V, first: bool, second: bool) -> Self::V;
    fn norm(a: &Self::V) -> Self::V;
    fn unpack(a: &[u64; 6], b: &[u64; 6]) -> Self::V;
    /// Converts two snarkVM Montgomery elements (radix 2^384) into this kernel's Montgomery form.
    #[inline(always)]
    fn load_mont(a: &[u64; 6], b: &[u64; 6]) -> Self::V {
        Self::mul(&Self::unpack(a, b), &Self::unpack(&Self::FROM, &Self::FROM))
    }
    fn pack(a: &Self::V) -> [[u64; 6]; 2];
    #[inline(always)]
    fn pack_mont(a: &Self::V) -> [[u64; 6]; 2] {
        Self::pack(&Self::mul(a, &Self::unpack(&Self::TO, &Self::TO)))
    }
    fn load(a: &[u64; 8], b: &[u64; 8]) -> Self::V;
    fn store(v: &Self::V, a: &mut [u64; 8], b: &mut [u64; 8]);
}

#[cfg(target_feature = "relaxed-simd")]
#[derive(Clone, Copy)]
pub struct Fma;
#[cfg(target_feature = "relaxed-simd")]
impl Kernel for Fma {
    type V = crate::fma::fq::Fe;
    const CHOICE: crate::Choice = crate::Choice::Fma;
    const FROM: [u64; 6] = crate::FMA_FROM;
    const TO: [u64; 6] = crate::FMA_TO;
    const ONE: [u64; 6] = crate::FMA_ONE;
    #[inline(always)]
    fn mul(a: &Self::V, b: &Self::V) -> Self::V {
        crate::fma::fq::mul(a, b)
    }
    #[inline(always)]
    fn sqr(a: &Self::V) -> Self::V {
        crate::fma::fq::sqr(a)
    }
    #[inline(always)]
    fn sub(a: &Self::V, b: &Self::V) -> Self::V {
        crate::fma::fq::sub(a, b)
    }
    #[inline(always)]
    fn negate(a: &Self::V, first: bool, second: bool) -> Self::V {
        // Limbs are signed.
        let signs = u64x2((first as u64) << 63, (second as u64) << 63);
        crate::fma::fq::Fe(a.0.map(|limb| v128_xor(limb, signs)))
    }
    #[inline(always)]
    fn norm(a: &Self::V) -> Self::V {
        crate::fma::fq::norm(a)
    }
    #[inline(always)]
    fn unpack(a: &[u64; 6], b: &[u64; 6]) -> Self::V {
        crate::fma::fq::unpack(a, b)
    }
    #[inline(always)]
    fn load_mont(a: &[u64; 6], b: &[u64; 6]) -> Self::V {
        crate::fma::fq::load_mont(a, b)
    }
    fn pack(a: &Self::V) -> [[u64; 6]; 2] {
        crate::fma::fq::pack(a)
    }
    #[inline(always)]
    fn load(a: &[u64; 8], b: &[u64; 8]) -> Self::V {
        let mut r = [i64x2_splat(0); 8];
        let mut i = 0;
        while i < 4 {
            let (x, y) = unsafe {
                (v128_load(a.as_ptr().add(2 * i) as *const v128), v128_load(b.as_ptr().add(2 * i) as *const v128))
            };
            r[2 * i] = i64x2_shuffle::<0, 2>(x, y);
            r[2 * i + 1] = i64x2_shuffle::<1, 3>(x, y);
            i += 1;
        }
        crate::fma::fq::Fe(r)
    }
    #[inline(always)]
    fn store(v: &Self::V, a: &mut [u64; 8], b: &mut [u64; 8]) {
        let mut i = 0;
        while i < 4 {
            let (x, y) = (v.0[2 * i], v.0[2 * i + 1]);
            unsafe {
                v128_store(a.as_mut_ptr().add(2 * i) as *mut v128, i64x2_shuffle::<0, 2>(x, y));
                v128_store(b.as_mut_ptr().add(2 * i) as *mut v128, i64x2_shuffle::<1, 3>(x, y));
            }
            i += 1;
        }
    }
}

#[derive(Clone, Copy)]
pub struct Int;
impl Kernel for Int {
    type V = crate::int::fq::Fe;
    const CHOICE: crate::Choice = crate::Choice::Int;
    const FROM: [u64; 6] = crate::INT_FROM;
    const TO: [u64; 6] = crate::INT_TO;
    const ONE: [u64; 6] = crate::INT_ONE;
    #[inline(always)]
    fn mul(a: &Self::V, b: &Self::V) -> Self::V {
        crate::int::fq::mul(a, b)
    }
    #[inline(always)]
    fn sqr(a: &Self::V) -> Self::V {
        crate::int::fq::sqr(a)
    }
    #[inline(always)]
    fn sub(a: &Self::V, b: &Self::V) -> Self::V {
        crate::int::fq::sub(a, b)
    }
    #[inline(always)]
    fn negate(a: &Self::V, first: bool, second: bool) -> Self::V {
        if !first && !second {
            return *a;
        }
        use crate::int::fq::{Fe, norm, sub};
        let negative = norm(&sub(&Fe([i64x2_splat(0); 7]), a));
        // Each half of a vector holds a limb of the first lane and one of the second.
        let lanes = u64x2_splat((first as u64 * 0xffff_ffff) | (second as u64 * 0xffff_ffff) << 32);
        Fe(core::array::from_fn(|k| v128_bitselect(negative.0[k], a.0[k], lanes)))
    }
    #[inline(always)]
    fn norm(a: &Self::V) -> Self::V {
        crate::int::fq::norm(a)
    }
    #[inline(always)]
    fn unpack(a: &[u64; 6], b: &[u64; 6]) -> Self::V {
        crate::int::fq::unpack(a, b)
    }
    #[inline(always)]
    fn load_mont(a: &[u64; 6], b: &[u64; 6]) -> Self::V {
        crate::int::fq::load_mont(a, b)
    }
    fn pack(a: &Self::V) -> [[u64; 6]; 2] {
        crate::int::fq::pack(a)
    }
    #[inline(always)]
    fn load(a: &[u64; 8], b: &[u64; 8]) -> Self::V {
        let mut r = [i64x2_splat(0); 8];
        let mut i = 0;
        while i < 4 {
            let (x, y) = unsafe {
                (v128_load(a.as_ptr().add(2 * i) as *const v128), v128_load(b.as_ptr().add(2 * i) as *const v128))
            };
            r[2 * i] = i32x4_shuffle::<0, 4, 1, 5>(x, y);
            r[2 * i + 1] = i32x4_shuffle::<2, 6, 3, 7>(x, y);
            i += 1;
        }
        crate::int::fq::Fe([r[0], r[1], r[2], r[3], r[4], r[5], r[6]])
    }
    #[inline(always)]
    fn store(v: &Self::V, a: &mut [u64; 8], b: &mut [u64; 8]) {
        let mut i = 0;
        while i < 4 {
            let x = v.0[2 * i];
            let y = if i < 3 { v.0[2 * i + 1] } else { i64x2_splat(0) };
            unsafe {
                v128_store(a.as_mut_ptr().add(2 * i) as *mut v128, i32x4_shuffle::<0, 2, 4, 6>(x, y));
                v128_store(b.as_mut_ptr().add(2 * i) as *mut v128, i32x4_shuffle::<1, 3, 5, 7>(x, y));
            }
            i += 1;
        }
    }
}

/// Two scalar field elements at a time.
///
/// `mul` and `norm` return reduced elements. The first operand of `mul`, and the operand of `norm`, may be sums or
/// differences of up to four reduced elements; the second operand of `mul` is reduced.
pub trait FrKernel: Copy + Send + Sync + Sized + 'static {
    type V: Copy + Send + Sync;
    /// One element, in the kernel's Montgomery form.
    type Twiddle: Copy + Send + Sync;
    /// The kernel's Montgomery radix modulo p.
    const RADIX: [u64; 4];
    fn add(a: &Self::V, b: &Self::V) -> Self::V;
    fn sub(a: &Self::V, b: &Self::V) -> Self::V;
    fn mul(a: &Self::V, b: &Self::V) -> Self::V;
    fn norm(a: &Self::V) -> Self::V;
    fn unpack(a: &[u64; 4], b: &[u64; 4]) -> Self::V;
    fn pack(v: &Self::V, a: &mut [u64; 4], b: &mut [u64; 4]);
    fn twiddle(a: &[u64; 4]) -> Self::Twiddle;
    fn splat(a: &Self::Twiddle) -> Self::V;
    fn pair(a: &Self::Twiddle, b: &Self::Twiddle) -> Self::V;
    /// The first lanes of both, then the second lanes.
    fn transpose(a: &Self::V, b: &Self::V) -> (Self::V, Self::V);
    /// The first lane of `a` and the second of `b`.
    fn blend(a: &Self::V, b: &Self::V) -> Self::V;
    fn tables() -> &'static crate::ntt::Tables<Self>;
    fn work_pool() -> &'static std::sync::Mutex<Option<Vec<Self::V>>>;
}

#[cfg(target_feature = "relaxed-simd")]
impl FrKernel for Fma {
    type V = crate::fma::fr::Fe;
    type Twiddle = [f64; 5];
    const RADIX: [u64; 4] = [14093733558879256570, 16573587507929677817, 13530556323685588983, 1151689812725735417];
    #[inline(always)]
    fn add(a: &Self::V, b: &Self::V) -> Self::V {
        crate::fma::fr::add(a, b)
    }
    #[inline(always)]
    fn sub(a: &Self::V, b: &Self::V) -> Self::V {
        crate::fma::fr::sub(a, b)
    }
    #[inline(always)]
    fn mul(a: &Self::V, b: &Self::V) -> Self::V {
        crate::fma::fr::mul(a, b)
    }
    #[inline(always)]
    fn norm(a: &Self::V) -> Self::V {
        crate::fma::fr::norm(a)
    }
    #[inline(always)]
    fn unpack(a: &[u64; 4], b: &[u64; 4]) -> Self::V {
        crate::fma::fr::unpack(a, b)
    }
    #[inline(always)]
    fn pack(v: &Self::V, a: &mut [u64; 4], b: &mut [u64; 4]) {
        crate::fma::fr::pack(v, a, b)
    }
    #[inline(always)]
    fn twiddle(a: &[u64; 4]) -> [f64; 5] {
        let v = crate::fma::fr::unpack(a, a);
        core::array::from_fn(|i| f64x2_extract_lane::<0>(v.0[i]))
    }
    #[inline(always)]
    fn splat(a: &[f64; 5]) -> Self::V {
        crate::fma::fr::Fe([
            f64x2_splat(a[0]),
            f64x2_splat(a[1]),
            f64x2_splat(a[2]),
            f64x2_splat(a[3]),
            f64x2_splat(a[4]),
        ])
    }
    #[inline(always)]
    fn pair(a: &[f64; 5], b: &[f64; 5]) -> Self::V {
        crate::fma::fr::Fe([
            f64x2(a[0], b[0]),
            f64x2(a[1], b[1]),
            f64x2(a[2], b[2]),
            f64x2(a[3], b[3]),
            f64x2(a[4], b[4]),
        ])
    }
    #[inline(always)]
    fn transpose(a: &Self::V, b: &Self::V) -> (Self::V, Self::V) {
        let (mut x, mut y) = (*a, *b);
        let mut i = 0;
        while i < 5 {
            x.0[i] = i64x2_shuffle::<0, 2>(a.0[i], b.0[i]);
            y.0[i] = i64x2_shuffle::<1, 3>(a.0[i], b.0[i]);
            i += 1;
        }
        (x, y)
    }
    #[inline(always)]
    fn blend(a: &Self::V, b: &Self::V) -> Self::V {
        crate::fma::fr::Fe(core::array::from_fn(|i| i64x2_shuffle::<0, 3>(a.0[i], b.0[i])))
    }
    fn tables() -> &'static crate::ntt::Tables<Self> {
        static TABLES: crate::ntt::Tables<Fma> = std::sync::RwLock::new(Vec::new());
        &TABLES
    }
    fn work_pool() -> &'static std::sync::Mutex<Option<Vec<Self::V>>> {
        static POOL: std::sync::Mutex<Option<Vec<crate::fma::fr::Fe>>> = std::sync::Mutex::new(None);
        &POOL
    }
}

impl FrKernel for Int {
    type V = crate::int::fr::Fe;
    /// Pairs of limbs.
    type Twiddle = [u64; 5];
    const RADIX: [u64; 4] = [14271625744160390730, 10833523287745625656, 10053175722441760176, 1063007997285703222];
    #[inline(always)]
    fn add(a: &Self::V, b: &Self::V) -> Self::V {
        crate::int::fr::add(a, b)
    }
    #[inline(always)]
    fn sub(a: &Self::V, b: &Self::V) -> Self::V {
        crate::int::fr::sub(a, b)
    }
    #[inline(always)]
    fn mul(a: &Self::V, b: &Self::V) -> Self::V {
        crate::int::fr::mul(a, b)
    }
    #[inline(always)]
    fn norm(a: &Self::V) -> Self::V {
        crate::int::fr::norm(a)
    }
    #[inline(always)]
    fn unpack(a: &[u64; 4], b: &[u64; 4]) -> Self::V {
        crate::int::fr::unpack(a, b)
    }
    #[inline(always)]
    fn pack(v: &Self::V, a: &mut [u64; 4], b: &mut [u64; 4]) {
        crate::int::fr::pack(v, a, b)
    }
    #[inline(always)]
    fn twiddle(a: &[u64; 4]) -> [u64; 5] {
        let v = crate::int::fr::unpack(a, a);
        core::array::from_fn(|i| u64x2_extract_lane::<0>(i32x4_shuffle::<0, 2, 1, 3>(v.0[i], v.0[i])))
    }
    #[inline(always)]
    fn splat(a: &[u64; 5]) -> Self::V {
        Self::pair(a, a)
    }
    #[inline(always)]
    fn pair(a: &[u64; 5], b: &[u64; 5]) -> Self::V {
        let limb = |i: usize| {
            let v = u64x2(a[i], b[i]);
            i32x4_shuffle::<0, 2, 1, 3>(v, v)
        };
        crate::int::fr::Fe([limb(0), limb(1), limb(2), limb(3), limb(4)])
    }
    #[inline(always)]
    fn transpose(a: &Self::V, b: &Self::V) -> (Self::V, Self::V) {
        let (mut x, mut y) = (*a, *b);
        let mut i = 0;
        while i < 5 {
            x.0[i] = i32x4_shuffle::<0, 4, 2, 6>(a.0[i], b.0[i]);
            y.0[i] = i32x4_shuffle::<1, 5, 3, 7>(a.0[i], b.0[i]);
            i += 1;
        }
        (x, y)
    }
    #[inline(always)]
    fn blend(a: &Self::V, b: &Self::V) -> Self::V {
        crate::int::fr::Fe(core::array::from_fn(|i| i32x4_shuffle::<0, 5, 2, 7>(a.0[i], b.0[i])))
    }
    fn tables() -> &'static crate::ntt::Tables<Self> {
        static TABLES: crate::ntt::Tables<Int> = std::sync::RwLock::new(Vec::new());
        &TABLES
    }
    fn work_pool() -> &'static std::sync::Mutex<Option<Vec<Self::V>>> {
        static POOL: std::sync::Mutex<Option<Vec<crate::int::fr::Fe>>> = std::sync::Mutex::new(None);
        &POOL
    }
}
