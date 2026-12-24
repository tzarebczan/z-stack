// Run the real GPU trial without a GPU worker. An outstanding request must not be reused, even after a late reply.
self.onmessage = async ({ data: build }) => {
  try {
    const wasm = await import(`/${build}/${build}/aleo_prover.js`);
    const { memory } = await wasm.default();
    await wasm.initThreadPool(2);
    const prover = new wasm.AleoProver();
    for (const { name } of JSON.parse(prover.missingSetupFiles(16))) {
      const file = await caches.match(`/setup/${name}`);
      if (!file) throw new Error(`Missing cached setup file: ${name}`);
      prover.addSetupFile(name, new Uint8Array(await file.arrayBuffer()));
    }
    if (prover.tryGpu(true) || prover.gpuEnabled()) throw new Error("Unanswered GPU trial succeeded");
    // First word of Control: REQUESTED (1), then a late FAILED (3). See gpu.worker.ts.
    const state = new Int32Array(memory.buffer, wasm.gpuControl(), 1);
    if (Atomics.compareExchange(state, 0, 1, 3) !== 1) throw new Error("No outstanding GPU request");
    if (prover.tryGpu(true) || prover.gpuEnabled() || Atomics.load(state, 0) !== 3) {
      throw new Error("Retry reused the timed-out GPU request");
    }
    self.postMessage(null);
  } catch (error) {
    self.postMessage(String(error));
  }
};
