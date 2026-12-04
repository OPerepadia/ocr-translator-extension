import { describe, expect, it, vi } from "vitest";
import { runOnLanes, type RunModel } from "./lanes";
import type { HelperLane, Tensors } from "./session-pool";

/** A run that answers with the input value plus `offset`, so a result shows
 * which worker ran it. */
function runner(offset: number): RunModel & { calls: number } {
  const run = Object.assign(
    async (inputs: Tensors): Promise<Tensors> => {
      run.calls++;
      const value = (inputs.x.data as Float32Array)[0];
      return {
        y: {
          type: "float32",
          data: Float32Array.of(value + offset),
          dims: [1],
        },
      };
    },
    { calls: 0 },
  );
  return run;
}

function helper(run: RunModel, ready = Promise.resolve(true)): HelperLane {
  return { ready, loaded: false, run };
}

const task = async (index: number, run: RunModel): Promise<number> => {
  const outputs = await run({
    x: { type: "float32", data: Float32Array.of(index), dims: [1] },
  });
  return (outputs.y.data as Float32Array)[0];
};

describe("runOnLanes", () => {
  it("runs every task here when there are no helpers", async () => {
    const local = runner(0);
    const started: number[] = [];

    const results = await runOnLanes({
      count: 4,
      local,
      helpers: [],
      task,
      isCancelled: () => false,
      onStart: (index) => started.push(index),
    });

    expect(results).toEqual([0, 1, 2, 3]);
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it("leaves the tasks to helpers that are already loaded", async () => {
    const local = runner(0);
    const first = runner(100);
    const second = runner(200);

    const results = await runOnLanes({
      count: 6,
      local,
      helpers: [
        { ...helper(first), loaded: true },
        { ...helper(second), loaded: true },
      ],
      task,
      isCancelled: () => false,
    });

    expect(local.calls).toBe(0);
    expect(first.calls + second.calls).toBe(6);
    expect(first.calls).toBeGreaterThan(0);
    expect(second.calls).toBeGreaterThan(0);
    // Results keep the task order, whichever helper ran them.
    expect(results.map((value) => value % 100)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("does a failed helper's task here and goes on", async () => {
    const local = runner(0);
    const failing = vi.fn(async () => {
      throw new Error("helper crashed");
    });
    const onHelperError = vi.fn();

    const results = await runOnLanes({
      count: 3,
      local,
      helpers: [{ ...helper(failing), loaded: true }],
      task,
      isCancelled: () => false,
      onHelperError,
    });

    expect(results).toEqual([0, 1, 2]);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(onHelperError).toHaveBeenCalledTimes(1);
    expect(local.calls).toBe(3);
  });

  it("finishes without a helper that is still loading", async () => {
    const local = runner(0);
    const loading = runner(100);

    const results = await runOnLanes({
      count: 3,
      local,
      helpers: [helper(loading, new Promise(() => {}))],
      task,
      isCancelled: () => false,
    });

    expect(results).toEqual([0, 1, 2]);
    expect(loading.calls).toBe(0);
  });

  it("stops taking tasks once cancelled", async () => {
    const local = runner(0);
    let cancelled = false;

    const running = runOnLanes({
      count: 5,
      local,
      helpers: [],
      task: async (index, run) => {
        if (index === 1) {
          cancelled = true;
        }
        return task(index, run);
      },
      isCancelled: () => cancelled,
    });

    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(local.calls).toBe(2);
  });

  it("keeps the last helper waiting while it is busy", async () => {
    const local = runner(0);
    const first = runner(100);
    const last = runner(200);
    let finishBusy!: () => void;
    const busy = new Promise<void>((resolve) => {
      finishBusy = resolve;
    });

    const running = runOnLanes({
      count: 4,
      local,
      helpers: [
        { ...helper(first), loaded: true },
        { ...helper(last), loaded: true },
      ],
      lastHelperBusy: busy,
      task,
      isCancelled: () => false,
    });

    await expect(running).resolves.toHaveLength(4);
    expect(last.calls).toBe(0);
    expect(first.calls).toBe(4);
    finishBusy();
  });

  it("reports a task's own error", async () => {
    await expect(
      runOnLanes({
        count: 2,
        local: runner(0),
        helpers: [],
        task: async () => {
          throw new Error("bad crop");
        },
        isCancelled: () => false,
      }),
    ).rejects.toThrow("bad crop");
  });
});
