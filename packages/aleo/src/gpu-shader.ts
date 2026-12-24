/**
 * The shader that sums points of BLS12-377 into buckets and reduces each window's buckets into partial weighted sums,
 * unrolled into 13-bit limbs.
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
/** 32-bit words of a point in XYZZ coordinates: X, Y, ZZ and ZZZ. */
export const SUM_WORDS = 48;
/** Additions per submission. More would keep the screen, which shares the GPU, from being drawn for too long. */
export const ADDITIONS = 1 << 18;
/** What adding two sums costs, in additions of a point to a sum, which is what buckets are made of. */
export const SUM_ADDITION = 1.5;

/**
 * Splits entries `first` to `end` of the chunks into submissions of at most `ADDITIONS`, or of one workgroup if that takes
 * more. A workgroup takes as long as its longest entry, each of whose steps is `perStep` additions.
 */
export function* reductions(chunks: Uint32Array, first: number, end: number, perStep: number): Generator<[number, number]> {
  let from = first;
  let cost = 0;
  for (let group = first; group < end; group += WORKGROUP) {
    let longest = 0;
    for (let i = group; i < Math.min(end, group + WORKGROUP); i++) longest = Math.max(longest, chunks[i * 4 + 1]!);
    const more = WORKGROUP * longest * perStep;
    if (group > from && cost + more > ADDITIONS) {
      yield [from, group];
      from = group;
      cost = 0;
    }
    cost += more;
  }
  if (end > from) yield [from, end];
}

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

/** Reads limb `i` of the element whose 12 words start at `at` in `buf`. */
const readLimb = (buf: string, i: number) => {
  const word = Math.floor((i * BITS) / 32);
  const shift = (i * BITS) % 32;
  const low = `(${buf}[at + ${word}u] >> ${shift}u)`;
  const high = shift > 32 - BITS && word < 11 ? ` | (${buf}[at + ${word + 1}u] << ${32 - shift}u)` : "";
  return `r[${i}] = (${low}${high}) & 8191u;`;
};

/** Writes word `k` of an element to `buf[at + k]`. */
const writeWord = (buf: string, k: number) => {
  const parts = [];
  for (let i = 0; i < LIMBS; i++) {
    const shift = i * BITS - k * 32;
    if (shift <= -BITS || shift >= 32) continue;
    parts.push(shift >= 0 ? `((*a)[${i}] << ${shift}u)` : `((*a)[${i}] >> ${-shift}u)`);
  }
  return `${buf}[at + ${k}u] = ${parts.join(" | ")};`;
};

