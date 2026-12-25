//! AArch64 software-pipelined CIOS Montgomery multiplication, dedicated SOS squaring, and modular add/sub over 6 x u64 limbs.
//!
//! Register map inside `mul` (avoids x18 platform reg, x19 LLVM reserved, x29/x30 FP/LR):
//!   x0       = ptr to `out` (kept live until final `stp`)
//!   x1       = ptr to `b` (read each round)
//!   x2, x26, x27, x28 = 4-deep rolling scratch (`lo`/`hi`) eliminating mul/umulh RAW stalls
//!   x3..x8   = `a0..a5` (loaded from initial `x3` in reverse order, kept live for all 6 rounds)
//!   x9..x14  = accumulator `t0..t5`
//!   x15      = `t6`
//!   x16      = current multiplier (`b[i]` or `q`)
//!   x17      = `inv` = `-p^-1 mod 2^64`
//!   x20..x25 = `m0..m5` (kept live for all 6 rounds)

use core::arch::asm;

/// Software-pipelined CIOS round: issues 2 `mul`s ahead (hiding 2-3c mul latency) and 4 `umulh`s ahead (hiding 4-5c umulh latency).
macro_rules! cios_round {
    ($b_off:literal) => {
        concat!(
            "ldr x16, [x1, #", $b_off, "]\n",
            // Product low chain (2-deep pipeline on x2, x26)
            "mul x2, x3, x16\n",
            "mul x26, x4, x16\n",
            "adds x9, x9, x2\n",
            "mul x2, x5, x16\n",
            "adcs x10, x10, x26\n",
            "mul x26, x6, x16\n",
            "adcs x11, x11, x2\n",
            "mul x2, x7, x16\n",
            "adcs x12, x12, x26\n",
            "mul x26, x8, x16\n",
            "adcs x13, x13, x2\n",
            "adcs x14, x14, x26\n",
            "adc x15, xzr, xzr\n",
            // Product high chain (4-deep pipeline on x27, x28, x2, x26)
            "umulh x27, x3, x16\n",
            "umulh x28, x4, x16\n",
            "umulh x2, x5, x16\n",
            "umulh x26, x6, x16\n",
            "adds x10, x10, x27\n",
            "umulh x27, x7, x16\n",
            "adcs x11, x11, x28\n",
            "umulh x28, x8, x16\n",
            "adcs x12, x12, x2\n",
            "adcs x13, x13, x26\n",
            "adcs x14, x14, x27\n",
            "adc x15, x15, x28\n",

            // Reduction: q = t0 * inv
            "mul x16, x9, x17\n",
            // Reduction low chain (2-deep pipeline on x2, x26)
            "mul x2, x20, x16\n",
            "mul x26, x21, x16\n",
            "adds xzr, x9, x2\n",
            "mul x2, x22, x16\n",
            "adcs x9, x10, x26\n",
            "mul x26, x23, x16\n",
            "adcs x10, x11, x2\n",
            "mul x2, x24, x16\n",
            "adcs x11, x12, x26\n",
            "mul x26, x25, x16\n",
            "adcs x12, x13, x2\n",
            "adcs x13, x14, x26\n",
            "adc x14, x15, xzr\n",
            // Reduction high chain (4-deep pipeline on x27, x28, x2, x26)
            "umulh x27, x20, x16\n",
            "umulh x28, x21, x16\n",
            "umulh x2, x22, x16\n",
            "umulh x26, x23, x16\n",
            "adds x9, x9, x27\n",
            "umulh x27, x24, x16\n",
            "adcs x10, x10, x28\n",
            "umulh x28, x25, x16\n",
            "adcs x11, x11, x2\n",
            "adcs x12, x12, x26\n",
            "adcs x13, x13, x27\n",
            "adc x14, x14, x28\n",
        )
    };
}

