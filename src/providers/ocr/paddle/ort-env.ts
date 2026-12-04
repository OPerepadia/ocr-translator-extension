// ONNX Runtime Web setup. The "webgpu" build ships the "asyncify" WASM, which
// carries both the WASM kernels and the native WebGPU execution provider, so
// both backends use the same hosted files. The default build uses the older
// JSEP WebGPU kernels, which ONNX Runtime deprecated in 1.29.
import * as ort from "onnxruntime-web/webgpu";

import { hasWebGpuAdapter } from "../../../shared/webgpu";
import type { TensorData, Tensors } from "./tensors";

export type OrtBackend = "wasm" | "webgpu";

/** How often a WebGPU run nudges the GPU process; see `withGpuPolling`. */
const GPU_POLL_INTERVAL_MS = 4;

// WebGPU sessions whose runs get the nudge: Firefox only, since Chrome
// delivers completions without one.
const polledSessions = new WeakSet<ort.InferenceSession>();

/** Threads for ORT here: about one per physical core when this context is
 * cross-origin isolated (Chrome, by the manifest), else 1. ORT's threads need
 * SharedArrayBuffer, which extension pages in Firefox do not get. */
export function defaultThreadCount(): number {
  if (!globalThis.crossOriginIsolated) {
    return 1;
  }
  const cores = globalThis.navigator?.hardwareConcurrency || 1;
  // More threads were slower in tests: they share physical cores.
  return Math.min(8, Math.max(1, Math.ceil(cores / 2)));
}

/** The WASM file the ORT build in src/public/ort/ loads. */
const ORT_WASM_FILE = "ort-wasm-simd-threaded.asyncify.wasm";

/** Compile ORT's WASM, so that this worker and its helpers can share the
 * compiled code. Undefined if it fails; ORT then compiles its own. */
export async function compileOrtWasm(
  wasmBaseUrl: string,
): Promise<WebAssembly.Module | undefined> {
  try {
    return await WebAssembly.compileStreaming(
      fetch(wasmBaseUrl + ORT_WASM_FILE),
    );
  } catch {
    return undefined;
  }
}

/** Make ORT start from `module` instead of compiling the file again. ORT has
 * no option for this, so this replaces the browser call it makes, once. Call
 * before the first session; the returned function undoes it if ORT did not
 * make the call. */
export function useCompiledWasm(module: WebAssembly.Module): () => void {
  const original = WebAssembly.instantiateStreaming;
  WebAssembly.instantiateStreaming = async (source, imports) => {
    WebAssembly.instantiateStreaming = original;
    // ORT fetched the file already; its body is not needed.
    Promise.resolve(source).catch(() => {});
    return { instance: await WebAssembly.instantiate(module, imports), module };
  };
  return () => {
    WebAssembly.instantiateStreaming = original;
  };
}

/** Point ORT at the locally bundled WASM. */
export function configureOrt(wasmBaseUrl: string, threads = 1): void {
  ort.env.wasm.wasmPaths = wasmBaseUrl;
  ort.env.wasm.numThreads = threads;
  ort.env.logLevel = "error";
}

/** Resolve the backend to actually run: "webgpu" only when this context (the
 * worker) exposes a usable adapter, "wasm" otherwise. */
export async function resolveBackend(
  requested: OrtBackend,
): Promise<OrtBackend> {
  return requested === "webgpu" && (await hasWebGpuAdapter())
    ? "webgpu"
    : "wasm";
}

/** Fetch a model as bytes and create a session. Passing bytes (not a URL) keeps
 * the fetch inside the extension's CSP. */
export async function createSession(
  modelUrl: string,
  backend: OrtBackend,
): Promise<ort.InferenceSession> {
  const response = await fetch(modelUrl);
  if (!response.ok) {
    throw new Error(`Failed to load model ${modelUrl}: ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const session = await ort.InferenceSession.create(bytes, {
    // With webgpu first, ORT still falls back to wasm if the EP fails to init.
    executionProviders: backend === "webgpu" ? ["webgpu", "wasm"] : ["wasm"],
    graphOptimizationLevel: "all",
    // silence warnings about unused initializers
    logSeverityLevel: 3,
  });
  if (backend === "webgpu" && import.meta.env.BROWSER === "firefox") {
    polledSessions.add(session);
  }
  return session;
}

export async function runSingleInput(
  session: ort.InferenceSession,
  tensor: ort.Tensor,
): Promise<ort.Tensor> {
  const results = await runSession(session, {
    [session.inputNames[0]]: tensor,
  });
  return results[session.outputNames[0]];
}

/** Run a session on plain tensors, as sent between workers. */
export async function runTensors(
  session: ort.InferenceSession,
  inputs: Tensors,
): Promise<Tensors> {
  const feeds: Record<string, ort.Tensor> = {};
  for (const [name, tensor] of Object.entries(inputs)) {
    feeds[name] = new ort.Tensor(tensor.type, tensor.data, tensor.dims);
  }
  const results = await runSession(session, feeds);
  const outputs: Tensors = {};
  for (const [name, tensor] of Object.entries(results)) {
    outputs[name] = toTensorData(tensor);
  }
  return outputs;
}

function toTensorData(tensor: ort.Tensor): TensorData {
  const dims = [...tensor.dims];
  if (tensor.type === "int64") {
    return { type: "int64", data: tensor.data as BigInt64Array, dims };
  }
  if (tensor.type === "float32") {
    return { type: "float32", data: tensor.data as Float32Array, dims };
  }
  throw new Error(`Unsupported output type: ${tensor.type}`);
}

export function runSession(
  session: ort.InferenceSession,
  feeds: Record<string, ort.Tensor>,
): Promise<ort.InferenceSession.ReturnType> {
  const run = () => session.run(feeds);
  return polledSessions.has(session) ? withGpuPolling(run) : run();
}

/** Run a session once on a zero tensor, so a WebGPU session compiles its
 * shaders before the first real image. */
export async function warmUpSession(
  session: ort.InferenceSession,
  dims: readonly number[],
): Promise<void> {
  const size = dims.reduce((product, dim) => product * dim, 1);
  await runSingleInput(
    session,
    new ort.Tensor("float32", new Float32Array(size), dims),
  );
}

/**
 * Firefox delivers WebGPU completions, such as the output readback that ends
 * every run, only when its GPU process polls the device. That happens on a
 * ~100 ms timer, or when a queue submission arrives. Without a nudge, each run
 * waits for that timer: about 100 ms per recognized line, several times the
 * compute. An empty submit every few ms while a run is in flight cuts that
 * wait to a few ms.
 *
 * Firefox bug: https://bugzilla.mozilla.org/show_bug.cgi?id=1870699
 * ("Don't poll WebGPU from a timer"). Once it is fixed, this can go.
 */
async function withGpuPolling<T>(run: () => Promise<T>): Promise<T> {
  // Unset when ORT fell back to wasm for this session.
  const device = await Promise.resolve(ort.env.webgpu.device).catch(
    () => undefined,
  );
  if (!device) {
    return run();
  }
  const timer = setInterval(
    () => device.queue.submit([]),
    GPU_POLL_INTERVAL_MS,
  );
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

export { ort };
