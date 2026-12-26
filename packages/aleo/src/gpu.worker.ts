/**
 * Sums points into buckets on the GPU (single-dispatch XYZZ mixed addition) and batch-normalizes all non-empty
 * buckets to compact 96-byte affine points via 3-pass Kaliski Binary Extended GCD in a single queue submission.
 */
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
} from "./gpu-shader";

interface GpuBuffer {
  readonly size: number;
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface GpuPipeline {
  getBindGroupLayout(index: number): object;
}
interface GpuEncoder {
  beginComputePass(): {
    setPipeline(pipeline: GpuPipeline): void;
    setBindGroup(index: number, group: object): void;
    dispatchWorkgroups(count: number): void;
    end(): void;
  };
  clearBuffer(buffer: GpuBuffer, offset?: number, size?: number): void;
  copyBufferToBuffer(from: GpuBuffer, fromOffset: number, to: GpuBuffer, toOffset: number, size: number): void;
  finish(): object;
}
interface GpuDevice {
  readonly queue: {
    writeBuffer(buffer: GpuBuffer, offset: number, data: ArrayBuffer | ArrayBufferView, dataOffset?: number, size?: number): void;
    submit(commands: object[]): void;
  };
  readonly limits: { readonly maxStorageBufferBindingSize: number; readonly maxBufferSize: number };
  readonly lost: Promise<unknown>;
  destroy(): void;
  createBuffer(options: { size: number; usage: number }): GpuBuffer;
  createShaderModule(options: { code: string }): object;
  createComputePipelineAsync(options: object): Promise<GpuPipeline>;
  createBindGroup(options: object): object;
  createCommandEncoder(): GpuEncoder;
  pushErrorScope(filter: "out-of-memory" | "validation"): void;
  popErrorScope(): Promise<object | null>;
}
interface GpuAdapter {
  readonly info?: { vendor?: string; architecture?: string; device?: string; description?: string };
  readonly limits: Record<string, number>;
  requestDevice(options?: object): Promise<GpuDevice>;
}
export interface GpuScope {
  readonly userAgent?: string;
  readonly userAgentData?: { readonly mobile: boolean };
  readonly deviceMemory?: number;
  gpu?: { requestAdapter(options?: object): Promise<GpuAdapter | null> };
}

export interface GpuStart {
  readonly memory: WebAssembly.Memory;
  readonly control: number;
}

export interface GpuReadyMessage {
  readonly ready: boolean;
  readonly adapterKey?: string;
  readonly shaderVersion: string;
}

/** Words of the control block, matching `accel/src/gpu.rs`. */
const STATE = 0;
const BASES_SLOT = 1;
const BASES_ID = 2;
const BASES = 3;
const BASES_BYTES = 4;
const BASE_OFFSET = 5;
const INDEX = 6;
const INDEX_BYTES = 7;
const TASKS = 8;
const TASK_COUNT = 9;
const BUCKET_SLOTS = 10;
const OUT_PTR = 11;
const MICROSECONDS = 12;
const LIVE_SLOTS = 13;
const CACHE_BYTES = 14;
const WORDS = 15;

const REQUESTED = 1;
const DONE = 2;
const FAILED = 3;
const COLLISION = 4;

const MAP_READ = 1;
const COPY_SRC = 4;
const COPY_DST = 8;
const UNIFORM = 64;
const STORAGE = 128;

const CACHE = 192 << 20;
// Four 65,536-point low-memory upload blocks (96 bytes per point).
const MOBILE_CACHE = 24 << 20;
const SMALL_CACHE = 64 << 20;
const SMALL_BINDING = 128 << 20;
const BUCKET_BYTES = BUCKET_WORDS * 4;
const POINT_BYTES = POINT_WORDS * 4;
/** Max tasks per compute pass (keeps max dispatch under 65535 workgroups). */
const MAX_PASS_TASKS = 65535 * WORKGROUP;

const scope = globalThis as unknown as {
  navigator: GpuScope;
  postMessage(message: GpuReadyMessage): void;
  onmessage: ((event: MessageEvent<GpuStart>) => void) | null;
};

const waitAsync = (
  Atomics as unknown as {
    waitAsync?(array: Int32Array, index: number, value: number): { value: Promise<unknown> | string };
  }
).waitAsync;

class Gpu {
  private readonly buffers = new Map<string, GpuBuffer>();
  private readonly baseIds = new Map<number, number>();
  private cacheBudget: number;