macro_rules! first_round {
    () => {
        concat!(
            "ldr x16, [x1, #0]\n",
            "mul x9, x3, x16\n",
            "mul x10, x4, x16\n",
            "mul x11, x5, x16\n",
            "mul x12, x6, x16\n",
            "mul x13, x7, x16\n",
            "mul x14, x8, x16\n",
            "umulh x27, x3, x16\n",
            "umulh x28, x4, x16\n",
            "umulh x2, x5, x16\n",
            "umulh x26, x6, x16\n",
            "adds x10, x10, x27\n",
            "umulh x27, x7, x16\n",
            "adcs x11, x11, x28\n",
            "umulh x28, x8, x16\n",
            "adcs x12, x12, x2\n",
            "adcs x13, x13, x26\n",
            "adcs x14, x14, x27\n",
            "adc x15, x28, xzr\n",

            "mul x16, x9, x17\n",
            "mul x2, x20, x16\n",
            "mul x26, x21, x16\n",
            "adds xzr, x9, x2\n",
            "mul x2, x22, x16\n",
            "adcs x9, x10, x26\n",
            "mul x26, x23, x16\n",
            "adcs x10, x11, x2\n",
            "mul x2, x24, x16\n",
            "adcs x11, x12, x26\n",
            "mul x26, x25, x16\n",
            "adcs x12, x13, x2\n",
            "adcs x13, x14, x26\n",
            "adc x14, x15, xzr\n",
            "umulh x27, x20, x16\n",
            "umulh x28, x21, x16\n",
            "umulh x2, x22, x16\n",
            "umulh x26, x23, x16\n",
            "adds x9, x9, x27\n",
            "umulh x27, x24, x16\n",
            "adcs x10, x10, x28\n",
            "umulh x28, x25, x16\n",
            "adcs x11, x11, x2\n",
            "adcs x12, x12, x26\n",
            "adcs x13, x13, x27\n",
            "adc x14, x14, x28\n",
        )
    };
}

/// Montgomery product `a * b * R^-1 mod p` already reduced into `[0, p)`. `modulus` holds `[m0..m5, inv]`.
#[inline]
pub(crate) fn mul(a: &[u64; 6], b: &[u64; 6], modulus: &[u64; 7]) -> [u64; 6] {
    let mut out = [0u64; 6];
    unsafe {
        asm!(
            "ldp x7, x8, [x3, #32]",
            "ldp x5, x6, [x3, #16]",
            "ldp x3, x4, [x3, #0]",
            "ldp x20, x21, [x2, #0]",
            "ldp x22, x23, [x2, #16]",
            "ldp x24, x25, [x2, #32]",
            "ldr x17, [x2, #48]",
            first_round!(),
            cios_round!(8),
            cios_round!(16),
            cios_round!(24),
            cios_round!(32),
            cios_round!(40),
            "subs x3, x9, x20",
            "sbcs x4, x10, x21",
            "sbcs x5, x11, x22",
            "sbcs x6, x12, x23",
            "sbcs x7, x13, x24",
            "sbcs x8, x14, x25",
            "csel x9, x3, x9, hs",
            "csel x10, x4, x10, hs",
            "csel x11, x5, x11, hs",
            "csel x12, x6, x12, hs",
            "csel x13, x7, x13, hs",
            "csel x14, x8, x14, hs",
            "stp x9, x10, [x0, #0]",
            "stp x11, x12, [x0, #16]",
            "stp x13, x14, [x0, #32]",
            in("x0") out.as_mut_ptr(),
            in("x1") b.as_ptr(),
            inout("x2") modulus.as_ptr() => _,
            inout("x3") a.as_ptr() => _,
            out("x4") _, out("x5") _, out("x6") _, out("x7") _, out("x8") _,
            out("x9") _, out("x10") _, out("x11") _, out("x12") _, out("x13") _, out("x14") _,
            out("x15") _, out("x16") _, out("x17") _,
            out("x20") _, out("x21") _, out("x22") _, out("x23") _, out("x24") _, out("x25") _,
            out("x26") _, out("x27") _, out("x28") _,
            options(nostack),
        );
    }
    out
}

