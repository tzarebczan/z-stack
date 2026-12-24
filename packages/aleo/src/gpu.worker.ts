/**
 * Sums points on the GPU for the prover, which shares its memory with this worker.
 *
 * The prover's threads block while they wait, so they cannot use WebGPU, whose results arrive as promises. This worker
 * does it for them: it waits for a request in shared memory, runs it and wakes whoever asked.
 */
import { ADDITIONS, SUM_ADDITION, SUM_WORDS, WORKGROUP, bucketShader, reductions } from "./gpu-shader";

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
  clearBuffer(buffer: GpuBuffer, offset?: number, size?: number): void;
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
  readonly limits: Record<string, number>;
  requestDevice(options?: object): Promise<GpuDevice>;
}
export interface GpuScope {
  readonly userAgent?: string;
  readonly userAgentData?: { readonly mobile: boolean };
  gpu?: { requestAdapter(options?: object): Promise<GpuAdapter | null> };
}

/** The first message. `control` is the address of the words below, in `memory`. */
export interface GpuStart {
  readonly memory: WebAssembly.Memory;
  readonly control: number;
}

/** Words of the control block, as `accel/src/gpu.rs` lays them out. */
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
const CHUNKS = 11;
const MERGE_COUNT = 12;
const CHUNK_COUNT = 13;
const PARTIALS = 14;
const MICROSECONDS = 15;
const LIVE_SLOTS = 16;
const CACHE_BYTES = 17;
const WORDS = 18;

const REQUESTED = 1;
const DONE = 2;
const FAILED = 3;
const COLLISION = 4;

const MAP_READ = 1;
const COPY_SRC = 4;
const COPY_DST = 8;
const UNIFORM = 64;
const STORAGE = 128;

/**
 * Bytes of base points to keep on the GPU, so that they are not sent again for the next sum: four sets of the largest
 * circuit, or one where memory is short, which on phones is the memory everything else uses.
 */
