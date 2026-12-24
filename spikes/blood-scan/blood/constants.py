#!/usr/bin/env python3
"""Writes constants.blood: the Sinsemilla generators, derived from the Zcash protocol specification.

Uses affine arithmetic on Python integers, so that it shares nothing with the Blood code that it feeds.
"""
from hashlib import blake2b

P = 2**254 + 0x224698FC094CF91B992D30ED00000001
ISO_A = 0x18354A2EB0EA8C9C49BE2D7258370742B74134581A27A59F92BB4B0B657A014B
ISO_B = 1265
Z = -13 % P


# As in scalar.blood and fp.blood.
ORBITS = [(1, 0), (1, -1), (2, -1), (1, -2), (3, 0), (3, -1), (1, -3), (2, -3)]
ZETA = 0x12CCCA834ACDBA712CAAD5DC57AAB1B01D1F8BD237AD31491DAD5EBDFDFE4AB9


def sqrt(n):
    """Tonelli-Shanks; None for a non-residue."""
    if pow(n, (P - 1) // 2, P) != 1:
        return None if n else 0
    t = (P - 1) >> 32
    c, x, b, m = pow(5, t, P), pow(n, (t + 1) // 2, P), pow(n, t, P), 32
    while b != 1:
        i, s = 0, b
        while s != 1:
            i, s = i + 1, s * s % P
        g = pow(c, 1 << (m - i - 1), P)
        c, x, b, m = g * g % P, x * g % P, b * g * g % P, i
    return x


def add(p, q, a):
    if p is None or q is None:
        return p or q
    if p[0] == q[0]:
        if (p[1] + q[1]) % P == 0:
            return None
        slope = (3 * p[0] ** 2 + a) * pow(2 * p[1], -1, P)
    else:
        slope = (q[1] - p[1]) * pow(q[0] - p[0], -1, P)
    x = (slope * slope - p[0] - q[0]) % P
    return x, (slope * (p[0] - x) - p[1]) % P


def hash_to_field(domain, message):
    suffix = domain + b"-pallas_XMD:BLAKE2b_SSWU_RO_"
    suffix += bytes([len(suffix)])
    b0 = blake2b(bytes(128) + message + b"\0\x80\0" + suffix).digest()
    b1 = blake2b(b0 + b"\1" + suffix).digest()
    b2 = blake2b(bytes(x ^ y for x, y in zip(b0, b1)) + b"\2" + suffix).digest()
    return int.from_bytes(b1, "big") % P, int.from_bytes(b2, "big") % P


def map_to_iso_curve(u):
    zu2 = Z * u * u % P
    tv = (zu2 * zu2 + zu2) % P
    x = -ISO_B * pow(ISO_A, -1, P) * (1 + pow(tv, -1, P)) % P if tv else ISO_B * pow(Z * ISO_A, -1, P) % P
    y = sqrt((x**3 + ISO_A * x + ISO_B) % P)
    if y is None:
        x = zu2 * x % P
        y = sqrt((x**3 + ISO_A * x + ISO_B) % P)
    return x, y if y % 2 == u % 2 else P - y


def isogeny_kernel():
    """The x of the kernel: the root of the 3-division polynomial for which Velu's curve is y^2 = x^3 + 5 c^6."""
    # Velu: for a kernel {O, (x, +-y)}, a' = a - 5 t and b' = b - 7 w with t = 6 x^2 + 2 a and w = 4 y^2 + x t.
    # a' = 0 gives 30 x^2 = -9 a.
    x = sqrt(-9 * ISO_A * pow(30, -1, P) % P)
    for x in (x, P - x):
        if (3 * x**4 + 6 * ISO_A * x**2 + 12 * ISO_B * x - ISO_A**2) % P == 0:
            return x
    raise AssertionError("no kernel")


KERNEL = isogeny_kernel()
T = (6 * KERNEL**2 + 2 * ISO_A) % P
U = 4 * (KERNEL**3 + ISO_A * KERNEL + ISO_B) % P
# The image is y^2 = x^3 + b', and (x / 9, y / 27) takes it to Pallas.
assert (ISO_B - 7 * (U + KERNEL * T)) % P == 5 * 3**6 % P


def isogeny(p):
    x, y = p
    d = pow(x - KERNEL, -1, P)
    image_x = x + T * d + U * d**2
    image_y = y * (1 - T * d**2 - 2 * U * d**3)
    return image_x * pow(9, -1, P) % P, image_y * pow(27, -1, P) % P


def group_hash(domain, message):
    points = [map_to_iso_curve(u) for u in hash_to_field(domain, message)]
    x, y = isogeny(add(*points, ISO_A))
    assert (y * y - x**3 - 5) % P == 0
    return x, y


def blood(point):
    return f"Affine {{ x: {element(point[0])}, y: {element(point[1])} }}"


def element(x):
    x = x * 2**256 % P
    return "Fp { " + ", ".join(f"{n}: {x >> 64 * i & 2**64 - 1:#x}" for i, n in enumerate("abcd")) + " }"


def times(k, p):
    """k * p for a small integer k."""
    p, r = (p[0], p[1] if k > 0 else -p[1] % P), None
    for _ in range(abs(k)):
        r = add(r, p, 0)
    return r


def endo(p):
    return ZETA * p[0] % P, p[1]


NOTE_COMMIT = b"z.cash:Orchard-NoteCommit"
R = group_hash(NOTE_COMMIT + b"-r", b"")
MULTIPLES = [add(times(a, R), times(b, endo(R)), 0) for a, b in ORBITS]

print("/// Written by constants.py. A test derives every value again in Blood.")
print("namespace zscan\n")
print("/// Where the hash of a note commitment starts.")
print(f"const NOTE_COMMIT_Q: Affine = {blood(group_hash(b'z.cash:SinsemillaQ', NOTE_COMMIT + b'-M'))}")
print("/// The base for the randomness of a note commitment.")
print(f"const NOTE_COMMIT_R: Affine = {blood(R)}")
print("/// The columns of Windows for that base.")
print("const NOTE_COMMIT_R_XS: [Fp; 24] = [")
for e in range(3):
    for x, _ in MULTIPLES:
        print(f"    {element(pow(ZETA, e, P) * x % P)},")
print("]")
print("const NOTE_COMMIT_R_YS: [Fp; 8] = [")
for _, y in MULTIPLES:
    print(f"    {element(y)},")
print("]")
print("/// The Sinsemilla generator for each ten-bit word.")
print("const SINSEMILLA_S: [Affine; 1024] = [")
for j in range(1024):
    print(f"    {blood(group_hash(b'z.cash:SinsemillaS', j.to_bytes(4, 'little')))},")
print("]")
