import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BUCKET_WORDS,
  INV_BATCH,
  NORM_BATCH,
  POINT_WORDS,
  SHADER_VERSION,
  WORKGROUP,
  bucketShader,
  chooseGpuProfile,
  normalizeShader,
} from "../src/gpu-shader";

describe("GPU shader profiles and layout", () => {
  it("selects desktopDp4a for hardware desktop GPUs and mobile24x16 for mobile/software adapters", () => {
    assert.equal(chooseGpuProfile("amd", "rdna-4"), "desktopDp4a");
    assert.equal(chooseGpuProfile("nvidia", "ampere"), "desktopDp4a");
    assert.equal(chooseGpuProfile("apple", "common-3"), "desktopDp4a");
    assert.equal(chooseGpuProfile("intel", "gen-12lp"), "desktopDp4a");

    assert.equal(chooseGpuProfile("img-tec", ""), "mobile24x16");
    assert.equal(chooseGpuProfile("arm", "valhall"), "mobile24x16");
    assert.equal(chooseGpuProfile("qualcomm", "adreno-7xx"), "mobile24x16");
    assert.equal(chooseGpuProfile("google", "swiftshader"), "mobile24x16");
    assert.equal(chooseGpuProfile("amd", "llvmpipe"), "mobile24x16");
    assert.equal(chooseGpuProfile(undefined, undefined), "mobile24x16");
  });

  it("emits valid WGSL entry points and expected layout constants", () => {
    assert.equal(WORKGROUP, 64);
    assert.equal(POINT_WORDS, 24);
    assert.equal(BUCKET_WORDS, 48);
    assert.equal(NORM_BATCH, 16);
    assert.equal(INV_BATCH, 8);
    assert.ok(SHADER_VERSION.length > 0);

    const desktopBucket = bucketShader("desktopDp4a");
    assert.match(desktopBucket, /fn bucket_main\b/);
    assert.match(desktopBucket, /\bdot4U8Packed\(/);

    const mobileBucket = bucketShader("mobile24x16");
    assert.match(mobileBucket, /fn bucket_main\b/);
    assert.doesNotMatch(mobileBucket, /\bdot4U8Packed\(/);

    const norm = normalizeShader();
    assert.match(norm, /fn norm_prefix\b/);
    assert.match(norm, /fn norm_invert\b/);
    assert.match(norm, /fn norm_finish\b/);
    assert.doesNotMatch(norm, /\bdot4U8Packed\(/);
  });
});
