/**
 * WebGPU shaders for BLS12-377 G1 multi-scalar multiplication — **Adapter-Aware Hybrid XYZZ + Kaliski GCD**.
 *
 * Uses zero-dynamic-array unrolled scalar registers throughout (avoids mobile GPU scratch-memory spills):
 * - **Desktop hardware GPUs (AMD / NVIDIA / Apple / Intel)**: `dot4U8Packed` (DP4A) 4-byte-step Comba FIPS +
 *   single-call-site state machine (~6.5 ms per 1.25M point-adds on RDNA 4, ~66 ms compile).
 * - **Mobile & software GPUs (PowerVR `img-tec` / Mali `arm` / Adreno `qualcomm` / SwiftShader)**: `24x16-bit`
 *   direct CIOS (native 16-bit MAD, low register pressure, fast direct CFG compile).
 * - **Batch normalization (`normalizeShader`)**: 3-pass Kaliski Binary Extended GCD using `24x16-bit` CIOS
 *   for fast compilation across all adapters.
 */

export const SHADER_VERSION = "xyzz-dp4a-adaptive-v5";
export const WORKGROUP = 64;
export const POINT_WORDS = 24;
export const BUCKET_WORDS = 48;
export const NORM_BATCH = 16;
export const INV_BATCH = 8;

export type GpuProfile = "desktopDp4a" | "mobile24x16";

export function chooseGpuProfile(vendor?: string, architecture?: string): GpuProfile {
  const v = (vendor ?? "").toLowerCase();
  const a = (architecture ?? "").toLowerCase();
  if (a.includes("swiftshader") || a.includes("llvmpipe") || a.includes("lavapipe") || v.includes("google")) {
    return "mobile24x16";
  }
  if (v.includes("amd") || v.includes("nvidia") || v.includes("apple") || v.includes("intel")) {
    return "desktopDp4a";
  }
  return "mobile24x16";
}

const COMMON_WGSL = /* wgsl */ `
struct Fq { d: array<u32, 12> }
struct Pt { x: Fq, y: Fq }
struct Bucket { x: Fq, y: Fq, zz: Fq, zzz: Fq }

const PW = array<u32, 12>(1u, 2231943168u, 805306368u, 386620740u, 3121170432u, 519266863u, 16061327u, 438491635u, 1822509371u, 3325756864u, 398790890u, 28195398u);
const ONEW = array<u32, 12>(4294967144u, 47054847u, 2147483569u, 1363189635u, 2323464178u, 2675815337u, 1853645573u, 2068748215u, 2151449832u, 1291097535u, 3808294042u, 9266785u);
const R2W = array<u32, 12>(2483080482u, 3079039084u, 2953064881u, 53083306u, 1658238061u, 581300497u, 2189280172u, 3219094787u, 1098451961u, 2206110448u, 512838536u, 7208139u);

fn fq_zero() -> Fq { return Fq(array<u32, 12>(0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u)); }
fn fq_one() -> Fq { return Fq(ONEW); }
fn fq_is_zero(a: Fq) -> bool {
  return (a.d[0]|a.d[1]|a.d[2]|a.d[3]|a.d[4]|a.d[5]|a.d[6]|a.d[7]|a.d[8]|a.d[9]|a.d[10]|a.d[11]) == 0u;
}
fn fq_cond_sub(r: Fq, extra: u32) -> Fq {
  var d: Fq;
  var bw = 0u;
  for (var i = 0u; i < 12u; i = i + 1u) {
    let ri = r.d[i]; let pi = PW[i];
    let s1 = ri - pi; let b1 = select(0u, 1u, ri < pi);
    let s2 = s1 - bw; let b2 = select(0u, 1u, s1 < bw);
    d.d[i] = s2; bw = b1 + b2;
  }
  if (extra >= bw) { return d; }
  return r;
}
fn fq_add(a: Fq, b: Fq) -> Fq {
  var r: Fq; var c = 0u;
  for (var i = 0u; i < 12u; i = i + 1u) {
    let s1 = a.d[i] + b.d[i]; let c1 = select(0u, 1u, s1 < a.d[i]);
    let s2 = s1 + c; let c2 = select(0u, 1u, s2 < s1);
    r.d[i] = s2; c = c1 + c2;
  }
  return fq_cond_sub(r, c);
}
fn fq_sub(a: Fq, b: Fq) -> Fq {
  var r: Fq; var bw = 0u;
  for (var i = 0u; i < 12u; i = i + 1u) {
    let ai = a.d[i]; let bi = b.d[i];
    let s1 = ai - bi; let b1 = select(0u, 1u, ai < bi);
    let s2 = s1 - bw; let b2 = select(0u, 1u, s1 < bw);
    r.d[i] = s2; bw = b1 + b2;
  }
  if (bw != 0u) {
    var c = 0u;
    for (var i = 0u; i < 12u; i = i + 1u) {
      let s1 = r.d[i] + PW[i]; let c1 = select(0u, 1u, s1 < r.d[i]);
      let s2 = s1 + c; let c2 = select(0u, 1u, s2 < s1);
      r.d[i] = s2; c = c1 + c2;
    }
  }
  return r;
}
fn fq_neg(a: Fq) -> Fq {
  if (fq_is_zero(a)) { return a; }
  return fq_sub(Fq(PW), a);
}
`;

