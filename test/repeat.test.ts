import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { CycleStatus } from "../src/cycle.ts";
import { repeat } from "../src/repeat.ts";

function setup(intervalMs: number) {
  const shutdown = new AbortController();
  const printed: string[] = [];
  const options = {
    intervalMs, signal: shutdown.signal, redact: (text: string) => text.replaceAll("s3cret", "[redacted]"),
    print: (line: string) => void printed.push(line)
  };
  return { options, printed, shutdown };
}

describe("repeat", () => {
  it("keeps going after cycles that throw or report problems, with secrets masked", async () => {
    const { options, printed, shutdown } = setup(1);
    let cycles = 0;
    await repeat(async () => {
      cycles += 1;
      if (cycles === 1) throw new Error("disk full s3cret");
      if (cycles === 4) shutdown.abort();
      return cycles === 2 ? "problems" : "completed";
    }, options);
    expect(cycles).toBe(4);
    expect(printed[0]).toBe("The cycle failed: disk full [redacted]");
  });

  it("measures the interval from the start of a cycle and never overlaps cycles", async () => {
    const { options, shutdown } = setup(200);
    const starts: number[] = [];
    let running = 0;
    await repeat(async (): Promise<CycleStatus> => {
      expect(running).toBe(0);
      running += 1;
      starts.push(performance.now());
      // The second cycle takes longer than the interval.
      await sleep(starts.length === 2 ? 300 : 100);
      running -= 1;
      if (starts.length === 3) shutdown.abort();
      return "completed";
    }, options);
    const [first = 0, second = 0, third = 0] = starts;
    expect(second - first).toBeGreaterThanOrEqual(190);
    expect(third - second).toBeGreaterThanOrEqual(290);
  });

  it("stops at once when asked to while waiting", async () => {
    const { options, shutdown } = setup(60_000);
    let cycles = 0;
    setTimeout(() => shutdown.abort(), 50);
    await repeat(async () => { cycles += 1; return "completed"; }, options);
    expect(cycles).toBe(1);
  });

  it("stops when another run holds the lock", async () => {
    await expect(repeat(async () => "locked", setup(1).options)).rejects.toThrow("already running");
  });
});