  private constructor(
    private readonly device: GpuDevice,
    private readonly bucketPipeline: GpuPipeline,
    private readonly normPrefixPipeline: GpuPipeline,
    private readonly normInvertPipeline: GpuPipeline,
    private readonly normFinishPipeline: GpuPipeline,
    readonly adapterKey: string,
    cacheBudget: number,
  ) {
    this.cacheBudget = cacheBudget;
  }

  static async open(): Promise<Gpu | null> {
    const adapter = await scope.navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    const info = adapter.info ?? {};
    const adapterKey = [info.vendor ?? "", info.architecture ?? "", info.device ?? "", info.description ?? ""].join("|");
    const maxStorageBufferBindingSize = Math.min(256 << 20, adapter.limits.maxStorageBufferBindingSize ?? 0);
    const maxBufferSize = Math.min(256 << 20, adapter.limits.maxBufferSize ?? 0);
    const device = await adapter.requestDevice({
      requiredLimits: { maxStorageBufferBindingSize, maxBufferSize },
    });
    // Compile the two tiny shader modules in parallel (~400-500 ms total on PowerVR vs 10.1 s before!).
    const profile = chooseGpuProfile(adapter.info?.vendor, adapter.info?.architecture);
    const bktMod = device.createShaderModule({ code: bucketShader(profile) });
    const normMod = device.createShaderModule({ code: normalizeShader() });
    const [bucketPipeline, normPrefixPipeline, normInvertPipeline, normFinishPipeline] = await Promise.all([
      device.createComputePipelineAsync({ layout: "auto", compute: { module: bktMod, entryPoint: "bucket_main" } }),
      device.createComputePipelineAsync({ layout: "auto", compute: { module: normMod, entryPoint: "norm_prefix" } }),
      device.createComputePipelineAsync({ layout: "auto", compute: { module: normMod, entryPoint: "norm_invert" } }),
      device.createComputePipelineAsync({ layout: "auto", compute: { module: normMod, entryPoint: "norm_finish" } }),
    ]);
    const mobile =
      scope.navigator.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobile/i.test(scope.navigator.userAgent ?? "");
    const budget =
      mobile || (scope.navigator.deviceMemory ?? 8) <= 4
        ? MOBILE_CACHE
        : device.limits.maxStorageBufferBindingSize <= SMALL_BINDING
          ? SMALL_CACHE
          : CACHE;
    return new Gpu(device, bucketPipeline, normPrefixPipeline, normInvertPipeline, normFinishPipeline, adapterKey, budget);
  }

  cacheBytes(): number {
    return this.cacheBudget;
  }

  close(): void {
    for (const buffer of this.buffers.values()) buffer.destroy();
    this.buffers.clear();
    this.baseIds.clear();
    this.device.destroy();
  }

  private buffer(name: string, size: number, usage: number): GpuBuffer {
    const minSize = Math.max(size, 16);
    const existing = this.buffers.get(name);
    if (existing && existing.size >= minSize) return existing;
    existing?.destroy();
    const created = this.device.createBuffer({ size: minSize, usage });
    this.buffers.set(name, created);
    return created;
  }

  private trimBases(live: number, keepSlot: number): void {
    for (const slot of [...this.baseIds.keys()]) {
      if (slot === keepSlot || (live & (1 << slot)) !== 0) continue;
      this.buffers.get(`bases_${slot}`)?.destroy();
      this.buffers.delete(`bases_${slot}`);
      this.baseIds.delete(slot);
    }
  }