const MUL_DP4A_WGSL = /* wgsl */ `
fn fq_mul(a: Fq, b: Fq) -> Fq {
  let a0 = a.d[0];
  let a1 = a.d[1];
  let a2 = a.d[2];
  let a3 = a.d[3];
  let a4 = a.d[4];
  let a5 = a.d[5];
  let a6 = a.d[6];
  let a7 = a.d[7];
  let a8 = a.d[8];
  let a9 = a.d[9];
  let a10 = a.d[10];
  let a11 = a.d[11];
  let br0 = ((((b.d[0]) & 0xffu) << 24u) | (((b.d[0]) & 0xff00u) << 8u) | (((b.d[0]) >> 8u) & 0xff00u) | ((b.d[0]) >> 24u));
  let br1 = ((((b.d[1]) & 0xffu) << 24u) | (((b.d[1]) & 0xff00u) << 8u) | (((b.d[1]) >> 8u) & 0xff00u) | ((b.d[1]) >> 24u));
  let br2 = ((((b.d[2]) & 0xffu) << 24u) | (((b.d[2]) & 0xff00u) << 8u) | (((b.d[2]) >> 8u) & 0xff00u) | ((b.d[2]) >> 24u));
  let br3 = ((((b.d[3]) & 0xffu) << 24u) | (((b.d[3]) & 0xff00u) << 8u) | (((b.d[3]) >> 8u) & 0xff00u) | ((b.d[3]) >> 24u));
  let br4 = ((((b.d[4]) & 0xffu) << 24u) | (((b.d[4]) & 0xff00u) << 8u) | (((b.d[4]) >> 8u) & 0xff00u) | ((b.d[4]) >> 24u));
  let br5 = ((((b.d[5]) & 0xffu) << 24u) | (((b.d[5]) & 0xff00u) << 8u) | (((b.d[5]) >> 8u) & 0xff00u) | ((b.d[5]) >> 24u));
  let br6 = ((((b.d[6]) & 0xffu) << 24u) | (((b.d[6]) & 0xff00u) << 8u) | (((b.d[6]) >> 8u) & 0xff00u) | ((b.d[6]) >> 24u));
  let br7 = ((((b.d[7]) & 0xffu) << 24u) | (((b.d[7]) & 0xff00u) << 8u) | (((b.d[7]) >> 8u) & 0xff00u) | ((b.d[7]) >> 24u));
  let br8 = ((((b.d[8]) & 0xffu) << 24u) | (((b.d[8]) & 0xff00u) << 8u) | (((b.d[8]) >> 8u) & 0xff00u) | ((b.d[8]) >> 24u));
  let br9 = ((((b.d[9]) & 0xffu) << 24u) | (((b.d[9]) & 0xff00u) << 8u) | (((b.d[9]) >> 8u) & 0xff00u) | ((b.d[9]) >> 24u));
  let br10 = ((((b.d[10]) & 0xffu) << 24u) | (((b.d[10]) & 0xff00u) << 8u) | (((b.d[10]) >> 8u) & 0xff00u) | ((b.d[10]) >> 24u));
  let br11 = ((((b.d[11]) & 0xffu) << 24u) | (((b.d[11]) & 0xff00u) << 8u) | (((b.d[11]) >> 8u) & 0xff00u) | ((b.d[11]) >> 24u));
  var q0 = 0u;
  var q1 = 0u;
  var q2 = 0u;
  var q3 = 0u;
  var q4 = 0u;
  var q5 = 0u;
  var q6 = 0u;
  var q7 = 0u;
  var q8 = 0u;
  var q9 = 0u;
  var q10 = 0u;
  var q11 = 0u;
  var c = 0u;
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, (br0 >> 24u));
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, (br0 >> 16u));
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, (br0 >> 8u));
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br0);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q0 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a1, (br0 >> 24u));
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a1, (br0 >> 16u)) + dot4U8Packed(q0, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a1, (br0 >> 8u)) + dot4U8Packed(q0, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br1) + dot4U8Packed(a1, br0) + dot4U8Packed(q0, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q1 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a1, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a2, (br0 >> 24u)) + dot4U8Packed(q0, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a1, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a2, (br0 >> 16u)) + dot4U8Packed(q0, 142934016u) + dot4U8Packed(q1, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a1, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a2, (br0 >> 8u)) + dot4U8Packed(q0, 2231369728u) + dot4U8Packed(q1, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br2) + dot4U8Packed(a1, br1) + dot4U8Packed(a2, br0) + dot4U8Packed(q0, 48u) + dot4U8Packed(q1, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q2 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a1, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a2, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a3, (br0 >> 24u)) + dot4U8Packed(q0, 12356u) + dot4U8Packed(q1, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a1, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a2, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a3, (br0 >> 16u)) + dot4U8Packed(q0, 3163229u) + dot4U8Packed(q1, 142934016u) + dot4U8Packed(q2, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a1, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a2, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a3, (br0 >> 8u)) + dot4U8Packed(q0, 809786635u) + dot4U8Packed(q1, 2231369728u) + dot4U8Packed(q2, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br3) + dot4U8Packed(a1, br2) + dot4U8Packed(a2, br1) + dot4U8Packed(a3, br0) + dot4U8Packed(q0, 1146948375u) + dot4U8Packed(q1, 48u) + dot4U8Packed(q2, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q3 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a1, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a2, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a3, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a4, (br0 >> 24u)) + dot4U8Packed(q0, 1561007872u) + dot4U8Packed(q1, 12356u) + dot4U8Packed(q2, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a1, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a2, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a3, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a4, (br0 >> 16u)) + dot4U8Packed(q0, 186056776u) + dot4U8Packed(q1, 3163229u) + dot4U8Packed(q2, 142934016u) + dot4U8Packed(q3, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a1, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a2, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a3, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a4, (br0 >> 8u)) + dot4U8Packed(q0, 385894409u) + dot4U8Packed(q1, 809786635u) + dot4U8Packed(q2, 2231369728u) + dot4U8Packed(q3, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br4) + dot4U8Packed(a1, br3) + dot4U8Packed(a2, br2) + dot4U8Packed(a3, br1) + dot4U8Packed(a4, br0) + dot4U8Packed(q0, 4721082u) + dot4U8Packed(q1, 1146948375u) + dot4U8Packed(q2, 48u) + dot4U8Packed(q3, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q4 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a1, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a2, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a3, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a4, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a5, (br0 >> 24u)) + dot4U8Packed(q0, 1208597039u) + dot4U8Packed(q1, 1561007872u) + dot4U8Packed(q2, 12356u) + dot4U8Packed(q3, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a1, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a2, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a3, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a4, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a5, (br0 >> 16u)) + dot4U8Packed(q0, 163196770u) + dot4U8Packed(q1, 186056776u) + dot4U8Packed(q2, 3163229u) + dot4U8Packed(q3, 142934016u) + dot4U8Packed(q4, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a1, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a2, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a3, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a4, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a5, (br0 >> 8u)) + dot4U8Packed(q0, 3123667699u) + dot4U8Packed(q1, 385894409u) + dot4U8Packed(q2, 809786635u) + dot4U8Packed(q3, 2231369728u) + dot4U8Packed(q4, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br5) + dot4U8Packed(a1, br4) + dot4U8Packed(a2, br3) + dot4U8Packed(a3, br2) + dot4U8Packed(a4, br1) + dot4U8Packed(a5, br0) + dot4U8Packed(q0, 795013918u) + dot4U8Packed(q1, 4721082u) + dot4U8Packed(q2, 1146948375u) + dot4U8Packed(q3, 48u) + dot4U8Packed(q4, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q5 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a1, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a2, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a3, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a4, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a5, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a6, (br0 >> 24u)) + dot4U8Packed(q0, 1660100239u) + dot4U8Packed(q1, 1208597039u) + dot4U8Packed(q2, 1561007872u) + dot4U8Packed(q3, 12356u) + dot4U8Packed(q4, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a1, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a2, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a3, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a4, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a5, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a6, (br0 >> 16u)) + dot4U8Packed(q0, 4078866195u) + dot4U8Packed(q1, 163196770u) + dot4U8Packed(q2, 186056776u) + dot4U8Packed(q3, 3163229u) + dot4U8Packed(q4, 142934016u) + dot4U8Packed(q5, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a1, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a2, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a3, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a4, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a5, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a6, (br0 >> 8u)) + dot4U8Packed(q0, 512693237u) + dot4U8Packed(q1, 3123667699u) + dot4U8Packed(q2, 385894409u) + dot4U8Packed(q3, 809786635u) + dot4U8Packed(q4, 2231369728u) + dot4U8Packed(q5, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br6) + dot4U8Packed(a1, br5) + dot4U8Packed(a2, br4) + dot4U8Packed(a3, br3) + dot4U8Packed(a4, br2) + dot4U8Packed(a5, br1) + dot4U8Packed(a6, br0) + dot4U8Packed(q0, 2400449792u) + dot4U8Packed(q1, 795013918u) + dot4U8Packed(q2, 4721082u) + dot4U8Packed(q3, 1146948375u) + dot4U8Packed(q4, 48u) + dot4U8Packed(q5, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q6 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a1, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a2, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a3, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a4, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a5, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a6, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a7, (br0 >> 24u)) + dot4U8Packed(q0, 334823667u) + dot4U8Packed(q1, 1660100239u) + dot4U8Packed(q2, 1208597039u) + dot4U8Packed(q3, 1561007872u) + dot4U8Packed(q4, 12356u) + dot4U8Packed(q5, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a1, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a2, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a3, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a4, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a5, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a6, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a7, (br0 >> 16u)) + dot4U8Packed(q0, 4110480345u) + dot4U8Packed(q1, 4078866195u) + dot4U8Packed(q2, 163196770u) + dot4U8Packed(q3, 186056776u) + dot4U8Packed(q4, 3163229u) + dot4U8Packed(q5, 142934016u) + dot4U8Packed(q6, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a1, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a2, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a3, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a4, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a5, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a6, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a7, (br0 >> 8u)) + dot4U8Packed(q0, 15980834u) + dot4U8Packed(q1, 512693237u) + dot4U8Packed(q2, 3123667699u) + dot4U8Packed(q3, 385894409u) + dot4U8Packed(q4, 809786635u) + dot4U8Packed(q5, 2231369728u) + dot4U8Packed(q6, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br7) + dot4U8Packed(a1, br6) + dot4U8Packed(a2, br5) + dot4U8Packed(a3, br4) + dot4U8Packed(a4, br3) + dot4U8Packed(a5, br2) + dot4U8Packed(a6, br1) + dot4U8Packed(a7, br0) + dot4U8Packed(q0, 4091093530u) + dot4U8Packed(q1, 2400449792u) + dot4U8Packed(q2, 795013918u) + dot4U8Packed(q3, 4721082u) + dot4U8Packed(q4, 1146948375u) + dot4U8Packed(q5, 48u) + dot4U8Packed(q6, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q7 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a1, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a2, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a3, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a4, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a5, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a6, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a7, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a8, (br0 >> 24u)) + dot4U8Packed(q0, 3642890811u) + dot4U8Packed(q1, 334823667u) + dot4U8Packed(q2, 1660100239u) + dot4U8Packed(q3, 1208597039u) + dot4U8Packed(q4, 1561007872u) + dot4U8Packed(q5, 12356u) + dot4U8Packed(q6, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a1, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a2, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a3, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a4, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a5, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a6, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a7, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a8, (br0 >> 16u)) + dot4U8Packed(q0, 572144457u) + dot4U8Packed(q1, 4110480345u) + dot4U8Packed(q2, 4078866195u) + dot4U8Packed(q3, 163196770u) + dot4U8Packed(q4, 186056776u) + dot4U8Packed(q5, 3163229u) + dot4U8Packed(q6, 142934016u) + dot4U8Packed(q7, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a1, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a2, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a3, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a4, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a5, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a6, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a7, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a8, (br0 >> 8u)) + dot4U8Packed(q0, 440093089u) + dot4U8Packed(q1, 15980834u) + dot4U8Packed(q2, 512693237u) + dot4U8Packed(q3, 3123667699u) + dot4U8Packed(q4, 385894409u) + dot4U8Packed(q5, 809786635u) + dot4U8Packed(q6, 2231369728u) + dot4U8Packed(q7, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br8) + dot4U8Packed(a1, br7) + dot4U8Packed(a2, br6) + dot4U8Packed(a3, br5) + dot4U8Packed(a4, br4) + dot4U8Packed(a5, br3) + dot4U8Packed(a6, br2) + dot4U8Packed(a7, br1) + dot4U8Packed(a8, br0) + dot4U8Packed(q0, 994681196u) + dot4U8Packed(q1, 4091093530u) + dot4U8Packed(q2, 2400449792u) + dot4U8Packed(q3, 795013918u) + dot4U8Packed(q4, 4721082u) + dot4U8Packed(q5, 1146948375u) + dot4U8Packed(q6, 48u) + dot4U8Packed(q7, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q8 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a1, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a2, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a3, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a4, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a5, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a6, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a7, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a8, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a9, (br0 >> 24u)) + dot4U8Packed(q0, 1235315904u) + dot4U8Packed(q1, 3642890811u) + dot4U8Packed(q2, 334823667u) + dot4U8Packed(q3, 1660100239u) + dot4U8Packed(q4, 1208597039u) + dot4U8Packed(q5, 1561007872u) + dot4U8Packed(q6, 12356u) + dot4U8Packed(q7, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a1, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a2, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a3, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a4, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a5, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a6, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a7, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a8, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a9, (br0 >> 16u)) + dot4U8Packed(q0, 2708258821u) + dot4U8Packed(q1, 572144457u) + dot4U8Packed(q2, 4110480345u) + dot4U8Packed(q3, 4078866195u) + dot4U8Packed(q4, 163196770u) + dot4U8Packed(q5, 186056776u) + dot4U8Packed(q6, 3163229u) + dot4U8Packed(q7, 142934016u) + dot4U8Packed(q8, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a1, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a2, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a3, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a4, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a5, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a6, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a7, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a8, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a9, (br0 >> 8u)) + dot4U8Packed(q0, 1824523579u) + dot4U8Packed(q1, 440093089u) + dot4U8Packed(q2, 15980834u) + dot4U8Packed(q3, 512693237u) + dot4U8Packed(q4, 3123667699u) + dot4U8Packed(q5, 385894409u) + dot4U8Packed(q6, 809786635u) + dot4U8Packed(q7, 2231369728u) + dot4U8Packed(q8, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br9) + dot4U8Packed(a1, br8) + dot4U8Packed(a2, br7) + dot4U8Packed(a3, br6) + dot4U8Packed(a4, br5) + dot4U8Packed(a5, br4) + dot4U8Packed(a6, br3) + dot4U8Packed(a7, br2) + dot4U8Packed(a8, br1) + dot4U8Packed(a9, br0) + dot4U8Packed(q0, 3221568454u) + dot4U8Packed(q1, 994681196u) + dot4U8Packed(q2, 4091093530u) + dot4U8Packed(q3, 2400449792u) + dot4U8Packed(q4, 795013918u) + dot4U8Packed(q5, 4721082u) + dot4U8Packed(q6, 1146948375u) + dot4U8Packed(q7, 48u) + dot4U8Packed(q8, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q9 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a1, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a2, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a3, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a4, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a5, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a6, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a7, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a8, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a9, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a10, (br0 >> 24u)) + dot4U8Packed(q0, 87803626u) + dot4U8Packed(q1, 1235315904u) + dot4U8Packed(q2, 3642890811u) + dot4U8Packed(q3, 334823667u) + dot4U8Packed(q4, 1660100239u) + dot4U8Packed(q5, 1208597039u) + dot4U8Packed(q6, 1561007872u) + dot4U8Packed(q7, 12356u) + dot4U8Packed(q8, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a1, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a2, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a3, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a4, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a5, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a6, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a7, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a8, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a9, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a10, (br0 >> 16u)) + dot4U8Packed(q0, 1002891792u) + dot4U8Packed(q1, 2708258821u) + dot4U8Packed(q2, 572144457u) + dot4U8Packed(q3, 4110480345u) + dot4U8Packed(q4, 4078866195u) + dot4U8Packed(q5, 163196770u) + dot4U8Packed(q6, 186056776u) + dot4U8Packed(q7, 3163229u) + dot4U8Packed(q8, 142934016u) + dot4U8Packed(q9, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a1, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a2, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a3, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a4, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a5, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a6, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a7, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a8, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a9, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a10, (br0 >> 8u)) + dot4U8Packed(q0, 3337228485u) + dot4U8Packed(q1, 1824523579u) + dot4U8Packed(q2, 440093089u) + dot4U8Packed(q3, 15980834u) + dot4U8Packed(q4, 512693237u) + dot4U8Packed(q5, 3123667699u) + dot4U8Packed(q6, 385894409u) + dot4U8Packed(q7, 809786635u) + dot4U8Packed(q8, 2231369728u) + dot4U8Packed(q9, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br10) + dot4U8Packed(a1, br9) + dot4U8Packed(a2, br8) + dot4U8Packed(a3, br7) + dot4U8Packed(a4, br6) + dot4U8Packed(a5, br5) + dot4U8Packed(a6, br4) + dot4U8Packed(a7, br3) + dot4U8Packed(a8, br2) + dot4U8Packed(a9, br1) + dot4U8Packed(a10, br0) + dot4U8Packed(q0, 3926967575u) + dot4U8Packed(q1, 3221568454u) + dot4U8Packed(q2, 994681196u) + dot4U8Packed(q3, 4091093530u) + dot4U8Packed(q4, 2400449792u) + dot4U8Packed(q5, 795013918u) + dot4U8Packed(q6, 4721082u) + dot4U8Packed(q7, 1146948375u) + dot4U8Packed(q8, 48u) + dot4U8Packed(q9, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q10 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  {
    var low32 = 0u;
    let s0 = c + dot4U8Packed(a0, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a1, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a2, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a3, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a4, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a5, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a6, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a7, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a8, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a9, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a10, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(a11, (br0 >> 24u)) + dot4U8Packed(q0, 281352006u) + dot4U8Packed(q1, 87803626u) + dot4U8Packed(q2, 1235315904u) + dot4U8Packed(q3, 3642890811u) + dot4U8Packed(q4, 334823667u) + dot4U8Packed(q5, 1660100239u) + dot4U8Packed(q6, 1208597039u) + dot4U8Packed(q7, 1561007872u) + dot4U8Packed(q8, 12356u) + dot4U8Packed(q9, 3221783808u);
    low32 = low32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a1, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a2, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a3, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a4, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a5, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a6, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a7, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a8, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a9, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a10, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(a11, (br0 >> 16u)) + dot4U8Packed(q0, 3306636858u) + dot4U8Packed(q1, 1002891792u) + dot4U8Packed(q2, 2708258821u) + dot4U8Packed(q3, 572144457u) + dot4U8Packed(q4, 4110480345u) + dot4U8Packed(q5, 4078866195u) + dot4U8Packed(q6, 163196770u) + dot4U8Packed(q7, 186056776u) + dot4U8Packed(q8, 3163229u) + dot4U8Packed(q9, 142934016u) + dot4U8Packed(q10, 192u);
    low32 = low32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a1, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a2, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a3, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a4, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a5, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a6, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a7, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a8, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a9, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a10, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(a11, (br0 >> 8u)) + dot4U8Packed(q0, 390478510u) + dot4U8Packed(q1, 3337228485u) + dot4U8Packed(q2, 1824523579u) + dot4U8Packed(q3, 440093089u) + dot4U8Packed(q4, 15980834u) + dot4U8Packed(q5, 512693237u) + dot4U8Packed(q6, 3123667699u) + dot4U8Packed(q7, 385894409u) + dot4U8Packed(q8, 809786635u) + dot4U8Packed(q9, 2231369728u) + dot4U8Packed(q10, 49160u);
    low32 = low32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a0, br11) + dot4U8Packed(a1, br10) + dot4U8Packed(a2, br9) + dot4U8Packed(a3, br8) + dot4U8Packed(a4, br7) + dot4U8Packed(a5, br6) + dot4U8Packed(a6, br5) + dot4U8Packed(a7, br4) + dot4U8Packed(a8, br3) + dot4U8Packed(a9, br2) + dot4U8Packed(a10, br1) + dot4U8Packed(a11, br0) + dot4U8Packed(q0, 1178250753u) + dot4U8Packed(q1, 3926967575u) + dot4U8Packed(q2, 3221568454u) + dot4U8Packed(q3, 994681196u) + dot4U8Packed(q4, 4091093530u) + dot4U8Packed(q5, 2400449792u) + dot4U8Packed(q6, 795013918u) + dot4U8Packed(q7, 4721082u) + dot4U8Packed(q8, 1146948375u) + dot4U8Packed(q9, 48u) + dot4U8Packed(q10, 12585093u);
    low32 = low32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    q11 = 0u - low32;
    c = c + select(0u, 1u, low32 != 0u);
  }
  var r: Fq;
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a0, (br11 << 8u)) + dot4U8Packed(a1, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a2, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a3, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a4, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a5, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a6, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a7, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a8, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a9, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a10, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(a11, ((br1 >> 24u) | (br0 << 8u))) + dot4U8Packed(q0, 984482048u) + dot4U8Packed(q1, 281352006u) + dot4U8Packed(q2, 87803626u) + dot4U8Packed(q3, 1235315904u) + dot4U8Packed(q4, 3642890811u) + dot4U8Packed(q5, 334823667u) + dot4U8Packed(q6, 1660100239u) + dot4U8Packed(q7, 1208597039u) + dot4U8Packed(q8, 1561007872u) + dot4U8Packed(q9, 12356u) + dot4U8Packed(q10, 3221783808u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a0, (br11 << 16u)) + dot4U8Packed(a1, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a2, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a3, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a4, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a5, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a6, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a7, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a8, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a9, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a10, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(a11, ((br1 >> 16u) | (br0 << 16u))) + dot4U8Packed(q0, 2919301120u) + dot4U8Packed(q1, 3306636858u) + dot4U8Packed(q2, 1002891792u) + dot4U8Packed(q3, 2708258821u) + dot4U8Packed(q4, 572144457u) + dot4U8Packed(q5, 4110480345u) + dot4U8Packed(q6, 4078866195u) + dot4U8Packed(q7, 163196770u) + dot4U8Packed(q8, 186056776u) + dot4U8Packed(q9, 3163229u) + dot4U8Packed(q10, 142934016u) + dot4U8Packed(q11, 192u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a0, (br11 << 24u)) + dot4U8Packed(a1, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a2, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a3, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a4, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a5, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a6, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a7, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a8, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a9, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a10, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(a11, ((br1 >> 8u) | (br0 << 24u))) + dot4U8Packed(q0, 16777216u) + dot4U8Packed(q1, 390478510u) + dot4U8Packed(q2, 3337228485u) + dot4U8Packed(q3, 1824523579u) + dot4U8Packed(q4, 440093089u) + dot4U8Packed(q5, 15980834u) + dot4U8Packed(q6, 512693237u) + dot4U8Packed(q7, 3123667699u) + dot4U8Packed(q8, 385894409u) + dot4U8Packed(q9, 809786635u) + dot4U8Packed(q10, 2231369728u) + dot4U8Packed(q11, 49160u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a1, br11) + dot4U8Packed(a2, br10) + dot4U8Packed(a3, br9) + dot4U8Packed(a4, br8) + dot4U8Packed(a5, br7) + dot4U8Packed(a6, br6) + dot4U8Packed(a7, br5) + dot4U8Packed(a8, br4) + dot4U8Packed(a9, br3) + dot4U8Packed(a10, br2) + dot4U8Packed(a11, br1) + dot4U8Packed(q1, 1178250753u) + dot4U8Packed(q2, 3926967575u) + dot4U8Packed(q3, 3221568454u) + dot4U8Packed(q4, 994681196u) + dot4U8Packed(q5, 4091093530u) + dot4U8Packed(q6, 2400449792u) + dot4U8Packed(q7, 795013918u) + dot4U8Packed(q8, 4721082u) + dot4U8Packed(q9, 1146948375u) + dot4U8Packed(q10, 48u) + dot4U8Packed(q11, 12585093u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[0] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a1, (br11 << 8u)) + dot4U8Packed(a2, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a3, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a4, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a5, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a6, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a7, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a8, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a9, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a10, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(a11, ((br2 >> 24u) | (br1 << 8u))) + dot4U8Packed(q1, 984482048u) + dot4U8Packed(q2, 281352006u) + dot4U8Packed(q3, 87803626u) + dot4U8Packed(q4, 1235315904u) + dot4U8Packed(q5, 3642890811u) + dot4U8Packed(q6, 334823667u) + dot4U8Packed(q7, 1660100239u) + dot4U8Packed(q8, 1208597039u) + dot4U8Packed(q9, 1561007872u) + dot4U8Packed(q10, 12356u) + dot4U8Packed(q11, 3221783808u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a1, (br11 << 16u)) + dot4U8Packed(a2, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a3, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a4, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a5, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a6, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a7, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a8, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a9, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a10, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(a11, ((br2 >> 16u) | (br1 << 16u))) + dot4U8Packed(q1, 2919301120u) + dot4U8Packed(q2, 3306636858u) + dot4U8Packed(q3, 1002891792u) + dot4U8Packed(q4, 2708258821u) + dot4U8Packed(q5, 572144457u) + dot4U8Packed(q6, 4110480345u) + dot4U8Packed(q7, 4078866195u) + dot4U8Packed(q8, 163196770u) + dot4U8Packed(q9, 186056776u) + dot4U8Packed(q10, 3163229u) + dot4U8Packed(q11, 142934016u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a1, (br11 << 24u)) + dot4U8Packed(a2, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a3, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a4, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a5, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a6, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a7, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a8, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a9, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a10, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(a11, ((br2 >> 8u) | (br1 << 24u))) + dot4U8Packed(q1, 16777216u) + dot4U8Packed(q2, 390478510u) + dot4U8Packed(q3, 3337228485u) + dot4U8Packed(q4, 1824523579u) + dot4U8Packed(q5, 440093089u) + dot4U8Packed(q6, 15980834u) + dot4U8Packed(q7, 512693237u) + dot4U8Packed(q8, 3123667699u) + dot4U8Packed(q9, 385894409u) + dot4U8Packed(q10, 809786635u) + dot4U8Packed(q11, 2231369728u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a2, br11) + dot4U8Packed(a3, br10) + dot4U8Packed(a4, br9) + dot4U8Packed(a5, br8) + dot4U8Packed(a6, br7) + dot4U8Packed(a7, br6) + dot4U8Packed(a8, br5) + dot4U8Packed(a9, br4) + dot4U8Packed(a10, br3) + dot4U8Packed(a11, br2) + dot4U8Packed(q2, 1178250753u) + dot4U8Packed(q3, 3926967575u) + dot4U8Packed(q4, 3221568454u) + dot4U8Packed(q5, 994681196u) + dot4U8Packed(q6, 4091093530u) + dot4U8Packed(q7, 2400449792u) + dot4U8Packed(q8, 795013918u) + dot4U8Packed(q9, 4721082u) + dot4U8Packed(q10, 1146948375u) + dot4U8Packed(q11, 48u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[1] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a2, (br11 << 8u)) + dot4U8Packed(a3, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a4, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a5, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a6, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a7, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a8, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a9, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a10, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(a11, ((br3 >> 24u) | (br2 << 8u))) + dot4U8Packed(q2, 984482048u) + dot4U8Packed(q3, 281352006u) + dot4U8Packed(q4, 87803626u) + dot4U8Packed(q5, 1235315904u) + dot4U8Packed(q6, 3642890811u) + dot4U8Packed(q7, 334823667u) + dot4U8Packed(q8, 1660100239u) + dot4U8Packed(q9, 1208597039u) + dot4U8Packed(q10, 1561007872u) + dot4U8Packed(q11, 12356u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a2, (br11 << 16u)) + dot4U8Packed(a3, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a4, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a5, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a6, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a7, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a8, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a9, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a10, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(a11, ((br3 >> 16u) | (br2 << 16u))) + dot4U8Packed(q2, 2919301120u) + dot4U8Packed(q3, 3306636858u) + dot4U8Packed(q4, 1002891792u) + dot4U8Packed(q5, 2708258821u) + dot4U8Packed(q6, 572144457u) + dot4U8Packed(q7, 4110480345u) + dot4U8Packed(q8, 4078866195u) + dot4U8Packed(q9, 163196770u) + dot4U8Packed(q10, 186056776u) + dot4U8Packed(q11, 3163229u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a2, (br11 << 24u)) + dot4U8Packed(a3, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a4, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a5, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a6, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a7, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a8, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a9, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a10, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(a11, ((br3 >> 8u) | (br2 << 24u))) + dot4U8Packed(q2, 16777216u) + dot4U8Packed(q3, 390478510u) + dot4U8Packed(q4, 3337228485u) + dot4U8Packed(q5, 1824523579u) + dot4U8Packed(q6, 440093089u) + dot4U8Packed(q7, 15980834u) + dot4U8Packed(q8, 512693237u) + dot4U8Packed(q9, 3123667699u) + dot4U8Packed(q10, 385894409u) + dot4U8Packed(q11, 809786635u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a3, br11) + dot4U8Packed(a4, br10) + dot4U8Packed(a5, br9) + dot4U8Packed(a6, br8) + dot4U8Packed(a7, br7) + dot4U8Packed(a8, br6) + dot4U8Packed(a9, br5) + dot4U8Packed(a10, br4) + dot4U8Packed(a11, br3) + dot4U8Packed(q3, 1178250753u) + dot4U8Packed(q4, 3926967575u) + dot4U8Packed(q5, 3221568454u) + dot4U8Packed(q6, 994681196u) + dot4U8Packed(q7, 4091093530u) + dot4U8Packed(q8, 2400449792u) + dot4U8Packed(q9, 795013918u) + dot4U8Packed(q10, 4721082u) + dot4U8Packed(q11, 1146948375u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[2] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a3, (br11 << 8u)) + dot4U8Packed(a4, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a5, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a6, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a7, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a8, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a9, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a10, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(a11, ((br4 >> 24u) | (br3 << 8u))) + dot4U8Packed(q3, 984482048u) + dot4U8Packed(q4, 281352006u) + dot4U8Packed(q5, 87803626u) + dot4U8Packed(q6, 1235315904u) + dot4U8Packed(q7, 3642890811u) + dot4U8Packed(q8, 334823667u) + dot4U8Packed(q9, 1660100239u) + dot4U8Packed(q10, 1208597039u) + dot4U8Packed(q11, 1561007872u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a3, (br11 << 16u)) + dot4U8Packed(a4, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a5, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a6, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a7, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a8, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a9, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a10, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(a11, ((br4 >> 16u) | (br3 << 16u))) + dot4U8Packed(q3, 2919301120u) + dot4U8Packed(q4, 3306636858u) + dot4U8Packed(q5, 1002891792u) + dot4U8Packed(q6, 2708258821u) + dot4U8Packed(q7, 572144457u) + dot4U8Packed(q8, 4110480345u) + dot4U8Packed(q9, 4078866195u) + dot4U8Packed(q10, 163196770u) + dot4U8Packed(q11, 186056776u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a3, (br11 << 24u)) + dot4U8Packed(a4, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a5, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a6, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a7, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a8, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a9, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a10, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(a11, ((br4 >> 8u) | (br3 << 24u))) + dot4U8Packed(q3, 16777216u) + dot4U8Packed(q4, 390478510u) + dot4U8Packed(q5, 3337228485u) + dot4U8Packed(q6, 1824523579u) + dot4U8Packed(q7, 440093089u) + dot4U8Packed(q8, 15980834u) + dot4U8Packed(q9, 512693237u) + dot4U8Packed(q10, 3123667699u) + dot4U8Packed(q11, 385894409u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a4, br11) + dot4U8Packed(a5, br10) + dot4U8Packed(a6, br9) + dot4U8Packed(a7, br8) + dot4U8Packed(a8, br7) + dot4U8Packed(a9, br6) + dot4U8Packed(a10, br5) + dot4U8Packed(a11, br4) + dot4U8Packed(q4, 1178250753u) + dot4U8Packed(q5, 3926967575u) + dot4U8Packed(q6, 3221568454u) + dot4U8Packed(q7, 994681196u) + dot4U8Packed(q8, 4091093530u) + dot4U8Packed(q9, 2400449792u) + dot4U8Packed(q10, 795013918u) + dot4U8Packed(q11, 4721082u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[3] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a4, (br11 << 8u)) + dot4U8Packed(a5, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a6, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a7, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a8, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a9, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a10, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(a11, ((br5 >> 24u) | (br4 << 8u))) + dot4U8Packed(q4, 984482048u) + dot4U8Packed(q5, 281352006u) + dot4U8Packed(q6, 87803626u) + dot4U8Packed(q7, 1235315904u) + dot4U8Packed(q8, 3642890811u) + dot4U8Packed(q9, 334823667u) + dot4U8Packed(q10, 1660100239u) + dot4U8Packed(q11, 1208597039u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a4, (br11 << 16u)) + dot4U8Packed(a5, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a6, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a7, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a8, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a9, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a10, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(a11, ((br5 >> 16u) | (br4 << 16u))) + dot4U8Packed(q4, 2919301120u) + dot4U8Packed(q5, 3306636858u) + dot4U8Packed(q6, 1002891792u) + dot4U8Packed(q7, 2708258821u) + dot4U8Packed(q8, 572144457u) + dot4U8Packed(q9, 4110480345u) + dot4U8Packed(q10, 4078866195u) + dot4U8Packed(q11, 163196770u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a4, (br11 << 24u)) + dot4U8Packed(a5, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a6, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a7, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a8, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a9, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a10, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(a11, ((br5 >> 8u) | (br4 << 24u))) + dot4U8Packed(q4, 16777216u) + dot4U8Packed(q5, 390478510u) + dot4U8Packed(q6, 3337228485u) + dot4U8Packed(q7, 1824523579u) + dot4U8Packed(q8, 440093089u) + dot4U8Packed(q9, 15980834u) + dot4U8Packed(q10, 512693237u) + dot4U8Packed(q11, 3123667699u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a5, br11) + dot4U8Packed(a6, br10) + dot4U8Packed(a7, br9) + dot4U8Packed(a8, br8) + dot4U8Packed(a9, br7) + dot4U8Packed(a10, br6) + dot4U8Packed(a11, br5) + dot4U8Packed(q5, 1178250753u) + dot4U8Packed(q6, 3926967575u) + dot4U8Packed(q7, 3221568454u) + dot4U8Packed(q8, 994681196u) + dot4U8Packed(q9, 4091093530u) + dot4U8Packed(q10, 2400449792u) + dot4U8Packed(q11, 795013918u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[4] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a5, (br11 << 8u)) + dot4U8Packed(a6, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a7, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a8, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a9, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a10, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(a11, ((br6 >> 24u) | (br5 << 8u))) + dot4U8Packed(q5, 984482048u) + dot4U8Packed(q6, 281352006u) + dot4U8Packed(q7, 87803626u) + dot4U8Packed(q8, 1235315904u) + dot4U8Packed(q9, 3642890811u) + dot4U8Packed(q10, 334823667u) + dot4U8Packed(q11, 1660100239u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a5, (br11 << 16u)) + dot4U8Packed(a6, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a7, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a8, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a9, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a10, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(a11, ((br6 >> 16u) | (br5 << 16u))) + dot4U8Packed(q5, 2919301120u) + dot4U8Packed(q6, 3306636858u) + dot4U8Packed(q7, 1002891792u) + dot4U8Packed(q8, 2708258821u) + dot4U8Packed(q9, 572144457u) + dot4U8Packed(q10, 4110480345u) + dot4U8Packed(q11, 4078866195u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a5, (br11 << 24u)) + dot4U8Packed(a6, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a7, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a8, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a9, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a10, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(a11, ((br6 >> 8u) | (br5 << 24u))) + dot4U8Packed(q5, 16777216u) + dot4U8Packed(q6, 390478510u) + dot4U8Packed(q7, 3337228485u) + dot4U8Packed(q8, 1824523579u) + dot4U8Packed(q9, 440093089u) + dot4U8Packed(q10, 15980834u) + dot4U8Packed(q11, 512693237u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a6, br11) + dot4U8Packed(a7, br10) + dot4U8Packed(a8, br9) + dot4U8Packed(a9, br8) + dot4U8Packed(a10, br7) + dot4U8Packed(a11, br6) + dot4U8Packed(q6, 1178250753u) + dot4U8Packed(q7, 3926967575u) + dot4U8Packed(q8, 3221568454u) + dot4U8Packed(q9, 994681196u) + dot4U8Packed(q10, 4091093530u) + dot4U8Packed(q11, 2400449792u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[5] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a6, (br11 << 8u)) + dot4U8Packed(a7, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a8, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a9, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a10, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(a11, ((br7 >> 24u) | (br6 << 8u))) + dot4U8Packed(q6, 984482048u) + dot4U8Packed(q7, 281352006u) + dot4U8Packed(q8, 87803626u) + dot4U8Packed(q9, 1235315904u) + dot4U8Packed(q10, 3642890811u) + dot4U8Packed(q11, 334823667u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a6, (br11 << 16u)) + dot4U8Packed(a7, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a8, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a9, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a10, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(a11, ((br7 >> 16u) | (br6 << 16u))) + dot4U8Packed(q6, 2919301120u) + dot4U8Packed(q7, 3306636858u) + dot4U8Packed(q8, 1002891792u) + dot4U8Packed(q9, 2708258821u) + dot4U8Packed(q10, 572144457u) + dot4U8Packed(q11, 4110480345u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a6, (br11 << 24u)) + dot4U8Packed(a7, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a8, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a9, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a10, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(a11, ((br7 >> 8u) | (br6 << 24u))) + dot4U8Packed(q6, 16777216u) + dot4U8Packed(q7, 390478510u) + dot4U8Packed(q8, 3337228485u) + dot4U8Packed(q9, 1824523579u) + dot4U8Packed(q10, 440093089u) + dot4U8Packed(q11, 15980834u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a7, br11) + dot4U8Packed(a8, br10) + dot4U8Packed(a9, br9) + dot4U8Packed(a10, br8) + dot4U8Packed(a11, br7) + dot4U8Packed(q7, 1178250753u) + dot4U8Packed(q8, 3926967575u) + dot4U8Packed(q9, 3221568454u) + dot4U8Packed(q10, 994681196u) + dot4U8Packed(q11, 4091093530u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[6] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a7, (br11 << 8u)) + dot4U8Packed(a8, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a9, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a10, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(a11, ((br8 >> 24u) | (br7 << 8u))) + dot4U8Packed(q7, 984482048u) + dot4U8Packed(q8, 281352006u) + dot4U8Packed(q9, 87803626u) + dot4U8Packed(q10, 1235315904u) + dot4U8Packed(q11, 3642890811u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a7, (br11 << 16u)) + dot4U8Packed(a8, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a9, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a10, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(a11, ((br8 >> 16u) | (br7 << 16u))) + dot4U8Packed(q7, 2919301120u) + dot4U8Packed(q8, 3306636858u) + dot4U8Packed(q9, 1002891792u) + dot4U8Packed(q10, 2708258821u) + dot4U8Packed(q11, 572144457u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a7, (br11 << 24u)) + dot4U8Packed(a8, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a9, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a10, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(a11, ((br8 >> 8u) | (br7 << 24u))) + dot4U8Packed(q7, 16777216u) + dot4U8Packed(q8, 390478510u) + dot4U8Packed(q9, 3337228485u) + dot4U8Packed(q10, 1824523579u) + dot4U8Packed(q11, 440093089u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a8, br11) + dot4U8Packed(a9, br10) + dot4U8Packed(a10, br9) + dot4U8Packed(a11, br8) + dot4U8Packed(q8, 1178250753u) + dot4U8Packed(q9, 3926967575u) + dot4U8Packed(q10, 3221568454u) + dot4U8Packed(q11, 994681196u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[7] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a8, (br11 << 8u)) + dot4U8Packed(a9, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a10, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(a11, ((br9 >> 24u) | (br8 << 8u))) + dot4U8Packed(q8, 984482048u) + dot4U8Packed(q9, 281352006u) + dot4U8Packed(q10, 87803626u) + dot4U8Packed(q11, 1235315904u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a8, (br11 << 16u)) + dot4U8Packed(a9, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a10, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(a11, ((br9 >> 16u) | (br8 << 16u))) + dot4U8Packed(q8, 2919301120u) + dot4U8Packed(q9, 3306636858u) + dot4U8Packed(q10, 1002891792u) + dot4U8Packed(q11, 2708258821u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a8, (br11 << 24u)) + dot4U8Packed(a9, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a10, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(a11, ((br9 >> 8u) | (br8 << 24u))) + dot4U8Packed(q8, 16777216u) + dot4U8Packed(q9, 390478510u) + dot4U8Packed(q10, 3337228485u) + dot4U8Packed(q11, 1824523579u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a9, br11) + dot4U8Packed(a10, br10) + dot4U8Packed(a11, br9) + dot4U8Packed(q9, 1178250753u) + dot4U8Packed(q10, 3926967575u) + dot4U8Packed(q11, 3221568454u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[8] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a9, (br11 << 8u)) + dot4U8Packed(a10, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(a11, ((br10 >> 24u) | (br9 << 8u))) + dot4U8Packed(q9, 984482048u) + dot4U8Packed(q10, 281352006u) + dot4U8Packed(q11, 87803626u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a9, (br11 << 16u)) + dot4U8Packed(a10, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(a11, ((br10 >> 16u) | (br9 << 16u))) + dot4U8Packed(q9, 2919301120u) + dot4U8Packed(q10, 3306636858u) + dot4U8Packed(q11, 1002891792u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a9, (br11 << 24u)) + dot4U8Packed(a10, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(a11, ((br10 >> 8u) | (br9 << 24u))) + dot4U8Packed(q9, 16777216u) + dot4U8Packed(q10, 390478510u) + dot4U8Packed(q11, 3337228485u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a10, br11) + dot4U8Packed(a11, br10) + dot4U8Packed(q10, 1178250753u) + dot4U8Packed(q11, 3926967575u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[9] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a10, (br11 << 8u)) + dot4U8Packed(a11, ((br11 >> 24u) | (br10 << 8u))) + dot4U8Packed(q10, 984482048u) + dot4U8Packed(q11, 281352006u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a10, (br11 << 16u)) + dot4U8Packed(a11, ((br11 >> 16u) | (br10 << 16u))) + dot4U8Packed(q10, 2919301120u) + dot4U8Packed(q11, 3306636858u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a10, (br11 << 24u)) + dot4U8Packed(a11, ((br11 >> 8u) | (br10 << 24u))) + dot4U8Packed(q10, 16777216u) + dot4U8Packed(q11, 390478510u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c + dot4U8Packed(a11, br11) + dot4U8Packed(q11, 1178250753u);
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[10] = out32;
  }
  {
    var out32 = 0u;
    let s0 = c + dot4U8Packed(a11, (br11 << 8u)) + dot4U8Packed(q11, 984482048u);
    out32 = out32 | ((s0 & 0xffu) << 0u);
    c = s0 >> 8u;
    let s1 = c + dot4U8Packed(a11, (br11 << 16u)) + dot4U8Packed(q11, 2919301120u);
    out32 = out32 | ((s1 & 0xffu) << 8u);
    c = s1 >> 8u;
    let s2 = c + dot4U8Packed(a11, (br11 << 24u)) + dot4U8Packed(q11, 16777216u);
    out32 = out32 | ((s2 & 0xffu) << 16u);
    c = s2 >> 8u;
    let s3 = c;
    out32 = out32 | ((s3 & 0xffu) << 24u);
    c = s3 >> 8u;
    r.d[11] = out32;
  }
  return fq_cond_sub(r, c);
}
`;

