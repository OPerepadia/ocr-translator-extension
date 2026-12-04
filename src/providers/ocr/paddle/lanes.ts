// Shares a list of model runs, such as one per text line, between the engine's
// worker and its helper workers.

import type { HelperLane } from "./session-pool";
import type { Tensors } from "./tensors";

/** Runs a model on the worker that took the task: here or on a helper. */
export type RunModel = (inputs: Tensors) => Promise<Tensors>;

export interface LaneOptions<T> {
  count: number;
  /** Runs the model on the engine's own worker. */
  local: RunModel;
  helpers: readonly HelperLane[];
  /** The last helper takes tasks only once this settles. */
  lastHelperBusy?: Promise<unknown>;
  task: (index: number, run: RunModel) => Promise<T>;
  isCancelled: () => boolean;
  /** Called as each task is taken. */
  onStart?: (index: number) => void;
  /** Called when a helper fails; its task is then done here. */
  onHelperError?: (error: unknown) => void;
}

/** Run `count` tasks here and on the helpers at once. Each takes the next task
 * when it is free. Results keep the task order.
 *
 * A run blocks this worker, which holds up the helpers' replies, so once a
 * helper is ready this worker only hands out tasks. A helper that fails does
 * its task here, and so do the tasks it would have taken next. */
export async function runOnLanes<T>(options: LaneOptions<T>): Promise<T[]> {
  const { count, local, helpers, task, isCancelled, onStart } = options;
  const results = new Array<T>(count);
  if (count === 0) {
    return results;
  }
  let next = 0;
  let stopped = false;
  let allTaken!: () => void;
  const taken = new Promise<false>((resolve) => {
    allTaken = () => resolve(false);
  });
  const take = (): number | undefined => {
    if (stopped || next >= count) {
      return undefined;
    }
    throwIfCancelled(isCancelled);
    const index = next++;
    if (next === count) {
      allTaken();
    }
    onStart?.(index);
    return index;
  };

  let helperJoined = helpers.some((helper) => helper.loaded);
  const localLane = async (): Promise<void> => {
    if (helperJoined) {
      return;
    }
    for (let index = take(); index !== undefined; index = take()) {
      results[index] = await task(index, local);
      if (helpers.length > 0) {
        // Let replies from helpers in.
        await yieldToEvents();
      }
      if (helperJoined) {
        return;
      }
    }
  };
  const helperLane = async (
    helper: HelperLane,
    busy: Promise<unknown> | undefined,
  ): Promise<void> => {
    // A helper that is still starting joins only if tasks are left by then.
    if (
      !(await Promise.race([helper.ready, taken])) ||
      (busy && !(await Promise.race([busy.then(() => true), taken])))
    ) {
      return;
    }
    helperJoined = true;
    let run = helper.run;
    for (let index = take(); index !== undefined; index = take()) {
      try {
        results[index] = await task(index, run);
      } catch (error) {
        if (run === local) {
          throw error;
        }
        options.onHelperError?.(error);
        run = local;
        results[index] = await task(index, run);
      }
    }
  };

  const lanes = [
    localLane(),
    ...helpers.map((helper, number) =>
      helperLane(
        helper,
        number === helpers.length - 1 ? options.lastHelperBusy : undefined,
      ),
    ),
  ];
  try {
    await Promise.all(
      lanes.map((lane) =>
        lane.catch((error: unknown) => {
          stopped = true;
          allTaken();
          throw error;
        }),
      ),
    );
  } finally {
    stopped = true;
  }
  return results;
}

export function throwIfCancelled(isCancelled: () => boolean): void {
  if (isCancelled()) {
    throw new DOMException("Aborted", "AbortError");
  }
}

function yieldToEvents(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
