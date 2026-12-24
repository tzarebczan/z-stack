import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ADDITIONS, WORKGROUP, reductions } from "../src/gpu-shader";

/** Entries as the shader reads them, of which only the lengths matter here. */
const entries = (lengths: number[]) => new Uint32Array(lengths.flatMap((length) => [0, length, 0, 0]));

describe("GPU submissions", () => {
  const cost = (lengths: number[], [first, end]: [number, number], perStep: number) => {
    let sum = 0;
    for (let i = first; i < end; i += WORKGROUP) sum += WORKGROUP * Math.max(...lengths.slice(i, Math.min(end, i + WORKGROUP)));
    return sum * perStep;
  };

  it("do every entry once, in order, and stay within the limit", () => {
    const cases: [number[], number][] = [
      [Array(16 * 512).fill(64), 3],
      [Array(16 * 512).fill(128), 3],
      [Array.from({ length: 5000 }, (_, i) => 2 + ((i * 7919) % 300)), 1.5],
      [Array(WORKGROUP + 1).fill(1), 1.5],
    ];
    for (const [lengths, perStep] of cases)
      for (const first of [0, 37]) {
        const parts = [...reductions(entries(lengths), first, lengths.length, perStep)];
        assert.equal(parts[0]![0], first);
        assert.equal(parts.at(-1)![1], lengths.length);
        parts.slice(1).forEach((part, i) => assert.equal(part[0], parts[i]![1]));
        for (const part of parts) assert.ok(cost(lengths, part, perStep) <= ADDITIONS);
      }
  });

  it("give a workgroup over the limit a submission of its own", () => {
    const lengths = Array(3 * WORKGROUP).fill(1);
    lengths[WORKGROUP] = ADDITIONS;
    assert.deepEqual([...reductions(entries(lengths), 0, lengths.length, 1.5)], [
      [0, WORKGROUP],
      [WORKGROUP, 2 * WORKGROUP],
      [2 * WORKGROUP, 3 * WORKGROUP],
    ]);
  });

  it("are none without entries", () => assert.deepEqual([...reductions(entries([]), 0, 0, 1.5)], []));
});