const MUL_24X16_WGSL = /* wgsl */ `
fn fq_mul(a: Fq, b: Fq) -> Fq {
  var t0 = 0u; var t1 = 0u; var t2 = 0u; var t3 = 0u; var t4 = 0u; var t5 = 0u; var t6 = 0u; var t7 = 0u; var t8 = 0u; var t9 = 0u; var t10 = 0u; var t11 = 0u; var t12 = 0u; var t13 = 0u; var t14 = 0u; var t15 = 0u; var t16 = 0u; var t17 = 0u; var t18 = 0u; var t19 = 0u; var t20 = 0u; var t21 = 0u; var t22 = 0u; var t23 = 0u; var t24 = 0u;
  var a0 = a.d[0]; var a1 = a.d[1]; var a2 = a.d[2]; var a3 = a.d[3]; var a4 = a.d[4]; var a5 = a.d[5]; var a6 = a.d[6]; var a7 = a.d[7]; var a8 = a.d[8]; var a9 = a.d[9]; var a10 = a.d[10]; var a11 = a.d[11];
  let b0 = b.d[0]; let b1 = b.d[1]; let b2 = b.d[2]; let b3 = b.d[3]; let b4 = b.d[4]; let b5 = b.d[5]; let b6 = b.d[6]; let b7 = b.d[7]; let b8 = b.d[8]; let b9 = b.d[9]; let b10 = b.d[10]; let b11 = b.d[11];
  for (var i = 0u; i < 24u; i = i + 1u) {
    var ai = a0 & 0xffffu;
    if ((i & 1u) != 0u) { ai = a0 >> 16u; a0 = a1; a1 = a2; a2 = a3; a3 = a4; a4 = a5; a5 = a6; a6 = a7; a7 = a8; a8 = a9; a9 = a10; a10 = a11; }
    var c = 0u;
    { let s = t0 + ai * (b0 & 0xffffu) + c; t0 = s & 0xffffu; c = s >> 16u; }
    { let s = t1 + ai * (b0 >> 16u) + c; t1 = s & 0xffffu; c = s >> 16u; }
    { let s = t2 + ai * (b1 & 0xffffu) + c; t2 = s & 0xffffu; c = s >> 16u; }
    { let s = t3 + ai * (b1 >> 16u) + c; t3 = s & 0xffffu; c = s >> 16u; }
    { let s = t4 + ai * (b2 & 0xffffu) + c; t4 = s & 0xffffu; c = s >> 16u; }
    { let s = t5 + ai * (b2 >> 16u) + c; t5 = s & 0xffffu; c = s >> 16u; }
    { let s = t6 + ai * (b3 & 0xffffu) + c; t6 = s & 0xffffu; c = s >> 16u; }
    { let s = t7 + ai * (b3 >> 16u) + c; t7 = s & 0xffffu; c = s >> 16u; }
    { let s = t8 + ai * (b4 & 0xffffu) + c; t8 = s & 0xffffu; c = s >> 16u; }
    { let s = t9 + ai * (b4 >> 16u) + c; t9 = s & 0xffffu; c = s >> 16u; }
    { let s = t10 + ai * (b5 & 0xffffu) + c; t10 = s & 0xffffu; c = s >> 16u; }
    { let s = t11 + ai * (b5 >> 16u) + c; t11 = s & 0xffffu; c = s >> 16u; }
    { let s = t12 + ai * (b6 & 0xffffu) + c; t12 = s & 0xffffu; c = s >> 16u; }
    { let s = t13 + ai * (b6 >> 16u) + c; t13 = s & 0xffffu; c = s >> 16u; }
    { let s = t14 + ai * (b7 & 0xffffu) + c; t14 = s & 0xffffu; c = s >> 16u; }
    { let s = t15 + ai * (b7 >> 16u) + c; t15 = s & 0xffffu; c = s >> 16u; }
    { let s = t16 + ai * (b8 & 0xffffu) + c; t16 = s & 0xffffu; c = s >> 16u; }
    { let s = t17 + ai * (b8 >> 16u) + c; t17 = s & 0xffffu; c = s >> 16u; }
    { let s = t18 + ai * (b9 & 0xffffu) + c; t18 = s & 0xffffu; c = s >> 16u; }
    { let s = t19 + ai * (b9 >> 16u) + c; t19 = s & 0xffffu; c = s >> 16u; }
    { let s = t20 + ai * (b10 & 0xffffu) + c; t20 = s & 0xffffu; c = s >> 16u; }
    { let s = t21 + ai * (b10 >> 16u) + c; t21 = s & 0xffffu; c = s >> 16u; }
    { let s = t22 + ai * (b11 & 0xffffu) + c; t22 = s & 0xffffu; c = s >> 16u; }
    { let s = t23 + ai * (b11 >> 16u) + c; t23 = s & 0xffffu; c = s >> 16u; }
    t24 = c;
    let m = (0x10000u - t0) & 0xffffu; c = select(0u, 1u, t0 != 0u);
    { let s = t1 + c; t0 = s & 0xffffu; c = s >> 16u; }
    { let s = t2 + m * 49152u + c; t1 = s & 0xffffu; c = s >> 16u; }
    { let s = t3 + m * 34056u + c; t2 = s & 0xffffu; c = s >> 16u; }
    { let s = t4 + c; t3 = s & 0xffffu; c = s >> 16u; }
    { let s = t5 + m * 12288u + c; t4 = s & 0xffffu; c = s >> 16u; }
    { let s = t6 + m * 23876u + c; t5 = s & 0xffffu; c = s >> 16u; }
    { let s = t7 + m * 5899u + c; t6 = s & 0xffffu; c = s >> 16u; }
    { let s = t8 + m * 18432u + c; t7 = s & 0xffffu; c = s >> 16u; }
    { let s = t9 + m * 47625u + c; t8 = s & 0xffffu; c = s >> 16u; }
    { let s = t10 + m * 25135u + c; t9 = s & 0xffffu; c = s >> 16u; }
    { let s = t11 + m * 7923u + c; t10 = s & 0xffffu; c = s >> 16u; }
    { let s = t12 + m * 5007u + c; t11 = s & 0xffffu; c = s >> 16u; }
    { let s = t13 + m * 245u + c; t12 = s & 0xffffu; c = s >> 16u; }
    { let s = t14 + m * 55795u + c; t13 = s & 0xffffu; c = s >> 16u; }
    { let s = t15 + m * 6690u + c; t14 = s & 0xffffu; c = s >> 16u; }
    { let s = t16 + m * 18747u + c; t15 = s & 0xffffu; c = s >> 16u; }
    { let s = t17 + m * 27809u + c; t16 = s & 0xffffu; c = s >> 16u; }
    { let s = t18 + m * 1472u + c; t17 = s & 0xffffu; c = s >> 16u; }
    { let s = t19 + m * 50747u + c; t18 = s & 0xffffu; c = s >> 16u; }
    { let s = t20 + m * 4330u + c; t19 = s & 0xffffu; c = s >> 16u; }
    { let s = t21 + m * 6085u + c; t20 = s & 0xffffu; c = s >> 16u; }
    { let s = t22 + m * 14918u + c; t21 = s & 0xffffu; c = s >> 16u; }
    { let s = t23 + m * 430u + c; t22 = s & 0xffffu; c = s >> 16u; }
    t23 = t24 + c;
  }
  var r: Fq; var c = 0u;
  { let lo = t0 + c; let hi = t1 + (lo >> 16u); r.d[0] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t2 + c; let hi = t3 + (lo >> 16u); r.d[1] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t4 + c; let hi = t5 + (lo >> 16u); r.d[2] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t6 + c; let hi = t7 + (lo >> 16u); r.d[3] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t8 + c; let hi = t9 + (lo >> 16u); r.d[4] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t10 + c; let hi = t11 + (lo >> 16u); r.d[5] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t12 + c; let hi = t13 + (lo >> 16u); r.d[6] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t14 + c; let hi = t15 + (lo >> 16u); r.d[7] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t16 + c; let hi = t17 + (lo >> 16u); r.d[8] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t18 + c; let hi = t19 + (lo >> 16u); r.d[9] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t20 + c; let hi = t21 + (lo >> 16u); r.d[10] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  { let lo = t22 + c; let hi = t23 + (lo >> 16u); r.d[11] = (lo & 0xffffu) | ((hi & 0xffffu) << 16u); c = hi >> 16u; }
  return fq_cond_sub(r, c);
}
`;