/// One Montgomery reduction round for SOS squaring: eliminates `$r0`, adds `q * m[0..5]` into `$r0..$r6`,
/// folding incoming `carry2` (in `x16`) into `$r6` and producing updated `carry2` in `x16`.
/// `m0..m5` live in `x3..x8`, `inv` in `x2`, scratch in `x1, x26, x27, x28`.
macro_rules! sqr_red_round {
    ($r0:literal, $r1:literal, $r2:literal, $r3:literal, $r4:literal, $r5:literal, $r6:literal) => {
        concat!(
            "mul x1, ", $r0, ", x2\n",
            "mul x26, x3, x1\n",
            "mul x27, x4, x1\n",
            "adds xzr, ", $r0, ", x26\n",
            "mul x26, x5, x1\n",
            "adcs ", $r1, ", ", $r1, ", x27\n",
            "mul x27, x6, x1\n",
            "adcs ", $r2, ", ", $r2, ", x26\n",
            "mul x26, x7, x1\n",
            "adcs ", $r3, ", ", $r3, ", x27\n",
            "mul x27, x8, x1\n",
            "adcs ", $r4, ", ", $r4, ", x26\n",
            "adcs ", $r5, ", ", $r5, ", x27\n",
            "adcs ", $r6, ", ", $r6, ", x16\n",
            "adc x16, xzr, xzr\n",
            // High chain (4-deep pipeline on x26, x27, x28, $r0 [dead after low chain!])
            "umulh x26, x3, x1\n",
            "umulh x27, x4, x1\n",
            "umulh x28, x5, x1\n",
            "umulh ", $r0, ", x6, x1\n",
            "adds ", $r1, ", ", $r1, ", x26\n",
            "umulh x26, x7, x1\n",
            "adcs ", $r2, ", ", $r2, ", x27\n",
            "umulh x27, x8, x1\n",
            "adcs ", $r3, ", ", $r3, ", x28\n",
            "adcs ", $r4, ", ", $r4, ", ", $r0, "\n",
            "adcs ", $r5, ", ", $r5, ", x26\n",
            "adcs ", $r6, ", ", $r6, ", x27\n",
            "adc x16, x16, xzr\n",
        )
    };
}

