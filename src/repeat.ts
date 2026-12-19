import { setTimeout as sleep } from "node:timers/promises";
import type { CycleStatus } from "./cycle.ts";

export interface RepeatOptions {
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  readonly redact: (text: string) => string;
  readonly print: (line: string) => void;
}

/** Starts a cycle every `intervalMs`, or right after the previous one if that took longer. */
export async function repeat(cycle: () => Promise<CycleStatus>, options: RepeatOptions): Promise<void> {
  const { intervalMs, print, signal } = options;
  while (!signal.aborted) {
    const next = Date.now() + intervalMs;
    const status = await runSafely(cycle, options);
    if (status === "locked") throw new Error("another Night Watch is already running");
    if (signal.aborted) return;
    print(`Next cycle at ${new Date(Math.max(next, Date.now())).toISOString()}`);
    await sleep(Math.max(0, next - Date.now()), undefined, { signal }).catch(() => {});
  }
}

/** One broken cycle must not end the night. */
async function runSafely(cycle: () => Promise<CycleStatus>, { print, redact }: RepeatOptions): Promise<CycleStatus> {
  try {
    return await cycle();
  } catch (error) {
    print(redact(`The cycle failed: ${error instanceof Error ? error.message : String(error)}`));
    return "problems";
  }
}