const BUCKET_DIRECT_WGSL = /* wgsl */ `
struct Range { start: u32, count: u32, base_offset: u32, _pad: u32 }
@group(0) @binding(0) var<storage, read> bases: array<Pt>;
@group(0) @binding(1) var<storage, read> indices: array<u32>;
@group(0) @binding(2) var<storage, read> tasks: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> buckets: array<Bucket>;
@group(0) @binding(4) var<uniform> range: Range;
@group(0) @binding(5) var<storage, read_write> status: array<atomic<u32>>;

@compute @workgroup_size(${WORKGROUP})
fn bucket_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= range.count) { return; }
  let task = tasks[range.start + gid.x];
  let first = task.x; let count = task.y; let dest = task.z;
  var acc = Bucket(fq_zero(), fq_zero(), fq_zero(), fq_zero());
  var empty = true; var z_one = false;
  for (var k = 0u; k < count; k = k + 1u) {
    let raw = indices[first + k];
    let pt = bases[range.base_offset + (raw & 0x7fffffffu)];
    var qx = pt.x; var qy = pt.y;
    if ((raw & 0x80000000u) != 0u) { qy = fq_neg(qy); }
    if (empty) { acc = Bucket(qx, qy, fq_one(), fq_one()); empty = false; z_one = true; continue; }
    if (!z_one) { qx = fq_mul(qx, acc.zz); qy = fq_mul(qy, acc.zzz); }
    let h = fq_sub(qx, acc.x); let r = fq_sub(qy, acc.y);
    if (fq_is_zero(h)) {
      if (fq_is_zero(r)) { atomicStore(&status[0], 1u); return; }
      acc = Bucket(fq_zero(), fq_zero(), fq_zero(), fq_zero()); empty = true; z_one = false; continue;
    }
    let hh = fq_mul(h, h); let hhh = fq_mul(h, hh); let v = fq_mul(acc.x, hh);
    let x3 = fq_sub(fq_sub(fq_mul(r, r), hhh), fq_add(v, v));
    let y3 = fq_sub(fq_mul(r, fq_sub(v, x3)), fq_mul(acc.y, hhh));
    acc.x = x3; acc.y = y3;
    if (z_one) { acc.zz = hh; acc.zzz = hhh; z_one = false; }
    else { acc.zz = fq_mul(acc.zz, hh); acc.zzz = fq_mul(acc.zzz, hhh); }
  }
  buckets[dest] = acc;
}
`;

