/**
 * Sums points on the GPU for the prover, which shares its memory with this worker.
 *
 * The prover's threads block while they wait, so they cannot use WebGPU, whose results arrive as promises. This worker
 * does it for them: it waits for a request in shared memory, runs it and wakes whoever asked.
 */
import { SUM_WORDS, WORKGROUP, bucketShader } from "./gpu-shader";

/** What this worker uses of WebGPU, which TypeScript's DOM library does not describe yet. */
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
  copyBufferToBuffer(from: GpuBuffer, fromOffset: number, to: GpuBuffer, toOffset: number, size: number): void;
  finish(): object;
}
interface GpuDevice {
  readonly queue: {
    writeBuffer(buffer: GpuBuffer, offset: number, data: ArrayBuffer | ArrayBufferView): void;
    submit(commands: object[]): void;
  };
  readonly limits: { readonly maxStorageBufferBindingSize: number; readonly maxBufferSize: number };
  readonly lost: Promise<unknown>;
  createBuffer(options: { size: number; usage: number }): GpuBuffer;
  createShaderModule(options: { code: string }): object;
  createComputePipelineAsync(options: object): Promise<GpuPipeline>;
  createBindGroup(options: object): object;
  createCommandEncoder(): GpuEncoder;
}
interface GpuAdapter {
  readonly limits: Record<string, number>;
  requestDevice(options?: object): Promise<GpuDevice>;
}
export interface GpuScope {
  gpu?: { requestAdapter(options?: object): Promise<GpuAdapter | null> };
}

/** The first message. `control` is the address of the words below, in `memory`. */
export interface GpuStart {
  readonly memory: WebAssembly.Memory;
  readonly control: number;
}

/** Words of the control block, as `accel/src/gpu.rs` lays them out. */
const STATE = 0;
const BASES_ID = 1;
const BASES = 2;
const BASES_BYTES = 3;
const INDEX = 4;
const INDEX_BYTES = 5;
const TASKS = 6;
const TASK_COUNT = 7;
const SUMS = 8;
const MICROSECONDS = 9;
const WORDS = 10;

const REQUESTED = 1;
const DONE = 2;
const FAILED = 3;

const MAP_READ = 1;
const COPY_SRC = 4;
const COPY_DST = 8;
const UNIFORM = 64;
const STORAGE = 128;

/** Additions per submission. More would keep the screen, which shares the GPU, from being drawn for too long. */
const ADDITIONS = 1 << 18;

const scope = globalThis as unknown as {
  navigator: GpuScope;
  postMessage(ready: boolean): void;
  onmessage: ((event: MessageEvent<GpuStart>) => void) | null;
};

/** `Atomics.waitAsync`, or nothing in browsers that lack it. */
const waitAsync = (
  Atomics as unknown as {
    waitAsync?(array: Int32Array, index: number, value: number): { value: Promise<unknown> | string };
  }
).waitAsync;

class Gpu {
  private readonly buffers = new Map<string, GpuBuffer>();
  /** Which points the buffer for them holds. */
  private basesId = 0;
  private sharedUploads = true;

  private constructor(
    private readonly device: GpuDevice,
    private readonly pipeline: GpuPipeline,
  ) {}

  static async open(): Promise<Gpu | null> {
    const adapter = await scope.navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
    const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize, maxBufferSize } });
    const module = device.createShaderModule({ code: bucketShader() });
    const pipeline = await device.createComputePipelineAsync({
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    return new Gpu(device, pipeline);
  }

  /** A buffer that is at least this large, kept for the next request. */
  private buffer(name: string, size: number, usage: number): GpuBuffer {
    const old = this.buffers.get(name);
    if (old && old.size >= size) return old;
    old?.destroy();
    const { maxBufferSize, maxStorageBufferBindingSize } = this.device.limits;
    if (size > Math.min(maxBufferSize, maxStorageBufferBindingSize)) throw new Error("Too large for this GPU");
    const created = this.device.createBuffer({ size, usage });
    this.buffers.set(name, created);
    return created;
  }

  private upload(name: string, bytes: Uint8Array): GpuBuffer {
    const buffer = this.buffer(name, bytes.length, STORAGE | COPY_DST);
    if (this.sharedUploads) {
      try {
        this.device.queue.writeBuffer(buffer, 0, bytes);
        return buffer;
      } catch {
        // Not every browser takes shared memory here. Copies of it work everywhere.
        this.sharedUploads = false;
      }
    }
    this.device.queue.writeBuffer(buffer, 0, bytes.slice());
    return buffer;
  }

  async run(memory: ArrayBufferLike, control: Int32Array): Promise<void> {
    const at = (word: number) => control[word]! >>> 0;
    const bytes = (word: number, length: number) => new Uint8Array(memory, at(word), length);
    const count = at(TASK_COUNT);
    const size = count * SUM_WORDS * 4;
    const { device } = this;

    const known = this.basesId === at(BASES_ID) ? this.buffers.get("bases") : undefined;
    const bases = known ?? this.upload("bases", bytes(BASES, at(BASES_BYTES)));
    this.basesId = at(BASES_ID);
    const index = this.upload("index", bytes(INDEX, at(INDEX_BYTES)));
    const tasks = this.upload("tasks", bytes(TASKS, count * 8));
    const sums = this.buffer("sums", size, STORAGE | COPY_SRC);
    const range = this.buffer("range", 16, UNIFORM | COPY_DST);
    const result = this.buffer("result", size, MAP_READ | COPY_DST);
    const group = device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [bases, index, tasks, sums, range].map((buffer, binding) => ({ binding, resource: { buffer } })),
    });

    // Tasks come longest first.
    const lengths = new Uint32Array(memory, at(TASKS), count * 2);
    for (let first = 0; first < count; ) {
      const most = Math.max(1, Math.floor(ADDITIONS / WORKGROUP / lengths[first * 2 + 1]!));
      const groups = Math.min(most, Math.ceil((count - first) / WORKGROUP));
      const end = Math.min(count, first + groups * WORKGROUP);
      device.queue.writeBuffer(range, 0, new Uint32Array([first, end]));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(groups);
      pass.end();
      if (end === count) encoder.copyBufferToBuffer(sums, 0, result, 0, size);
      device.queue.submit([encoder.finish()]);
      first = end;
    }
    await Promise.race([
      result.mapAsync(MAP_READ, 0, size),
      device.lost.then(() => {
        throw new Error("The GPU was lost");
      }),
    ]);
    bytes(SUMS, size).set(new Uint8Array(result.getMappedRange(0, size)));
    result.unmap();
  }
}

async function serve(gpu: Gpu, { memory, control }: GpuStart): Promise<never> {
  for (;;) {
    // Memory that grows gets a new buffer.
    const words = new Int32Array(memory.buffer, control, WORDS);
    const state = Atomics.load(words, STATE);
    if (state !== REQUESTED) {
      await waitAsync!.call(Atomics, words, STATE, state).value;
      continue;
    }
    const start = performance.now();
    let outcome = DONE;
    try {
      await gpu.run(memory.buffer, words);
    } catch {
      outcome = FAILED;
    }
    words[MICROSECONDS] = Math.round((performance.now() - start) * 1000);
    Atomics.store(words, STATE, outcome);
    Atomics.notify(words, STATE);
  }
}

scope.onmessage = async ({ data }) => {
  const gpu = waitAsync ? await Gpu.open().catch(() => null) : null;
  scope.postMessage(gpu !== null);
  if (gpu) await serve(gpu, data);
};