const CACHE = 192 << 20;
const SMALL_CACHE = 64 << 20;
/** The most a buffer may bind on an adapter that promises no more than WebGPU's minimum. */
const SMALL_BINDING = 128 << 20;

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
  /** The points in each base slot. */
  private readonly bases = new Map<number, { id: number; buffer: GpuBuffer }>();
  private sharedUploads = true;

  private constructor(
    private readonly device: GpuDevice,
    private readonly bucketPipeline: GpuPipeline,
    private readonly reducePipeline: GpuPipeline,
  ) {}

  static async open(): Promise<Gpu | null> {
    const adapter = await scope.navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    const { maxStorageBufferBindingSize, maxBufferSize } = adapter.limits;
    const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize, maxBufferSize } });
    const module = device.createShaderModule({ code: bucketShader() });
    const [bucketPipeline, reducePipeline] = await Promise.all([
      device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } }),
      device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "reduce_main" } }),
    ]);
    return new Gpu(device, bucketPipeline, reducePipeline);
  }

  /** How many bytes of base points to keep. */
  cacheBytes(): number {
    const { maxBufferSize, maxStorageBufferBindingSize } = this.device.limits;
    const { userAgent = "", userAgentData } = scope.navigator;
    const mobile = userAgentData?.mobile || /Android|iPhone|iPad|Mobile/.test(userAgent);
    return mobile || Math.min(maxBufferSize, maxStorageBufferBindingSize) <= SMALL_BINDING ? SMALL_CACHE : CACHE;
  }

  /** Frees all memory. Nothing can run afterwards. */
  close(): void {
    this.device.destroy();
  }

  private dropBases(wanted: (slot: number) => boolean): void {
    for (const [slot, { buffer }] of this.bases) {
      if (wanted(slot)) continue;
      buffer.destroy();
      this.bases.delete(slot);
    }
  }

  /** The points of this slot, sent to the GPU unless it has them. If memory is short, only they are kept from then on. */
  private async basesIn(slot: number, id: number, bytes: Uint8Array, keepOnlyThese: () => void): Promise<GpuBuffer> {
    const known = this.bases.get(slot);
    if (known?.id === id) return known.buffer;
    if (bytes.length === 0) throw new Error("Missing cached bases");
    this.dropBases((other) => other !== slot);
    const create = async () => {
      this.device.pushErrorScope("out-of-memory");
      const buffer = this.device.createBuffer({ size: this.checked(bytes.length), usage: STORAGE | COPY_DST });
      if (!(await this.device.popErrorScope())) return buffer;
      buffer.destroy();
      return null;
    };
    let buffer = await create();
    if (!buffer) {
      this.dropBases(() => false);
      keepOnlyThese();
      buffer = await create();
      if (!buffer) throw new Error("Not enough GPU memory");
    }
    this.write(buffer, bytes);
    this.bases.set(slot, { id, buffer });
    return buffer;
  }

  private checked(size: number): number {
    const { maxBufferSize, maxStorageBufferBindingSize } = this.device.limits;
    if (size > Math.min(maxBufferSize, maxStorageBufferBindingSize)) throw new Error("Too large for this GPU");
    return size;
  }

  /** A buffer that is at least this large, kept for the next request. */
  private buffer(name: string, size: number, usage: number): GpuBuffer {
    const actual = Math.max(4, size);
    const old = this.buffers.get(name);
    if (old && old.size >= actual) return old;
    old?.destroy();
    const created = this.device.createBuffer({ size: this.checked(actual), usage });
    this.buffers.set(name, created);
    return created;
  }

  private upload(name: string, bytes: Uint8Array): GpuBuffer {
    const buffer = this.buffer(name, bytes.length, STORAGE | COPY_DST);
    if (bytes.length > 0) this.write(buffer, bytes);
    return buffer;
  }

  private write(buffer: GpuBuffer, bytes: Uint8Array): void {
    if (this.sharedUploads) {
      try {
        this.device.queue.writeBuffer(buffer, 0, bytes);
        return;
      } catch {
        // Not every browser takes shared memory here. Copies of it work everywhere.
        this.sharedUploads = false;
      }
    }
    this.device.queue.writeBuffer(buffer, 0, bytes.slice());
  }

  async run(memory: ArrayBufferLike, control: Int32Array): Promise<number> {
    const at = (word: number) => control[word]! >>> 0;
    const bytes = (word: number, length: number) => new Uint8Array(memory, at(word), length);
    const baseOffset = at(BASE_OFFSET);
    const taskCount = at(TASK_COUNT);
    const bucketSlots = at(BUCKET_SLOTS);
    const mergeCount = at(MERGE_COUNT);
    const chunkCount = at(CHUNK_COUNT);
    const totalChunks = mergeCount + chunkCount;
    const bucketBytes = bucketSlots * SUM_WORDS * 4;
    const partialBytes = chunkCount * 2 * SUM_WORDS * 4;
    const { device } = this;

    const live = at(LIVE_SLOTS);
    this.dropBases((slot) => ((live >>> slot) & 1) === 1);
    const basesBytes = at(BASES_BYTES);
    const bases = await this.basesIn(at(BASES_SLOT), at(BASES_ID), bytes(BASES, basesBytes), () => {
      control[CACHE_BYTES] = basesBytes;
    });
    // A buffer that was not to be had makes what follows fail quietly, and the last results would be read again.
    device.pushErrorScope("validation");
    device.pushErrorScope("out-of-memory");
    const index = this.upload("index", bytes(INDEX, at(INDEX_BYTES)));
    const tasks = this.upload("tasks", bytes(TASKS, taskCount * 16));
    const buckets = this.buffer("buckets", bucketBytes, STORAGE | COPY_DST);
    const range = this.buffer("range", 16, UNIFORM | COPY_DST);
    const status = this.buffer("status", 4, STORAGE | COPY_SRC | COPY_DST);
    const chunks = this.upload("chunks", bytes(CHUNKS, totalChunks * 16));
    const partials = this.buffer("partials", partialBytes, STORAGE | COPY_SRC);
    const reduceRange = this.buffer("reduce_range", 16, UNIFORM | COPY_DST);
    const result = this.buffer("result", partialBytes + 4, MAP_READ | COPY_DST);

    const bucketGroup = device.createBindGroup({
      layout: this.bucketPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: bases } },
        { binding: 1, resource: { buffer: index } },
        { binding: 2, resource: { buffer: tasks } },
        { binding: 3, resource: { buffer: buckets } },
        { binding: 4, resource: { buffer: range } },
        { binding: 5, resource: { buffer: status } },
      ],
    });

    const reduceGroup = device.createBindGroup({
      layout: this.reducePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 3, resource: { buffer: buckets } },
        { binding: 6, resource: { buffer: chunks } },
        { binding: 7, resource: { buffer: partials } },
        { binding: 8, resource: { buffer: reduceRange } },
      ],
    });

    // Tasks come longest first.
    const taskWords = new Uint32Array(memory, at(TASKS), taskCount * 4);
    for (let first = 0; first < taskCount; ) {
      const most = Math.max(1, Math.floor(ADDITIONS / WORKGROUP / taskWords[first * 4 + 1]!));
      const groups = Math.min(most, Math.ceil((taskCount - first) / WORKGROUP));
      const end = Math.min(taskCount, first + groups * WORKGROUP);
      device.queue.writeBuffer(range, 0, new Uint32Array([first, end, baseOffset, 0]));
      const encoder = device.createCommandEncoder();
      if (first === 0) {
        encoder.clearBuffer(buckets, 0, bucketBytes);
        encoder.clearBuffer(status, 0, 4);
      }
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.bucketPipeline);
      pass.setBindGroup(0, bucketGroup);
      pass.dispatchWorkgroups(groups);
      pass.end();
      device.queue.submit([encoder.finish()]);
      first = end;
    }

    // First the buckets that were split are put together, with one addition per part, and then each chunk of buckets is
    // reduced, with two per bucket.
    const chunkWords = new Uint32Array(memory, at(CHUNKS), totalChunks * 4);
    const reduce = (first: number, end: number, merge: boolean) => {
      device.queue.writeBuffer(reduceRange, 0, new Uint32Array([first, end, merge ? 1 : 0, mergeCount]));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(this.reducePipeline);
      pass.setBindGroup(0, reduceGroup);
      pass.dispatchWorkgroups(Math.ceil((end - first) / WORKGROUP));
      pass.end();
      device.queue.submit([encoder.finish()]);
    };
    for (const [first, end] of reductions(chunkWords, 0, mergeCount, SUM_ADDITION)) reduce(first, end, true);
    for (const [first, end] of reductions(chunkWords, mergeCount, totalChunks, 2 * SUM_ADDITION)) reduce(first, end, false);
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(partials, 0, result, 0, partialBytes);
    encoder.copyBufferToBuffer(status, 0, result, partialBytes, 4);
    device.queue.submit([encoder.finish()]);
    const errors = Promise.all([device.popErrorScope(), device.popErrorScope()]);

    await Promise.race([
      Promise.all([result.mapAsync(MAP_READ, 0, partialBytes + 4), errors]).then(([, found]) => {
        if (found.some((error) => error)) throw new Error("The GPU refused");
      }),
      device.lost.then(() => {
        throw new Error("The GPU was lost");
      }),
    ]);
    const mapped = result.getMappedRange(0, partialBytes + 4);
    const collided = new Uint32Array(mapped, partialBytes, 1)[0] !== 0;
    if (!collided) bytes(PARTIALS, partialBytes).set(new Uint8Array(mapped, 0, partialBytes));
    result.unmap();
    return collided ? COLLISION : DONE;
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
    let outcome = FAILED;
    try {
      outcome = await gpu.run(memory.buffer, words);
    } catch {
      // The prover does not ask again.
      gpu.close();
    }
    words[MICROSECONDS] = Math.round((performance.now() - start) * 1000);
    Atomics.store(words, STATE, outcome);
    Atomics.notify(words, STATE);
  }
}

scope.onmessage = async ({ data }) => {
  const gpu = waitAsync ? await Gpu.open().catch(() => null) : null;
  if (gpu) new Int32Array(data.memory.buffer, data.control, WORDS)[CACHE_BYTES] = gpu.cacheBytes();
  scope.postMessage(gpu !== null);
  if (gpu) await serve(gpu, data);
};