const BUCKET_SINGLE_WGSL = /* wgsl */ `
struct Range { start: u32, count: u32, base_offset: u32, _pad: u32 }
@group(0) @binding(0) var<storage, read> bases: array<Pt>;
@group(0) @binding(1) var<storage, read> indices: array<u32>;
@group(0) @binding(2) var<storage, read> tasks: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> buckets: array<Bucket>;
@group(0) @binding(4) var<uniform> range: Range;
@group(0) @binding(5) var<storage, read_write> status: array<atomic<u32>>;

@compute @workgroup_size(${WORKGROUP})
fn bucket_main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= range.count) { return; }
  let task = tasks[range.start + gid.x];
  let first = task.x; let count = task.y; let dest = task.z;
  var acc = Bucket(fq_zero(), fq_zero(), fq_zero(), fq_zero());
  var empty = true; var z_one = false;
  for (var k = 0u; k < count; k = k + 1u) {
    let raw = indices[first + k];
    let bidx = range.base_offset + (raw & 0x7fffffffu);
    let is_neg = (raw & 0x80000000u) != 0u;
    if (empty) {
      let pt = bases[bidx];
      var qy = pt.y; if (is_neg) { qy = fq_neg(qy); }
      acc = Bucket(pt.x, qy, fq_one(), fq_one()); empty = false; z_one = true; continue;
    }
    var a1 = fq_zero(); var a2 = fq_zero(); var a3 = fq_zero(); var a4 = fq_zero();
    var step = 0u;
    if (z_one) {
      let pt = bases[bidx];
      a1 = fq_sub(pt.x, acc.x);
      var qy = pt.y; if (is_neg) { qy = fq_neg(qy); }
      a2 = fq_sub(qy, acc.y);
      if (fq_is_zero(a1)) {
        if (fq_is_zero(a2)) { atomicStore(&status[0], 1u); return; }
        acc = Bucket(fq_zero(), fq_zero(), fq_zero(), fq_zero()); empty = true; z_one = false; continue;
      }
      step = 2u;
    }
    var done = false;
    while (!done) {
      var lhs = fq_zero(); var rhs = fq_zero();
      switch (step) {
        case 0u: { lhs = bases[bidx].x; rhs = acc.zz; }
        case 1u: { var qy = bases[bidx].y; if (is_neg) { qy = fq_neg(qy); } lhs = qy; rhs = acc.zzz; }
        case 2u: { lhs = a1; rhs = a1; }
        case 3u: { lhs = a1; rhs = a3; }
        case 4u: { lhs = acc.x; rhs = a3; }
        case 5u: { lhs = a2; rhs = a2; }
        case 6u: { lhs = a2; rhs = fq_sub(a1, acc.x); }
        case 7u: { lhs = acc.y; rhs = a4; }
        case 8u: { lhs = acc.zz; rhs = a3; }
        default: { lhs = acc.zzz; rhs = a4; }
      }
      let prod = fq_mul(lhs, rhs);
      switch (step) {
        case 0u: { a1 = fq_sub(prod, acc.x); step = 1u; }
        case 1u: {
          a2 = fq_sub(prod, acc.y);
          if (fq_is_zero(a1)) {
            if (fq_is_zero(a2)) { atomicStore(&status[0], 1u); return; }
            acc = Bucket(fq_zero(), fq_zero(), fq_zero(), fq_zero()); empty = true; z_one = false; done = true;
          } else { step = 2u; }
        }
        case 2u: { a3 = prod; step = 3u; }
        case 3u: { a4 = prod; step = 4u; }
        case 4u: { a1 = prod; step = 5u; }
        case 5u: { acc.x = fq_sub(fq_sub(prod, a4), fq_add(a1, a1)); step = 6u; }
        case 6u: { a2 = prod; step = 7u; }
        case 7u: {
          acc.y = fq_sub(a2, prod);
          if (z_one) { acc.zz = a3; acc.zzz = a4; z_one = false; done = true; }
          else { step = 8u; }
        }
        case 8u: { acc.zz = prod; step = 9u; }
        default: { acc.zzz = prod; done = true; }
      }
    }
  }
  buckets[dest] = acc;
}
`;

