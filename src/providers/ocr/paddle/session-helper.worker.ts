// Helper worker for the OCR engine. Runs models on the tensors it is sent, so
// that several text lines can be read at once on different threads.

import { serializeError } from "../../../shared/messages";
import {
  configureOrt,
  createSession,
  ort,
  runTensors,
  useCompiledWasm,
} from "./ort-env";
import type {
  HelperRequest,
  HelperResponse,
  HelperSetupMessage,
} from "./session-pool";
import { tensorBuffers, type Tensors } from "./tensors";

const sessions = new Map<string, Promise<ort.InferenceSession>>();
// ORT runs one call at a time; later messages wait for earlier ones.
let queue: Promise<unknown> = Promise.resolve();

function session(modelUrl: string): Promise<ort.InferenceSession> {
  let loading = sessions.get(modelUrl);
  if (!loading) {
    loading = createSession(modelUrl, "wasm");
    sessions.set(modelUrl, loading);
    loading.catch(() => sessions.delete(modelUrl));
  }
  return loading;
}

async function handle(message: HelperRequest): Promise<void> {
  const loaded = await session(message.modelUrl);
  if (message.type === "load") {
    post({ type: "done", id: message.id });
    return;
  }
  const outputs: Tensors = {};
  for (const [name, tensor] of Object.entries(
    await runTensors(loaded, message.inputs),
  )) {
    outputs[name] = { ...tensor, data: owned(tensor.data) } as typeof tensor;
  }
  post({ type: "done", id: message.id, outputs }, tensorBuffers(outputs));
}

/** The array itself if it owns its buffer, otherwise a copy that does, so
 * the buffer can be moved to the other worker. */
function owned<T extends Float32Array | BigInt64Array>(data: T): T {
  return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
    ? data
    : (data.slice() as T);
}

function post(message: HelperResponse, transfer: Transferable[] = []): void {
  self.postMessage(message, { transfer });
}

self.onmessage = (event: MessageEvent<HelperSetupMessage | HelperRequest>) => {
  const message = event.data;
  if (message.type === "setup") {
    if (message.wasmModule) {
      useCompiledWasm(message.wasmModule);
    }
    configureOrt(message.wasmBaseUrl, 1);
    return;
  }
  queue = queue.then(() =>
    handle(message).catch((error: unknown) =>
      post({ type: "error", id: message.id, error: serializeError(error) }),
    ),
  );
};