/// Dedicated SOS Montgomery squaring `a^2 * R^-1 mod p` already reduced into `[0, p)` (57 vs 72 multiplies = 21% fewer).
/// Register map:
///   x0 = `out`, x2 = ptr to `modulus` (then `inv`)
///   x3..x8   = `a0..a5` (during product), then reused for `m0..m5` (during reduction!)
///   x9..x15  = `r0..r6`
///   x17, x20..x24 = `r7..r11` (note: x17 = r7, x20 = r8, x21 = r9, x22 = r10, x23 = r11)
///   x16      = `carry2` during reduction
///   x1, x25, x26, x27, x28 = scratch
#[inline]
pub(crate) fn square(a: &[u64; 6], modulus: &[u64; 7]) -> [u64; 6] {
    let mut out = [0u64; 6];
    unsafe {
        asm!(
            "ldp x7, x8, [x3, #32]",
            "ldp x5, x6, [x3, #16]",
            "ldp x3, x4, [x3, #0]",
            // Row 0: a0 * a[1..5] -> r1..r6 (x10..x15)
            "mul x10, x3, x4",
            "mul x11, x3, x5",
            "mul x12, x3, x6",
            "mul x13, x3, x7",
            "mul x14, x3, x8",
            "umulh x26, x3, x4",
            "umulh x27, x3, x5",
            "umulh x28, x3, x6",
            "umulh x25, x3, x7",
            "adds x11, x11, x26",
            "umulh x26, x3, x8",
            "adcs x12, x12, x27",
            "adcs x13, x13, x28",
            "adcs x14, x14, x25",
            "adc x15, x26, xzr",

            // Row 1: a1 * a[2..5] -> r3..r7 (x12..x15, x17)
            "mul x26, x4, x5",
            "mul x27, x4, x6",
            "mul x28, x4, x7",
            "mul x25, x4, x8",
            "adds x12, x12, x26",
            "adcs x13, x13, x27",
            "adcs x14, x14, x28",
            "adcs x15, x15, x25",
            "adc x17, xzr, xzr",
            "umulh x26, x4, x5",
            "umulh x27, x4, x6",
            "umulh x28, x4, x7",
            "umulh x25, x4, x8",
            "adds x13, x13, x26",
            "adcs x14, x14, x27",
            "adcs x15, x15, x28",
            "adc x17, x17, x25",

            // Row 2: a2 * a[3..5] -> r5..r8 (x14, x15, x17, x20)
            "mul x26, x5, x6",
            "mul x27, x5, x7",
            "mul x28, x5, x8",
            "adds x14, x14, x26",
            "adcs x15, x15, x27",
            "adcs x17, x17, x28",
            "adc x20, xzr, xzr",
            "umulh x26, x5, x6",
            "umulh x27, x5, x7",
            "umulh x28, x5, x8",
            "adds x15, x15, x26",
            "adcs x17, x17, x27",
            "adc x20, x20, x28",

            // Row 3: a3 * a[4..5] -> r7..r9 (x17, x20, x21)
            "mul x26, x6, x7",
            "mul x27, x6, x8",
            "adds x17, x17, x26",
            "adcs x20, x20, x27",
            "adc x21, xzr, xzr",
            "umulh x26, x6, x7",
            "umulh x27, x6, x8",
            "adds x20, x20, x26",
            "adc x21, x21, x27",

            // Row 4: a4 * a5 -> r9..r10 (x21, x22)
            "mul x26, x7, x8",
            "umulh x27, x7, x8",
            "adds x21, x21, x26",
            "adc x22, x27, xzr",

            // Step 2: double r1..r10 into r1..r11 (x10..x15, x17, x20..x23)
            "adds x10, x10, x10",
            "adcs x11, x11, x11",
            "adcs x12, x12, x12",
            "adcs x13, x13, x13",
            "adcs x14, x14, x14",
            "adcs x15, x15, x15",
            "adcs x17, x17, x17",
            "adcs x20, x20, x20",
            "adcs x21, x21, x21",
            "adcs x22, x22, x22",
            "adc x23, xzr, xzr",

            // Step 3: add diagonal a[i]^2 into r[2i], r[2i+1]
            "mul x9, x3, x3",
            "umulh x26, x3, x3",
            "mul x27, x4, x4",
            "umulh x28, x4, x4",
            "adds x10, x10, x26",
            "mul x25, x5, x5",
            "umulh x26, x5, x5",
            "adcs x11, x11, x27",
            "adcs x12, x12, x28",
            "mul x27, x6, x6",
            "umulh x28, x6, x6",
            "adcs x13, x13, x25",
            "adcs x14, x14, x26",
            "mul x25, x7, x7",
            "umulh x26, x7, x7",
            "adcs x15, x15, x27",
            "adcs x17, x17, x28",
            "mul x27, x8, x8",
            "umulh x28, x8, x8",
            "adcs x20, x20, x25",
            "adcs x21, x21, x26",
            "adcs x22, x22, x27",
            "adc x23, x23, x28",

            // Step 4: Load m0..m5 into freed x3..x8 and inv into x2; carry2 = 0 in x16.
            "ldp x3, x4, [x2, #0]",
            "ldp x5, x6, [x2, #16]",
            "ldp x7, x8, [x2, #32]",
            "ldr x2, [x2, #48]",
            "mov x16, xzr",

            // 6 Montgomery reduction rounds (r0..r11 -> result in r6..r11 = x15, x17, x20, x21, x22, x23)
            sqr_red_round!("x9", "x10", "x11", "x12", "x13", "x14", "x15"),
            sqr_red_round!("x10", "x11", "x12", "x13", "x14", "x15", "x17"),
            sqr_red_round!("x11", "x12", "x13", "x14", "x15", "x17", "x20"),
            sqr_red_round!("x12", "x13", "x14", "x15", "x17", "x20", "x21"),
            sqr_red_round!("x13", "x14", "x15", "x17", "x20", "x21", "x22"),
            sqr_red_round!("x14", "x15", "x17", "x20", "x21", "x22", "x23"),

            // Folded branchless conditional subtraction: d = r[6..11] - m[0..5]
            "subs x9, x15, x3",
            "sbcs x10, x17, x4",
            "sbcs x11, x20, x5",
            "sbcs x12, x21, x6",
            "sbcs x13, x22, x7",
            "sbcs x14, x23, x8",
            "csel x15, x9, x15, hs",
            "csel x17, x10, x17, hs",
            "csel x20, x11, x20, hs",
            "csel x21, x12, x21, hs",
            "csel x22, x13, x22, hs",
            "csel x23, x14, x23, hs",
            "stp x15, x17, [x0, #0]",
            "stp x20, x21, [x0, #16]",
            "stp x22, x23, [x0, #32]",
            in("x0") out.as_mut_ptr(),
            inout("x2") modulus.as_ptr() => _,
            inout("x3") a.as_ptr() => _,
            out("x1") _,
            out("x4") _, out("x5") _, out("x6") _, out("x7") _, out("x8") _,
            out("x9") _, out("x10") _, out("x11") _, out("x12") _, out("x13") _, out("x14") _,
            out("x15") _, out("x16") _, out("x17") _,
            out("x20") _, out("x21") _, out("x22") _, out("x23") _,
            out("x25") _, out("x26") _, out("x27") _, out("x28") _,
            options(nostack),
        );
    }
    out
}