export function bucketShader(): string {
  const p = limbs(P);
  const one = limbs((1n << BigInt(BITS * LIMBS)) % P);
  if (p[0] !== 1 || p[1] !== 0 || p[2] !== 0) throw new Error("The reduction assumes that p is 1 modulo 2^39");
  return `
alias Fe = array<u32, ${LIMBS}>;
struct Point {
  x: Fe,
  y: Fe,
  zz: Fe,
  zzz: Fe,
  empty: bool,
}
// Entries from first up to end are one submission. Each pass says what param is; results are numbered from origin.
struct Range { first: u32, end: u32, param: u32, origin: u32 }
@group(0) @binding(0) var<storage, read> bases: array<u32>;
@group(0) @binding(1) var<storage, read> index: array<u32>;
@group(0) @binding(2) var<storage, read> tasks: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> buckets: array<u32>;
@group(0) @binding(4) var<uniform> range: Range;
@group(0) @binding(5) var<storage, read_write> status: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read> chunks: array<vec4<u32>>;
@group(0) @binding(7) var<storage, read_write> partials: array<u32>;
@group(0) @binding(8) var<uniform> reduce_range: Range;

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

fn add2(a: ptr<function, Fe>) -> Fe {
  var r: Fe;
  var c = 0u;
  ${each((i) => `c += 2u * (*a)[${i}]; r[${i}] = c & 8191u; c >>= 13u;`)}
  return r;
}

fn add3(a: ptr<function, Fe>) -> Fe {
  var r: Fe;
  var c = 0u;
  ${each((i) => `c += 3u * (*a)[${i}]; r[${i}] = c & 8191u; c >>= 13u;`)}
  return r;
}

// a - 2 b + 4 p
fn sub_two(a: ptr<function, Fe>, b: ptr<function, Fe>) -> Fe {
  var r: Fe;
  var c = 0i;
  ${each((i) => `c += i32((*a)[${i}] + ${limbs(P * 4n)[i]}u) - i32(2u * (*b)[${i}]); r[${i}] = u32(c) & 8191u; c >>= 13u;`)}
  return r;
}

// a - b - 2 d + 6 p
fn sub_three(a: ptr<function, Fe>, b: ptr<function, Fe>, d: ptr<function, Fe>) -> Fe {
  var r: Fe;
  var c = 0i;
  ${each((i) => `c += i32((*a)[${i}] + ${limbs(P * 6n)[i]}u) - i32((*b)[${i}] + 2u * (*d)[${i}]); r[${i}] = u32(c) & 8191u; c >>= 13u;`)}
  return r;
}

// Whether a settled element below 16 p is zero modulo p. Since p = 1 mod 2^39, limbs 1 and 2 of k * p are zero for k < 16.
fn is_zero_mod_p(a: ptr<function, Fe>) -> bool {
  if (((*a)[1] | (*a)[2]) != 0u) { return false; }
  let k = (*a)[0];
  if (k >= 16u) { return false; }
  var c = 0u;
  ${each((i) => `c += k * ${p[i]}u; if ((*a)[${i}] != (c & 8191u)) { return false; } c >>= 13u;`, 1)}
  return c == 0u;
}

// XYZZ point doubling (a = 0). Input bounds: x < 8p, y < 4p, zz < 2p, zzz < 2p.
fn dbl_xyzz(acc: ptr<function, Point>) {
  if (is_zero_mod_p(&(*acc).y)) {
    (*acc).empty = true;
    return;
  }
  var u = add2(&(*acc).y);
  var v = mul(&u, &u);
  var w = mul(&u, &v);
  var s = mul(&(*acc).x, &v);
  var xx = mul(&(*acc).x, &(*acc).x);
  var m = add3(&xx);
  var mm = mul(&m, &m);
  var x3 = sub_two(&mm, &s);
  var d = sub8(&s, &x3);
  var e = mul(&m, &d);
  var f = mul(&w, &(*acc).y);
  (*acc).x = x3;
  (*acc).y = sub2(&e, &f);
  (*acc).zz = mul(&v, &(*acc).zz);
  (*acc).zzz = mul(&w, &(*acc).zzz);
}

// Complete XYZZ + XYZZ addition into acc.
fn add_xyzz(
  acc: ptr<function, Point>,
  qx: ptr<function, Fe>,
  qy: ptr<function, Fe>,
  qzz: ptr<function, Fe>,
  qzzz: ptr<function, Fe>,
) {
  if ((*acc).empty) {
    (*acc).x = *qx;
    (*acc).y = *qy;
    (*acc).zz = *qzz;
    (*acc).zzz = *qzzz;
    (*acc).empty = false;
    return;
  }
  var u1 = mul(&(*acc).x, qzz);
  var u2 = mul(qx, &(*acc).zz);
  var s1 = mul(&(*acc).y, qzzz);
  var s2 = mul(qy, &(*acc).zzz);
  var h = sub2(&u2, &u1);
  var r = sub2(&s2, &s1);
  if (is_zero_mod_p(&h)) {
    if (is_zero_mod_p(&r)) {
      dbl_xyzz(acc);
    } else {
      (*acc).empty = true;
    }
    return;
  }
  var hh = mul(&h, &h);
  var hhh = mul(&h, &hh);
  var v = mul(&u1, &hh);
  var rr = mul(&r, &r);
  var x3 = sub_three(&rr, &hhh, &v);
  var d = sub8(&v, &x3);
  var e = mul(&d, &r);
  var f = mul(&hhh, &s1);
  (*acc).x = x3;
  (*acc).y = sub2(&e, &f);
  var z12 = mul(&(*acc).zz, qzz);
  var zzz12 = mul(&(*acc).zzz, qzzz);
  (*acc).zz = mul(&z12, &hh);
  (*acc).zzz = mul(&zzz12, &hhh);
}

fn read_base(at: u32) -> Fe {
  var r: Fe;
  ${each((i) => readLimb("bases", i))}
  return r;
}

fn read_bucket(at: u32) -> Fe {
  var r: Fe;
  ${each((i) => readLimb("buckets", i))}
  return r;
}

fn write_bucket(at: u32, a: ptr<function, Fe>) {
  ${each((k) => writeWord("buckets", k), 0, 12)}
}

fn write_partial(at: u32, a: ptr<function, Fe>) {
  ${each((k) => writeWord("partials", k), 0, 12)}
}

fn write_zero_partial(at: u32) {
  for (var k = 0u; k < ${SUM_WORDS}u; k++) {
    partials[at + k] = 0u;
  }
}

fn bucket_nonempty(at: u32) -> bool {
  let zz = at + 24u;
  return (buckets[zz] | buckets[zz + 1u] | buckets[zz + 2u] | buckets[zz + 3u]
        | buckets[zz + 4u] | buckets[zz + 5u] | buckets[zz + 6u] | buckets[zz + 7u]
        | buckets[zz + 8u] | buckets[zz + 9u] | buckets[zz + 10u] | buckets[zz + 11u]) != 0u;
}

// Sums the points tasks[t].x .. tasks[t].x + tasks[t].y of the index into bucket tasks[t].z, in coordinates (X, Y, ZZ, ZZZ)
// with x = X / ZZ and y = Y / ZZZ. Buckets start out as zeros, which stand for the identity. If a point meets itself, which
// needs another formula, status[0] says that the threads have to do this multiplication.
@compute @workgroup_size(${WORKGROUP})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let task = range.first + id.x;
  if (task >= range.end) { return; }
  let t = tasks[task];
  let first = t.x;
  let end = first + t.y;
  let dest = t.z;
  let base_offset = range.param;
  var zero: Fe;
  var one: Fe;
  ${each((i) => `one[${i}] = ${one[i]}u;`)}
  var x: Fe;
  var y: Fe;
  var zz = one;
  var zzz = one;
  var empty = true;
  var z_one = false;
  for (var k = first; k < end; k++) {
    let point = index[k];
    let at = (base_offset + (point & 0x7fffffffu)) * 24u;
    var px = read_base(at);
    var py = read_base(at + 12u);
    if ((point >> 31u) != 0u) { py = sub1(&zero, &py); }
    if (empty) {
      x = px;
      y = py;
      zz = one;
      zzz = one;
      empty = false;
      z_one = true;
      continue;
    }
    var u: Fe;
    var s: Fe;
    if (z_one) {
      u = px;
      s = py;
    } else {
      u = mul(&px, &zz);
      s = mul(&py, &zzz);
    }
    // Bounds, in multiples of p: x < 8, y < 4, zz and zzz < 2.
    var h = sub8(&u, &x);
    var r = sub4(&s, &y);
    if (is_zero_mod_p(&h)) {
      if (is_zero_mod_p(&r)) {
        atomicStore(&status[0], 1u);
        return;
      }
      empty = true;
      z_one = false;
      continue;
    }
    var hh = mul(&h, &h);
    var hhh = mul(&h, &hh);
    var v = mul(&x, &hh);
    var rr = mul(&r, &r);
    x = sub_three(&rr, &hhh, &v);
    var d = sub8(&v, &x);
    var e = mul(&d, &r);
    var f = mul(&hhh, &y);
    y = sub2(&e, &f);
    if (z_one) {
      zz = hh;
      zzz = hhh;
      z_one = false;
    } else {
      zz = mul(&zz, &hh);
      zzz = mul(&zzz, &hhh);
    }
  }
  if (!empty) {
    let to = dest * ${SUM_WORDS}u;
    write_bucket(to, &x);
    write_bucket(to + 12u, &y);
    write_bucket(to + 24u, &zz);
    write_bucket(to + 36u, &zzz);
  }
}

// With param = 1, adds the chunks[i].y buckets from chunks[i].x on into bucket chunks[i].z, which was split into them.
// Otherwise reduces that many buckets to their sum and the sum of i + 1 times the i-th. Both share one call of add_xyzz,
// since shader compilers put a copy of it wherever it is called.
@compute @workgroup_size(${WORKGROUP})
fn reduce_main(@builtin(global_invocation_id) id: vec3<u32>) {
  let idx = reduce_range.first + id.x;
  if (idx >= reduce_range.end) { return; }
  let ch = chunks[idx];
  let start = ch.x;
  let len = ch.y;
  let is_merge = reduce_range.param != 0u;
  var run: Point;
  run.empty = true;
  var tri: Point;
  tri.empty = true;
  var step = 0u;
  for (var i = 0u; i < len; ) {
    var dst: Point;
    var qx: Fe;
    var qy: Fe;
    var qzz: Fe;
    var qzzz: Fe;
    var do_add = false;
    if (step == 0u) {
      let b = select(start + len - 1u - i, start + i, is_merge);
      let at = b * ${SUM_WORDS}u;
      if (bucket_nonempty(at)) {
        qx = read_bucket(at);
        qy = read_bucket(at + 12u);
        qzz = read_bucket(at + 24u);
        qzzz = read_bucket(at + 36u);
        dst = run;
        do_add = true;
      }
    } else if (!run.empty) {
      qx = run.x;
      qy = run.y;
      qzz = run.zz;
      qzzz = run.zzz;
      dst = tri;
      do_add = true;
    }
    if (do_add) {
      add_xyzz(&dst, &qx, &qy, &qzz, &qzzz);
      if (step == 0u) { run = dst; } else { tri = dst; }
    }
    if (is_merge) {
      i++;
    } else if (step == 0u) {
      step = 1u;
    } else {
      step = 0u;
      i++;
    }
  }
  if (is_merge) {
    if (!run.empty) {
      let to = ch.z * ${SUM_WORDS}u;
      write_bucket(to, &run.x);
      write_bucket(to + 12u, &run.y);
      write_bucket(to + 24u, &run.zz);
      write_bucket(to + 36u, &run.zzz);
    }
    return;
  }
  let out_idx = idx - reduce_range.origin;
  let run_to = (2u * out_idx) * ${SUM_WORDS}u;
  if (run.empty) {
    write_zero_partial(run_to);
  } else {
    write_partial(run_to, &run.x);
    write_partial(run_to + 12u, &run.y);
    write_partial(run_to + 24u, &run.zz);
    write_partial(run_to + 36u, &run.zzz);
  }
  let tri_to = (2u * out_idx + 1u) * ${SUM_WORDS}u;
  if (tri.empty) {
    write_zero_partial(tri_to);
  } else {
    write_partial(tri_to, &tri.x);
    write_partial(tri_to + 12u, &tri.y);
    write_partial(tri_to + 24u, &tri.zz);
    write_partial(tri_to + 36u, &tri.zzz);
  }
}
`;
}