const NORM_WGSL = /* wgsl */ `
fn fq_gt(a: Fq, b: Fq) -> bool {
  for (var i = 11i; i >= 0i; i = i - 1i) {
    let idx = u32(i);
    if (a.d[idx] != b.d[idx]) { return a.d[idx] > b.d[idx]; }
  }
  return false;
}
fn fq_shr1(a: Fq) -> Fq {
  var r: Fq;
  for (var i = 0u; i < 11u; i = i + 1u) { r.d[i] = (a.d[i] >> 1u) | (a.d[i + 1u] << 31u); }
  r.d[11] = a.d[11] >> 1u;
  return r;
}
fn fq_shl1(a: Fq) -> Fq {
  var r: Fq;
  r.d[0] = a.d[0] << 1u;
  for (var i = 1u; i < 12u; i = i + 1u) { r.d[i] = (a.d[i] << 1u) | (a.d[i - 1u] >> 31u); }
  return r;
}
fn fq_sub_raw(a: Fq, b: Fq) -> Fq {
  var r: Fq; var bw = 0u;
  for (var i = 0u; i < 12u; i = i + 1u) {
    let s1 = a.d[i] - b.d[i]; let b1 = select(0u, 1u, a.d[i] < b.d[i]);
    let s2 = s1 - bw; let b2 = select(0u, 1u, s1 < bw);
    r.d[i] = s2; bw = b1 + b2;
  }
  return r;
}
fn fq_add_raw(a: Fq, b: Fq) -> Fq {
  var r: Fq; var c = 0u;
  for (var i = 0u; i < 12u; i = i + 1u) {
    let t1 = a.d[i] + b.d[i]; let c1 = select(0u, 1u, t1 < a.d[i]);
    let t2 = t1 + c; let c2 = select(0u, 1u, t2 < t1);
    r.d[i] = t2; c = c1 + c2;
  }
  return r;
}
fn fq_inv(a: Fq) -> Fq {
  if (fq_is_zero(a)) { return a; }
  var u = Fq(PW); var v = a;
  var r = fq_zero();
  var s = Fq(array<u32, 12>(1u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u,0u));
  var k = 0u;
  while (!fq_is_zero(v)) {
    if ((u.d[0] & 1u) == 0u) { u = fq_shr1(u); s = fq_shl1(s); }
    else if ((v.d[0] & 1u) == 0u) { v = fq_shr1(v); r = fq_shl1(r); }
    else if (fq_gt(u, v)) { u = fq_shr1(fq_sub_raw(u, v)); r = fq_add_raw(r, s); s = fq_shl1(s); }
    else { v = fq_shr1(fq_sub_raw(v, u)); s = fq_add_raw(s, r); r = fq_shl1(r); }
    k = k + 1u;
  }
  r = fq_cond_sub(r, 0u);
  r = fq_neg(r);
  var d = 768u - k;
  while (d >= 384u) { r = fq_mul(r, Fq(R2W)); d = d - 384u; }
  for (var i = 0u; i < d; i = i + 1u) { r = fq_add(r, r); }
  return r;
}

struct NormParams { bucket_slots: u32, norm_batch: u32, norm_chunks: u32, inv_batch: u32 }
@group(0) @binding(0) var<storage, read> buckets: array<Bucket>;
@group(0) @binding(1) var<storage, read_write> prefix: array<Fq>;
@group(0) @binding(2) var<storage, read_write> cacc: array<Fq>;
@group(0) @binding(3) var<storage, read_write> out_pts: array<Pt>;
@group(0) @binding(4) var<uniform> np: NormParams;
@group(0) @binding(5) var<storage, read_write> status: array<atomic<u32>>;

@compute @workgroup_size(${WORKGROUP})
fn norm_prefix(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cid = gid.x;
  if (cid >= np.norm_chunks) { return; }
  let start = cid * np.norm_batch;
  let end = min(start + np.norm_batch, np.bucket_slots);
  var acc = fq_one();
  for (var i = start; i < end; i = i + 1u) {
    prefix[i] = acc;
    let b = buckets[i];
    if (!fq_is_zero(b.zzz)) { acc = fq_mul(acc, b.zzz); }
  }
  cacc[cid] = acc;
}

@compute @workgroup_size(${WORKGROUP})
fn norm_invert(@builtin(global_invocation_id) gid: vec3<u32>) {
  let start = gid.x * np.inv_batch;
  if (start >= np.norm_chunks) { return; }
  let end = min(start + np.inv_batch, np.norm_chunks);
  let len = end - start;
  var pref: array<Fq, ${INV_BATCH}>;
  var vals: array<Fq, ${INV_BATCH}>;
  var acc = fq_one();
  for (var i = 0u; i < len; i = i + 1u) {
    pref[i] = acc;
    let v = cacc[start + i];
    vals[i] = v;
    if (!fq_is_zero(v)) { acc = fq_mul(acc, v); }
  }
  var inv_acc = fq_inv(acc);
  for (var ii = len; ii > 0u; ii = ii - 1u) {
    let i = ii - 1u;
    let v = vals[i];
    if (fq_is_zero(v)) { cacc[start + i] = fq_zero(); }
    else { cacc[start + i] = fq_mul(inv_acc, pref[i]); inv_acc = fq_mul(inv_acc, v); }
  }
  if (np.bucket_slots == 0xffffffffu) { atomicStore(&status[0], 1u); }
  if (np.bucket_slots == 0xfffffffeu) { prefix[0] = fq_zero(); }
}

@compute @workgroup_size(${WORKGROUP})
fn norm_finish(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cid = gid.x;
  if (cid >= np.norm_chunks) { return; }
  let start = cid * np.norm_batch;
  let end = min(start + np.norm_batch, np.bucket_slots);
  var inv_acc = cacc[cid];
  for (var ii = end; ii > start; ii = ii - 1u) {
    let idx = ii - 1u;
    let b = buckets[idx];
    if (fq_is_zero(b.zzz)) { out_pts[idx] = Pt(fq_zero(), fq_zero()); continue; }
    let inv_zzz = fq_mul(inv_acc, prefix[idx]);
    inv_acc = fq_mul(inv_acc, b.zzz);
    let inv_z = fq_mul(inv_zzz, b.zz);
    let inv_zz = fq_mul(inv_z, inv_z);
    out_pts[idx] = Pt(fq_mul(b.x, inv_zz), fq_mul(b.y, inv_zzz));
  }
}
`;

export function bucketShader(profile: GpuProfile = "desktopDp4a"): string {
  return profile === "mobile24x16"
    ? COMMON_WGSL + MUL_24X16_WGSL + BUCKET_DIRECT_WGSL
    : COMMON_WGSL + MUL_DP4A_WGSL + BUCKET_SINGLE_WGSL;
}

export function normalizeShader(): string {
  return COMMON_WGSL + MUL_24X16_WGSL + NORM_WGSL;
}
