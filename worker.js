// Supergif WASM Web Worker — runs Rust GIF89a encoder off the main thread.
let wasmInstance = null;
let wasmInitPromise = null;
let activeJobId = 0;

function loadWasm() {
  if (wasmInitPromise) return wasmInitPromise;
  const imports = {
    env: {
      on_progress(done, total, phase) {
        self.postMessage({
          type: "progress",
          jobId: activeJobId,
          done,
          total,
          phase,
        });
      },
    },
  };
  wasmInitPromise = (async () => {
    const res = await fetch("./supergif.wasm");
    if (!res.ok) throw new Error("Failed to load supergif.wasm (" + res.status + ")");
    let mod;
    if (WebAssembly.instantiateStreaming) {
      try {
        mod = await WebAssembly.instantiateStreaming(res.clone(), imports);
      } catch {
        const buf = await res.arrayBuffer();
        mod = await WebAssembly.instantiate(buf, imports);
      }
    } else {
      const buf = await res.arrayBuffer();
      mod = await WebAssembly.instantiate(buf, imports);
    }
    wasmInstance = mod.instance;
    return wasmInstance;
  })();
  return wasmInitPromise;
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === "warmup") {
    try {
      await loadWasm();
      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({ type: "error", jobId: 0, message: String(err) });
    }
    return;
  }
  if (msg.type === "encode") {
    const { jobId, width, height, fps, rate, rgbBuffer } = msg;
    activeJobId = jobId;
    try {
      const inst = await loadWasm();
      const { memory, alloc, dealloc, encode_gif, result_ptr, free_result } = inst.exports;
      const rgb = new Uint8Array(rgbBuffer);
      const len = rgb.byteLength;
      const ptr = alloc(len);
      if (!ptr) throw new Error("WASM memory allocation failed (" + len + " bytes)");
      // Re-read memory.buffer after alloc in case memory grew
      new Uint8Array(memory.buffer, ptr, len).set(rgb);

      const t0 = performance.now();
      const outLen = encode_gif(width, height, fps, ptr, len, rate);
      const encodeMs = performance.now() - t0;

      dealloc(ptr, len);
      if (!outLen) {
        free_result();
        throw new Error("Encoder returned empty output");
      }
      const outPtr = result_ptr();
      const gifBytes = new Uint8Array(outLen);
      gifBytes.set(new Uint8Array(memory.buffer, outPtr, outLen));
      free_result();

      self.postMessage(
        {
          type: "done",
          jobId,
          gifBuffer: gifBytes.buffer,
          encodeMs,
        },
        [gifBytes.buffer]
      );
    } catch (err) {
      self.postMessage({
        type: "error",
        jobId,
        message: err && err.message ? err.message : String(err),
      });
    }
  }
};