/// Branchless modular addition `(a + b) mod p` in place for `a, b < p` (and `2p < 2^384`).
#[inline(always)]
pub(crate) fn add_assign(a: &mut [u64; 6], b: &[u64; 6], m: &[u64; 6]) {
    unsafe {
        asm!(
            "ldp x3, x4, [x0, #0]",
            "ldp x5, x6, [x0, #16]",
            "ldp x7, x8, [x0, #32]",
            "ldp x9, x10, [x1, #0]",
            "adds x3, x3, x9",
            "adcs x4, x4, x10",
            "ldp x9, x10, [x1, #16]",
            "adcs x5, x5, x9",
            "adcs x6, x6, x10",
            "ldp x9, x10, [x1, #32]",
            "adcs x7, x7, x9",
            "adc x8, x8, x10",
            "ldp x9, x10, [x2, #0]",
            "subs x11, x3, x9",
            "sbcs x12, x4, x10",
            "ldp x9, x10, [x2, #16]",
            "sbcs x13, x5, x9",
            "sbcs x14, x6, x10",
            "ldp x9, x10, [x2, #32]",
            "sbcs x15, x7, x9",
            "sbcs x16, x8, x10",
            "csel x3, x11, x3, hs",
            "csel x4, x12, x4, hs",
            "csel x5, x13, x5, hs",
            "csel x6, x14, x6, hs",
            "csel x7, x15, x7, hs",
            "csel x8, x16, x8, hs",
            "stp x3, x4, [x0, #0]",
            "stp x5, x6, [x0, #16]",
            "stp x7, x8, [x0, #32]",
            in("x0") a.as_mut_ptr(),
            in("x1") b.as_ptr(),
            in("x2") m.as_ptr(),
            out("x3") _, out("x4") _, out("x5") _, out("x6") _, out("x7") _, out("x8") _,
            out("x9") _, out("x10") _, out("x11") _, out("x12") _, out("x13") _, out("x14") _,
            out("x15") _, out("x16") _,
            options(nostack),
        );
    }
}

/// Branchless modular subtraction `(a - b) mod p` in place for `a, b < p`.
#[inline(always)]
pub(crate) fn sub_assign(a: &mut [u64; 6], b: &[u64; 6], m: &[u64; 6]) {
    unsafe {
        asm!(
            "ldp x3, x4, [x0, #0]",
            "ldp x5, x6, [x0, #16]",
            "ldp x7, x8, [x0, #32]",
            "ldp x9, x10, [x1, #0]",
            "subs x3, x3, x9",
            "sbcs x4, x4, x10",
            "ldp x9, x10, [x1, #16]",
            "sbcs x5, x5, x9",
            "sbcs x6, x6, x10",
            "ldp x9, x10, [x1, #32]",
            "sbcs x7, x7, x9",
            "sbcs x8, x8, x10",
            "csetm x17, lo",
            "ldp x9, x10, [x2, #0]",
            "and x9, x9, x17",
            "and x10, x10, x17",
            "adds x3, x3, x9",
            "adcs x4, x4, x10",
            "ldp x9, x10, [x2, #16]",
            "and x9, x9, x17",
            "and x10, x10, x17",
            "adcs x5, x5, x9",
            "adcs x6, x6, x10",
            "ldp x9, x10, [x2, #32]",
            "and x9, x9, x17",
            "and x10, x10, x17",
            "adcs x7, x7, x9",
            "adc x8, x8, x10",
            "stp x3, x4, [x0, #0]",
            "stp x5, x6, [x0, #16]",
            "stp x7, x8, [x0, #32]",
            in("x0") a.as_mut_ptr(),
            in("x1") b.as_ptr(),
            in("x2") m.as_ptr(),
            out("x3") _, out("x4") _, out("x5") _, out("x6") _, out("x7") _, out("x8") _,
            out("x9") _, out("x10") _, out("x17") _,
            options(nostack),
        );
    }
}