  async run(memory: ArrayBuffer, words: Int32Array): Promise<number> {
    const at = (field: number) => words[field]! >>> 0;
    const bytes = (field: number, length: number) => new Uint8Array(memory, at(field), length);
    const device = this.device;

    const slot = at(BASES_SLOT);
    const id = at(BASES_ID);
    const basesBytes = at(BASES_BYTES);
    const baseOffset = at(BASE_OFFSET);
    const indexBytes = at(INDEX_BYTES);
    const taskCount = at(TASK_COUNT);
    const bucketSlots = at(BUCKET_SLOTS);
    const liveSlots = at(LIVE_SLOTS);

    this.trimBases(liveSlots, slot);
    const baseKey = `bases_${slot}`;

    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");

    let basesBuf: GpuBuffer;
    if (basesBytes > 0) {
      this.buffers.get(baseKey)?.destroy();
      this.buffers.delete(baseKey);
      basesBuf = this.buffer(baseKey, basesBytes, STORAGE | COPY_DST);
      device.queue.writeBuffer(basesBuf, 0, bytes(BASES, basesBytes));
      this.baseIds.set(slot, id);
    } else {
      const cached = this.buffers.get(baseKey);
      if (!cached || this.baseIds.get(slot) !== id) {
        await Promise.all([device.popErrorScope(), device.popErrorScope()]);
        throw new Error("Cached base buffer missing");
      }
      basesBuf = cached;
    }

    const bucketBytes = Math.max(bucketSlots, 1) * BUCKET_BYTES;
    const outBytes = Math.max(bucketSlots, 1) * POINT_BYTES;
    const normChunks = Math.max(1, Math.ceil(bucketSlots / NORM_BATCH));
    const prefBytes = Math.max(bucketSlots, 1) * 48;
    const caccBytes = normChunks * 48;

    // Only the first pass reads indices and tasks. Subsequent passes overwrite
    // those buffers with output and prefix data, respectively. Keep the pass
    // boundaries: binding one buffer for both roles within a pass is invalid.
    const indexBuf = this.buffer("index/out", Math.max(indexBytes, outBytes), STORAGE | COPY_SRC | COPY_DST);
    const tasksBuf = this.buffer("tasks/prefix", Math.max(taskCount * 16, prefBytes), STORAGE | COPY_DST);
    if (indexBytes > 0) device.queue.writeBuffer(indexBuf, 0, bytes(INDEX, indexBytes));
    if (taskCount > 0) device.queue.writeBuffer(tasksBuf, 0, bytes(TASKS, taskCount * 16));
    const outBuf = indexBuf;
    const prefBuf = tasksBuf;
    const bucketsBuf = this.buffer("buckets", bucketBytes, STORAGE | COPY_DST);
    const caccBuf = this.buffer("cacc", caccBytes, STORAGE);
    const statusBuf = this.buffer("status", 4, STORAGE | COPY_SRC | COPY_DST);
    const resultBuf = this.buffer("result", outBytes + 4, MAP_READ | COPY_DST);
    const rangeBuf = this.buffer("range", 16, UNIFORM | COPY_DST);
    const normParamBuf = this.buffer("normParams", 16, UNIFORM | COPY_DST);

    device.queue.writeBuffer(rangeBuf, 0, new Uint32Array([0, Math.min(taskCount, MAX_PASS_TASKS), baseOffset, 0]));
    device.queue.writeBuffer(normParamBuf, 0, new Uint32Array([bucketSlots, NORM_BATCH, normChunks, INV_BATCH]));

    const mkBg = (pipe: GpuPipeline, entries: [number, GpuBuffer][]) =>
      device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: entries.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      });

    const enc = device.createCommandEncoder();
    enc.clearBuffer(bucketsBuf, 0, bucketBytes);
    enc.clearBuffer(statusBuf, 0, 4);

    // 1. Single-dispatch XYZZ mixed bucket accumulation!
    if (taskCount > 0) {
      const bktBg = mkBg(this.bucketPipeline, [
        [0, basesBuf],
        [1, indexBuf],
        [2, tasksBuf],
        [3, bucketsBuf],
        [4, rangeBuf],
        [5, statusBuf],
      ]);
      const pass = enc.beginComputePass();
      pass.setPipeline(this.bucketPipeline);
      pass.setBindGroup(0, bktBg);
      pass.dispatchWorkgroups(Math.ceil(taskCount / WORKGROUP));
      pass.end();
    }

