/**
 * The shader that sums points of BLS12-377 into partial buckets, unrolled into 13-bit limbs.
 *
 * Shaders have only 32-bit integers. Products of 13-bit limbs leave room for a whole multiplication before any carry:
 * 60 products of 26 bits stay below 2^32. Elements are in Montgomery form with a radix of 2^390, 13 bits more than the
 * modulus has, so sums of a few elements need no reduction.
 */

const BITS = 13;
const LIMBS = 30;
const P = 0x01ae3a4617c510eac63b05c06ca1493b1a22d9f300f5138f1ef3622fba094800170b5d44300000008508c00000000001n;

/** Invocations in a workgroup. */
export const WORKGROUP = 64;
/** 32-bit words of a partial sum: X, Y, ZZ and ZZZ. */
export const SUM_WORDS = 48;

const limbs = (value: bigint) =>
  Array.from({ length: LIMBS }, (_, i) => Number((value >> BigInt(i * BITS)) & ((1n << BigInt(BITS)) - 1n)));
const each = (line: (i: number) => string, from = 0, to = LIMBS) =>
  Array.from({ length: to - from }, (_, i) => line(from + i)).join("\n");

/** Turns limbs whose carries are pending, `s0` and up, into an element. */
const settle = `
  var r: Fe;
  ${each((i) => (i === 0 ? `r[0] = s0 & 8191u; var c = s0 >> 13u;` : `c += s${i}; r[${i}] = c & 8191u; c >>= 13u;`))}
  return r;`;

/** `(a + times * p) - b`. The result is below the bound of `a` plus `times * p`, and must not be negative. */
const subtract = (times: number) => {
  const p = limbs(P * BigInt(times));
  return `
fn sub${times}(a: ptr<function, Fe>, b: ptr<function, Fe>) -> Fe {
  var r: Fe;
  var c = 0i;
  ${each((i) => `c += i32((*a)[${i}] + ${p[i]}u) - i32((*b)[${i}]); r[${i}] = u32(c) & 8191u; c >>= 13u;`)}
  return r;
}`;
};

/** Reads limb `i` of the element whose 12 words start at `at`. */
const readLimb = (i: number) => {
  const word = Math.floor((i * BITS) / 32);
  const shift = (i * BITS) % 32;
  const low = `(bases[at + ${word}u] >> ${shift}u)`;
  const high = shift > 32 - BITS && word < 11 ? ` | (bases[at + ${word + 1}u] << ${32 - shift}u)` : "";
  return `r[${i}] = (${low}${high}) & 8191u;`;
};

/** Writes word `k` of an element to `at + k`. */
const writeWord = (k: number) => {
  const parts = [];
  for (let i = 0; i < LIMBS; i++) {
    const shift = i * BITS - k * 32;
    if (shift <= -BITS || shift >= 32) continue;
    parts.push(shift >= 0 ? `((*a)[${i}] << ${shift}u)` : `((*a)[${i}] >> ${-shift}u)`);
  }
  return `sums[at + ${k}u] = ${parts.join(" | ")};`;
};

export function bucketShader(): string {
  const p = limbs(P);
  const one = limbs((1n << BigInt(BITS * LIMBS)) % P);
  if (p[0] !== 1) throw new Error("The reduction assumes that p is 1 modulo 2^13");
  return `
alias Fe = array<u32, ${LIMBS}>;
struct Range { first: u32, end: u32 }
@group(0) @binding(0) var<storage, read> bases: array<u32>;
@group(0) @binding(1) var<storage, read> index: array<u32>;
@group(0) @binding(2) var<storage, read> tasks: array<vec2<u32>>;
@group(0) @binding(3) var<storage, read_write> sums: array<u32>;
@group(0) @binding(4) var<uniform> range: Range;

// Both factors' limbs are below 2^13, and their product below 2^13 p^2. The result is below 2 p.
fn mul(a: ptr<function, Fe>, b: ptr<function, Fe>) -> Fe {
  ${each((i) => `var s${i} = 0u; let b${i} = (*b)[${i}];`)}
  for (var i = 0u; i < ${LIMBS}u; i++) {
    let x = (*a)[i];
    let t = s0 + x * b0;
    // p is 1 modulo 2^13, so this multiple of it clears the lowest limb.
    let q = (0u - t) & 8191u;
    let carry = (t + q) >> 13u;
    ${each((j) => `s${j - 1} = s${j} + x * b${j}${p[j] ? ` + q * ${p[j]}u` : ""}${j === 1 ? " + carry" : ""};`, 1)}
    s${LIMBS - 1} = 0u;
  }
  ${settle}
}
${[1, 2, 4, 8].map(subtract).join("\n")}

// a - b - 2 c + 6 p
fn sub_three(a: ptr<function, Fe>, b: ptr<function, Fe>, d: ptr<function, Fe>) -> Fe {
  var r: Fe;
  var c = 0i;
  ${each((i) => `c += i32((*a)[${i}] + ${limbs(P * 6n)[i]}u) - i32((*b)[${i}] + 2u * (*d)[${i}]); r[${i}] = u32(c) & 8191u; c >>= 13u;`)}
  return r;
}

fn read_element(at: u32) -> Fe {
  var r: Fe;
  ${each(readLimb)}
  return r;
}

fn write_element(at: u32, a: ptr<function, Fe>) {
  ${each(writeWord, 0, 12)}
}

// Sums the points tasks[t].x .. tasks[t].x + tasks[t].y of the index, in coordinates (X, Y, ZZ, ZZZ) with x = X / ZZ
// and y = Y / ZZZ. A sum that meets a point with its own x coordinate ends up with ZZ = 0, which the caller checks.
@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let task = range.first + id.x;
  if (task >= range.end) { return; }
  let first = tasks[task].x;
  let end = first + tasks[task].y;
  var zero: Fe;
  var x: Fe;
  var y: Fe;
  var zz: Fe;
  ${each((i) => `zz[${i}] = ${one[i]}u;`)}
  var zzz = zz;
  for (var k = first; k < end; k++) {
    let point = index[k];
    let at = (point & 0x7fffffffu) * 24u;
    var px = read_element(at);
    var py = read_element(at + 12u);
    if ((point >> 31u) != 0u) { py = sub1(&zero, &py); }
    if (k == first) {
      x = px;
      y = py;
      continue;
    }
    // Bounds, in multiples of p: x < 8, y < 4, zz and zzz < 2.
    var u = mul(&px, &zz);
    var s = mul(&py, &zzz);
    var h = sub8(&u, &x);
    var r = sub4(&s, &y);
    var hh = mul(&h, &h);
    var hhh = mul(&h, &hh);
    var v = mul(&x, &hh);
    var rr = mul(&r, &r);
    x = sub_three(&rr, &hhh, &v);
    var d = sub8(&v, &x);
    var e = mul(&d, &r);
    var f = mul(&hhh, &y);
    y = sub2(&e, &f);
    zz = mul(&zz, &hh);
    zzz = mul(&zzz, &hhh);
  }
  let to = task * ${SUM_WORDS}u;
  write_element(to, &x);
  write_element(to + 12u, &y);
  write_element(to + 24u, &zz);
  write_element(to + 36u, &zzz);
}
`;
}