/// Arguments for [`affine_add_step`], kept in a single struct so `x0` pins it across all 6 muls and 5 subs.
#[repr(C)]
pub struct AffineAddArgs {
    pub p1: *const [u64; 12],
    pub p2: *const [u64; 12],
    pub prefix_k: *const [u64; 6],
    pub delta_k: *const [u64; 6],
    pub inv: *mut [u64; 6],
    pub out: *mut [u64; 12],
    pub neg_mask: u64,
}

/// Fused AArch64 Pass-2 affine addition step (6 muls + 5 subs + optional negations, 1.7 KB total code size):
/// loads `m0..m5` and `m_inv` ONCE instead of 11 times and keeps all intermediate results in registers/fixed frame.
#[inline(never)]
pub fn affine_add_step(args: &AffineAddArgs, modulus: &[u64; 7]) {
    unsafe {
        asm!(
            "sub sp, sp, #208",
            "str x30, [sp, #0]",
            "ldp x20, x21, [x2, #0]",
            "ldp x22, x23, [x2, #16]",
            "ldp x24, x25, [x2, #32]",
            "ldr x17, [x2, #48]",

            // 1. inv_d = prefix_k * inv -> [sp, #16]
            "ldr x3, [x0, #16]",
            "ldr x1, [x0, #32]",
            "bl 1f",
            "stp x9, x10, [sp, #16]",
            "stp x11, x12, [sp, #32]",
            "stp x13, x14, [sp, #48]",

            // 2. inv = inv * delta_k -> *inv
            "ldr x3, [x0, #32]",
            "ldr x1, [x0, #24]",
            "bl 1f",
            "ldr x2, [x0, #32]",
            "stp x9, x10, [x2, #0]",
            "stp x11, x12, [x2, #16]",
            "stp x13, x14, [x2, #32]",

            // 3. y1e = (neg_mask & 1) ? -p1.y : p1.y -> [sp, #160]
            "ldr x1, [x0, #0]",
            "ldp x9, x10, [x1, #48]",
            "ldp x11, x12, [x1, #64]",
            "ldp x13, x14, [x1, #80]",
            "ldr x2, [x0, #48]",
            "tbz x2, #0, 4f",
            "bl 3f",
            "4:",
            "stp x9, x10, [sp, #160]",
            "stp x11, x12, [sp, #176]",
            "stp x13, x14, [sp, #192]",

            // 4. dy = ((neg_mask & 2) ? -p2.y : p2.y) - y1e -> [sp, #112]
            "ldr x1, [x0, #8]",
            "ldp x9, x10, [x1, #48]",
            "ldp x11, x12, [x1, #64]",
            "ldp x13, x14, [x1, #80]",
            "ldr x2, [x0, #48]",
            "tbz x2, #1, 5f",
            "bl 3f",
            "5:",
            "add x1, sp, #160",
            "bl 2f",
            "stp x9, x10, [sp, #112]",
            "stp x11, x12, [sp, #128]",
            "stp x13, x14, [sp, #144]",

            // 5. l = dy * inv_d -> [sp, #64]
            "add x3, sp, #112",
            "add x1, sp, #16",
            "bl 1f",
            "stp x9, x10, [sp, #64]",
            "stp x11, x12, [sp, #80]",
            "stp x13, x14, [sp, #96]",

            // 6. x3 = l * l - p1.x - p2.x -> out.x
            "add x3, sp, #64",
            "add x1, sp, #64",
            "bl 1f",
            "ldr x1, [x0, #0]",
            "bl 2f",
            "ldr x1, [x0, #8]",
            "bl 2f",
            "ldr x2, [x0, #40]",
            "stp x9, x10, [x2, #0]",
            "stp x11, x12, [x2, #16]",
            "stp x13, x14, [x2, #32]",

            // 7. dx = p1.x - x3 -> [sp, #112]
            "ldr x1, [x0, #0]",
            "ldp x9, x10, [x1, #0]",
            "ldp x11, x12, [x1, #16]",
            "ldp x13, x14, [x1, #32]",
            "ldr x1, [x0, #40]",
            "bl 2f",
            "stp x9, x10, [sp, #112]",
            "stp x11, x12, [sp, #128]",
            "stp x13, x14, [sp, #144]",

            // 8. y3 = dx * l - y1e -> out.y
            "add x3, sp, #112",
            "add x1, sp, #64",
            "bl 1f",
            "add x1, sp, #160",
            "bl 2f",
            "ldr x2, [x0, #40]",
            "stp x9, x10, [x2, #48]",
            "stp x11, x12, [x2, #64]",
            "stp x13, x14, [x2, #80]",
            "b 6f",

            // Local leaf 1: mul_core(x3=a, x1=b) -> x9..x14 (reduced [0, p)), preserves x0, x17, x20..x25, sp.
            "1:",
            "ldp x7, x8, [x3, #32]",
            "ldp x5, x6, [x3, #16]",
            "ldp x3, x4, [x3, #0]",
            first_round!(),
            cios_round!(8),
            cios_round!(16),
            cios_round!(24),
            cios_round!(32),
            cios_round!(40),
            "subs x3, x9, x20",
            "sbcs x4, x10, x21",
            "sbcs x5, x11, x22",
            "sbcs x6, x12, x23",
            "sbcs x7, x13, x24",
            "sbcs x8, x14, x25",
            "csel x9, x3, x9, hs",
            "csel x10, x4, x10, hs",
            "csel x11, x5, x11, hs",
            "csel x12, x6, x12, hs",
            "csel x13, x7, x13, hs",
            "csel x14, x8, x14, hs",
            "ret",

            // Local leaf 2: sub_mem(x9..x14 -= [x1]) mod m
            "2:",
            "ldp x3, x4, [x1, #0]",
            "ldp x5, x6, [x1, #16]",
            "ldp x7, x8, [x1, #32]",
            "subs x9, x9, x3",
            "sbcs x10, x10, x4",
            "sbcs x11, x11, x5",
            "sbcs x12, x12, x6",
            "sbcs x13, x13, x7",
            "sbcs x14, x14, x8",
            "csetm x2, lo",
            "and x3, x20, x2",
            "and x4, x21, x2",
            "adds x9, x9, x3",
            "adcs x10, x10, x4",
            "and x5, x22, x2",
            "and x6, x23, x2",
            "adcs x11, x11, x5",
            "adcs x12, x12, x6",
            "and x7, x24, x2",
            "and x8, x25, x2",
            "adcs x13, x13, x7",
            "adc x14, x14, x8",
            "ret",

            // Local leaf 3: neg_reg(x9..x14) mod m
            "3:",
            "orr x2, x9, x10",
            "orr x3, x11, x12",
            "orr x4, x13, x14",
            "orr x2, x2, x3",
            "orr x2, x2, x4",
            "cbz x2, 7f",
            "subs x9, x20, x9",
            "sbcs x10, x21, x10",
            "sbcs x11, x22, x11",
            "sbcs x12, x23, x12",
            "sbcs x13, x24, x13",
            "sbc x14, x25, x14",
            "7:",
            "ret",

            "6:",
            "ldr x30, [sp, #0]",
            "add sp, sp, #208",
            in("x0") args as *const AffineAddArgs,
            inout("x2") modulus.as_ptr() => _,
            out("x1") _, out("x3") _, out("x4") _, out("x5") _, out("x6") _, out("x7") _, out("x8") _,
            out("x9") _, out("x10") _, out("x11") _, out("x12") _, out("x13") _, out("x14") _,
            out("x15") _, out("x16") _, out("x17") _,
            out("x20") _, out("x21") _, out("x22") _, out("x23") _, out("x24") _, out("x25") _,
            out("x26") _, out("x27") _, out("x28") _,
        );
    }
}