    // 2-4. 3-pass Kaliski-GCD batch normalization of all non-empty XYZZ buckets -> 96-byte affine points!
    if (bucketSlots > 0) {
      const chunkGroups = Math.ceil(normChunks / WORKGROUP);
      const invGroups = Math.ceil(Math.ceil(normChunks / INV_BATCH) / WORKGROUP);

      let pass = enc.beginComputePass();
      pass.setPipeline(this.normPrefixPipeline);
      pass.setBindGroup(
        0,
        mkBg(this.normPrefixPipeline, [
          [0, bucketsBuf],
          [1, prefBuf],
          [2, caccBuf],
          [4, normParamBuf],
        ]),
      );
      pass.dispatchWorkgroups(chunkGroups);
      pass.end();

      pass = enc.beginComputePass();
      pass.setPipeline(this.normInvertPipeline);
      pass.setBindGroup(
        0,
        mkBg(this.normInvertPipeline, [
          [1, prefBuf],
          [2, caccBuf],
          [4, normParamBuf],
          [5, statusBuf],
        ]),
      );
      pass.dispatchWorkgroups(invGroups);
      pass.end();

      pass = enc.beginComputePass();
      pass.setPipeline(this.normFinishPipeline);
      pass.setBindGroup(
        0,
        mkBg(this.normFinishPipeline, [
          [0, bucketsBuf],
          [1, prefBuf],
          [2, caccBuf],
          [3, outBuf],
          [4, normParamBuf],
        ]),
      );
      pass.dispatchWorkgroups(chunkGroups);
      pass.end();
    }

    const readBytes = bucketSlots * POINT_BYTES;
    if (readBytes > 0) enc.copyBufferToBuffer(outBuf, 0, resultBuf, 0, readBytes);
    enc.copyBufferToBuffer(statusBuf, 0, resultBuf, readBytes, 4);
    device.queue.submit([enc.finish()]);

    const errors = Promise.all([device.popErrorScope(), device.popErrorScope()]);
    await Promise.race([
      Promise.all([resultBuf.mapAsync(MAP_READ, 0, readBytes + 4), errors]).then(([, found]) => {
        if (found.some((error) => error)) throw new Error("The GPU refused");
      }),
      device.lost.then(() => {
        throw new Error("The GPU was lost");
      }),
    ]);

    const mapped = resultBuf.getMappedRange(0, readBytes + 4);
    const collided = new Uint32Array(mapped, readBytes, 1)[0] !== 0;
    if (!collided && readBytes > 0) {
      bytes(OUT_PTR, readBytes).set(new Uint8Array(mapped, 0, readBytes));
    }
    resultBuf.unmap();
    return collided ? COLLISION : DONE;
  }
}

async function serve(gpu: Gpu, { memory, control }: GpuStart): Promise<never> {
  for (;;) {
    const words = new Int32Array(memory.buffer, control, WORDS);
    const state = Atomics.load(words, STATE);
    if (state !== REQUESTED) {
      await waitAsync!.call(Atomics, words, STATE, state).value;
      continue;
    }
    const start = performance.now();
    let outcome = FAILED;
    try {
      outcome = await gpu.run(memory.buffer, words);
    } catch {
      gpu.close();
    }
    words[MICROSECONDS] = Math.round((performance.now() - start) * 1000);
    Atomics.store(words, STATE, outcome);
    Atomics.notify(words, STATE);
  }
}

const opening = waitAsync ? Gpu.open().catch(() => null) : Promise.resolve(null);

scope.onmessage = async ({ data }) => {
  const gpu = await opening;
  if (gpu) new Int32Array(data.memory.buffer, data.control, WORDS)[CACHE_BYTES] = gpu.cacheBytes();
  scope.postMessage({ ready: gpu !== null, adapterKey: gpu?.adapterKey, shaderVersion: SHADER_VERSION });
  if (gpu) await serve(gpu, data);
};
