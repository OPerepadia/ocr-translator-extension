// Helper workers that run models next to the engine's own worker. Extension
// pages in Firefox cannot share memory between threads, so ORT runs on one
// thread there. Several workers, each with its own copy of a model, read
// several text lines at once instead.

import type { SerializedError } from "../../../shared/types";
import { deserializeError } from "../../../shared/messages";
import { tensorBuffers, type Tensors } from "./tensors";

export type { TensorData, Tensors } from "./tensors";

interface HelperSetup {
  wasmBaseUrl: string;
  /** ORT's compiled WASM from the engine's worker, to share its code. */
  wasmModule?: WebAssembly.Module;
}

/** Sent once, before any request. */
export type HelperSetupMessage = { type: "setup" } & HelperSetup;

export type HelperRequest =
  | { type: "load"; id: number; modelUrl: string }
  | { type: "run"; id: number; modelUrl: string; inputs: Tensors };

export type HelperResponse =
  | { type: "done"; id: number; outputs?: Tensors }
  | { type: "error"; id: number; error: SerializedError };

/** The parts of `Worker` the pool uses. */
export interface HelperWorker {
  postMessage(
    message: HelperSetupMessage | HelperRequest,
    options?: { transfer: Transferable[] },
  ): void;
  onmessage: ((event: { data: HelperResponse }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
  terminate(): void;
}

/** One helper as a lane for reading lines. `ready` becomes false if the helper
 * could not load the model. `run` rejects if the helper fails, which drops it. */
export interface HelperLane {
  ready: Promise<boolean>;
  /** The model is already loaded. */
  loaded: boolean;
  run(inputs: Tensors): Promise<Tensors>;
}

/** Helpers stop after this long without work, to free their memory. */
const IDLE_MS = 5 * 60_000;
/** After this many failed helpers, the pool stops starting new ones. */
const MAX_FAILURES = 3;
/** More helpers gave little more speed in tests, and each holds a model. */
const MAX_HELPERS = 6;

/** Helpers for this machine: about one per physical core. None with fewer
 * than four cores, where they would not beat the engine's own worker. */
export function defaultHelperCount(): number {
  const cores =
    typeof navigator === "undefined" ? 1 : navigator.hardwareConcurrency || 1;
  const helpers = Math.min(MAX_HELPERS, Math.floor(cores / 2));
  return helpers >= 2 ? helpers : 0;
}

function createHelperWorker(): HelperWorker {
  return new Worker(new URL("./session-helper.worker.ts", import.meta.url), {
    type: "module",
  }) as unknown as HelperWorker;
}

class Helper {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (response: HelperResponse) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly loaded = new Map<string, Promise<boolean>>();
  private readonly loadedNow = new Set<string>();
  private failed = false;

  constructor(
    private readonly worker: HelperWorker,
    private readonly onFail: (helper: Helper) => void,
  ) {
    worker.onmessage = ({ data }) => {
      const entry = this.pending.get(data.id);
      this.pending.delete(data.id);
      if (data.type === "error") {
        entry?.reject(deserializeError(data.error));
      } else {
        entry?.resolve(data);
      }
    };
    worker.onerror = (event) =>
      this.fail(new Error(event.message || "OCR helper worker crashed."));
  }

  load(modelUrl: string): Promise<boolean> {
    let loading = this.loaded.get(modelUrl);
    if (!loading) {
      loading = this.send({ type: "load", id: 0, modelUrl }).then(
        () => {
          this.loadedNow.add(modelUrl);
          return true;
        },
        (error: Error) => {
          this.fail(error);
          return false;
        },
      );
      this.loaded.set(modelUrl, loading);
    }
    return loading;
  }

  isLoaded(modelUrl: string): boolean {
    return !this.failed && this.loadedNow.has(modelUrl);
  }

  async run(modelUrl: string, inputs: Tensors): Promise<Tensors> {
    try {
      const response = await this.send(
        { type: "run", id: 0, modelUrl, inputs },
        tensorBuffers(inputs),
      );
      if (response.type !== "done" || !response.outputs) {
        throw new Error("OCR helper worker sent no output.");
      }
      return response.outputs;
    } catch (error) {
      this.fail(error as Error);
      throw error;
    }
  }

  terminate(): void {
    // Marked failed first, so the rejections below do not count as failures.
    this.failed = true;
    this.worker.terminate();
    const error = new Error("OCR helper worker stopped.");
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
  }

  private send(
    message: HelperRequest,
    transfer: Transferable[] = [],
  ): Promise<HelperResponse> {
    if (this.failed) {
      return Promise.reject(new Error("OCR helper worker failed."));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...message, id }, { transfer });
    });
  }

  private fail(error: Error): void {
    if (this.failed) {
      return;
    }
    this.failed = true;
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
    this.worker.terminate();
    this.onFail(this);
  }
}

export interface SessionPoolOptions extends HelperSetup {
  size: number;
  /** Overridable for tests. */
  createWorker?: () => HelperWorker;
  idleMs?: number;
}

export class SessionPool {
  private helpers: Helper[] = [];
  private failures = 0;
  private busy = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly size: number;
  private readonly setup: HelperSetup;
  private readonly createWorker: () => HelperWorker;
  private readonly idleMs: number;

  constructor(options: SessionPoolOptions) {
    this.size = options.size;
    this.setup = {
      wasmBaseUrl: options.wasmBaseUrl,
      wasmModule: options.wasmModule,
    };
    this.createWorker = options.createWorker ?? createHelperWorker;
    this.idleMs = options.idleMs ?? IDLE_MS;
  }

  /** Start the helpers, if they are not running, and load the model in the
   * last `count` of them (all by default). Does not wait for the loads. */
  prepare(modelUrl: string, count = this.size): void {
    this.start();
    for (const helper of this.helpers.slice(-count)) {
      void helper.load(modelUrl);
    }
    this.scheduleStop();
  }

  /** One lane per helper. Helpers that are still starting join when ready. */
  lanes(modelUrl: string): HelperLane[] {
    this.start();
    this.scheduleStop();
    return this.helpers.map((helper) => ({
      ready: helper.load(modelUrl),
      loaded: helper.isLoaded(modelUrl),
      run: (inputs) => this.track(helper.run(modelUrl, inputs)),
    }));
  }

  /** Run the model once on the last helper, the one that takes lines last.
   * Rejects if there is none. */
  run(modelUrl: string, inputs: Tensors): Promise<Tensors> {
    this.start();
    const helper = this.helpers.at(-1);
    if (!helper) {
      return Promise.reject(new Error("No OCR helper worker is running."));
    }
    return this.track(helper.run(modelUrl, inputs));
  }

  dispose(): void {
    clearTimeout(this.idleTimer);
    for (const helper of this.helpers) {
      helper.terminate();
    }
    this.helpers = [];
  }

  private async track<T>(work: Promise<T>): Promise<T> {
    this.busy++;
    try {
      return await work;
    } finally {
      this.busy--;
      this.scheduleStop();
    }
  }

  private start(): void {
    while (this.helpers.length < this.size && this.failures < MAX_FAILURES) {
      let worker: HelperWorker | undefined;
      try {
        worker = this.createWorker();
        worker.postMessage({ type: "setup", ...this.setup });
      } catch {
        worker?.terminate();
        this.failures = MAX_FAILURES;
        return;
      }
      this.helpers.push(
        new Helper(worker, (failed) => {
          this.failures++;
          this.helpers = this.helpers.filter((helper) => helper !== failed);
        }),
      );
    }
  }

  private scheduleStop(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.busy > 0) {
        this.scheduleStop();
      } else {
        this.dispose();
      }
    }, this.idleMs);
  }
}
