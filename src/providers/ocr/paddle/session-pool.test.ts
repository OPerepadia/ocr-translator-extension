import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultHelperCount,
  SessionPool,
  type HelperRequest,
  type HelperResponse,
  type HelperSetupMessage,
  type HelperWorker,
  type Tensors,
} from "./session-pool";

/** Helper worker stand-in. Loads succeed; runs answer with the input doubled. */
class FakeWorker implements HelperWorker {
  setup: HelperSetupMessage | undefined;
  messages: HelperRequest[] = [];
  transfers: Transferable[][] = [];
  onmessage: ((event: { data: HelperResponse }) => void) | null = null;
  onerror: ((event: { message?: string }) => void) | null = null;
  terminated = false;
  failRuns = false;

  postMessage(
    message: HelperSetupMessage | HelperRequest,
    options?: { transfer: Transferable[] },
  ): void {
    if (message.type === "setup") {
      this.setup = message;
      return;
    }
    this.messages.push(message);
    this.transfers.push(options?.transfer ?? []);
    queueMicrotask(() => this.onmessage?.({ data: this.answer(message) }));
  }

  terminate(): void {
    this.terminated = true;
  }

  loadedModels(): string[] {
    return this.messages
      .filter((message) => message.type === "load")
      .map((message) => message.modelUrl);
  }

  private answer(message: HelperRequest): HelperResponse {
    if (message.type === "load") {
      return { type: "done", id: message.id };
    }
    if (this.failRuns) {
      return {
        type: "error",
        id: message.id,
        error: { message: "out of memory" },
      };
    }
    const input = message.inputs.x.data as Float32Array;
    return {
      type: "done",
      id: message.id,
      outputs: {
        y: {
          type: "float32",
          data: input.map((value) => value * 2),
          dims: [1],
        },
      },
    };
  }
}

function makePool(size: number, idleMs?: number) {
  const workers: FakeWorker[] = [];
  const pool = new SessionPool({
    size,
    wasmBaseUrl: "ort/",
    createWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    idleMs,
  });
  return { pool, workers };
}

function input(value: number): Tensors {
  return { x: { type: "float32", data: Float32Array.of(value), dims: [1] } };
}

describe("defaultHelperCount", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    [2, 0],
    [3, 0],
    [4, 2],
    [8, 4],
    [12, 6],
    [32, 6],
  ])("gives %i cores %i helpers", (cores, helpers) => {
    vi.stubGlobal("navigator", { hardwareConcurrency: cores });
    expect(defaultHelperCount()).toBe(helpers);
  });
});

describe("SessionPool", () => {
  afterEach(() => vi.useRealTimers());

  it("starts its helpers and loads a model in all or the last few", () => {
    const { pool, workers } = makePool(3);

    pool.prepare("rec.onnx");
    pool.prepare("layout.onnx", 1);

    expect(workers).toHaveLength(3);
    expect(workers.map((worker) => worker.loadedModels())).toEqual([
      ["rec.onnx"],
      ["rec.onnx"],
      ["rec.onnx", "layout.onnx"],
    ]);
    expect(workers.map((worker) => worker.setup)).toEqual(
      Array(3).fill({
        type: "setup",
        wasmBaseUrl: "ort/",
        wasmModule: undefined,
      }),
    );
    pool.dispose();
  });

  it("runs a model on a lane and moves the input buffer", async () => {
    const { pool, workers } = makePool(2);

    const lanes = pool.lanes("rec.onnx");
    expect(lanes.map((lane) => lane.loaded)).toEqual([false, false]);
    await expect(lanes[0].ready).resolves.toBe(true);
    const inputs = input(3);
    const outputs = await lanes[0].run(inputs);

    expect(Array.from(outputs.y.data as Float32Array)).toEqual([6]);
    expect(workers[0].transfers.at(-1)).toEqual([inputs.x.data.buffer]);
    expect(pool.lanes("rec.onnx")[0].loaded).toBe(true);
    pool.dispose();
  });

  it("runs a single model call on the last helper", async () => {
    const { pool, workers } = makePool(3);

    await pool.run("layout.onnx", input(1));

    // The helper loads the model as part of the run.
    expect(
      workers[2].messages.map(({ type, modelUrl }) => [type, modelUrl]),
    ).toEqual([["run", "layout.onnx"]]);
    expect(workers[0].messages).toEqual([]);
    pool.dispose();
  });

  it("drops a helper whose run fails and starts another", async () => {
    const { pool, workers } = makePool(1);
    const [lane] = pool.lanes("rec.onnx");
    workers[0].failRuns = true;

    await expect(lane.run(input(1))).rejects.toThrow("out of memory");

    expect(workers[0].terminated).toBe(true);
    pool.lanes("rec.onnx");
    expect(workers).toHaveLength(2);
    pool.dispose();
  });

  it("stops starting helpers after repeated crashes", () => {
    const { pool, workers } = makePool(1);
    for (let attempt = 0; attempt < 5; attempt++) {
      pool.lanes("rec.onnx");
      workers.at(-1)?.onerror?.({ message: "crashed" });
    }

    expect(workers).toHaveLength(3);
    expect(pool.lanes("rec.onnx")).toEqual([]);
  });

  it("stops idle helpers and starts them again when needed", async () => {
    vi.useFakeTimers();
    const { pool, workers } = makePool(2, 1_000);
    pool.prepare("rec.onnx");

    await vi.advanceTimersByTimeAsync(999);
    expect(workers.some((worker) => worker.terminated)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(workers.every((worker) => worker.terminated)).toBe(true);

    pool.lanes("rec.onnx");
    expect(workers).toHaveLength(4);
    pool.dispose();
  });

  it("does not stop helpers in the middle of a run", async () => {
    vi.useFakeTimers();
    const { pool, workers } = makePool(1, 1_000);
    const [lane] = pool.lanes("rec.onnx");
    // Hold the run's reply back past the idle time.
    workers[0].postMessage = function (message, options) {
      if (message.type === "setup") {
        return;
      }
      this.messages.push(message);
      this.transfers.push(options?.transfer ?? []);
      if (message.type === "load") {
        queueMicrotask(() =>
          this.onmessage?.({ data: { type: "done", id: message.id } }),
        );
      }
    };
    const running = lane.run(input(1));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(workers[0].terminated).toBe(false);
    const run = workers[0].messages.at(-1)!;
    workers[0].onmessage?.({
      data: { type: "done", id: run.id, outputs: input(2) },
    });
    await expect(running).resolves.toEqual(input(2));
    pool.dispose();
  });
});
