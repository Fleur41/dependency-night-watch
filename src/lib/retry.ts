import { setTimeout as sleep } from "node:timers/promises";

const DEFAULT_DELAYS_MS = [2_000, 10_000];

/** Repeats an action after a failure, such as a network blip. The action must be safe to repeat. */
export async function retry<T>(action: () => Promise<T>, signal: AbortSignal, delaysMs: readonly number[] = DEFAULT_DELAYS_MS): Promise<T> {
  for (const delayMs of delaysMs) {
    try {
      return await action();
    } catch {
      signal.throwIfAborted();
      await sleep(delayMs, undefined, { signal });
    }
  }
  return action();
}
