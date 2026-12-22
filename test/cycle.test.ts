import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderReport, type ReportInput } from "../src/agents/reporter.ts";
import { runCycle, type CycleDeps } from "../src/cycle.ts";
import { acquireLock } from "../src/lib/lock.ts";
import { createLogger, localDay } from "../src/lib/log.ts";
import type { Job, JobOutcome, JobQueue, StepHandlers } from "../src/types.ts";
import { CheckpointStore } from "../src/workflow/checkpoint.ts";
import { Ledger } from "../src/workflow/ledger.ts";
import { JOB, fakeHandlers, tempDir } from "./helpers.ts";

const OTHER: Job = { ...JOB, pkg: "other" };
const QUEUE: JobQueue = { baseCommit: "abc123", jobs: [JOB, OTHER], notes: ["a note"] };

function setup(overrides: Partial<StepHandlers> = {}, change: Partial<CycleDeps> = {}, dir = tempDir()) {
  const calls: string[] = [];
  const shutdown = new AbortController();
  const redact = (text: string) => text;
  const deps: CycleDeps = {
    lockFile: join(dir, "lock"), queueFile: join(dir, "queue.json"), runsDir: dir, dryRun: false,
    checkpoints: new CheckpointStore(dir), ledger: new Ledger(dir), handlers: fakeHandlers((step) => calls.push(step), overrides),
    createLog: (cycle) => createLogger({ runsDir: dir, cycle, redact }),
    scout: async () => { calls.push("scout"); return QUEUE; },
    stopLeftovers: async () => false, redact, signal: shutdown.signal, ...change
  };
  const report = () => readFileSync(join(dir, `morning-report-${localDay(new Date())}.md`), "utf8");
  return { calls, deps, dir, report, shutdown };
}

describe("runCycle", () => {
  it("runs the queue, writes the report and scouts again next time", async () => {
    const { calls, deps, report } = setup();
    expect(await runCycle(deps)).toBe("completed");
    expect(report()).toContain("2 updated, 0 failed, 0 skipped");
    await runCycle(deps);
    expect(calls.filter((call) => call === "scout")).toHaveLength(2);
    expect(calls.filter((call) => call === "upgrade")).toHaveLength(2);
  });

  it("finishes an interrupted queue before scouting again, and reports the resume", async () => {
    const first = setup({ test: async () => { first.shutdown.abort(); return { status: "failed" }; } });
    expect(await runCycle(first.deps)).toBe("interrupted");
    const second = setup({}, {}, first.dir);
    expect(await runCycle(second.deps)).toBe("completed");
    expect(second.calls.slice(0, 2)).toEqual(["test", "commit"]);
    expect(second.calls).not.toContain("scout");
    expect(second.report()).toMatch(/Z resume of @types\/left-pad@1\.0\.1: checkpoint saved/);
  });

  it("reports a failed scan instead of a quiet night", async () => {
    const { deps, report } = setup({}, { scout: async () => { throw new Error("npm audit failed"); } });
    expect(await runCycle(deps)).toBe("problems");
    expect(report()).toContain("The cycle stopped: npm audit failed");
  });

  it("releases the lock when the saved queue cannot be read", async () => {
    const { deps } = setup();
    writeFileSync(deps.queueFile, "{");
    await expect(runCycle(deps)).rejects.toThrow();
    expect(await acquireLock(deps.lockFile)).toMatchObject({ acquired: true });
  });

  it("does nothing while another run holds the lock", async () => {
    const { calls, deps } = setup();
    await acquireLock(deps.lockFile);
    expect(await runCycle(deps)).toBe("locked");
    expect(calls).toEqual([]);
  });
});

describe("renderReport", () => {
  const now = new Date("2026-01-02T06:00:00Z");
  const url = (n: number) => `https://github.com/acme/app/pull/${n}`;
  const outcome = (change: Partial<JobOutcome>): JobOutcome => ({
    job: JOB, results: { test: { status: "ok" } }, status: "updated", finishedAt: "2026-01-02T01:00:00Z", ...change
  });
  const render = (change: Partial<ReportInput>) => renderReport({ now, dryRun: false, outcomes: [], log: [], problems: [], ...change });

  it("lists pull requests, failures with reasons, gate results and what needs a person", () => {
    const text = render({
      queue: QUEUE,
      outcomes: [
        outcome({ results: { test: { status: "ok" }, draft_pr: { status: "ok", data: { url: url(1) } }, gate: { status: "ok", data: { gate: "passed" } } } }),
        outcome({
          job: OTHER, status: "failed", reason: "quality gate failed:\nnew_violations",
          results: { test: { status: "ok" }, draft_pr: { status: "ok", data: { url: url(2) } }, gate: { status: "failed", data: { gate: "failed" } } }
        }),
        outcome({ job: { ...JOB, pkg: "last-week" }, finishedAt: "2025-12-25T01:00:00Z" })
      ]
    });
    expect(text).toContain(`- Review and merge @types/left-pad@1.0.1: ${url(1)}`);
    expect(text).toContain(`- Look at other@1.0.1: ${url(2)} (quality gate failed: new_violations)`);
    expect(text).toContain("quality gate: passed");
    expect(text).toContain("lockfile conflicts");
    expect(text).toContain("- a note");
    expect(text).not.toContain("last-week");
  });

  it("lists each upgrade once, keeping the try that says where its pull request stands", () => {
    const pr = { test: { status: "ok" }, draft_pr: { status: "ok", data: { url: url(1) } } } as const;
    const skip = { status: "skipped", reason: "open pull request already exists", job: { ...JOB, baseCommit: "newer" } } as const;
    const text = render({
      outcomes: [
        outcome({ status: "failed", reason: "no quality gate result in time", results: pr, finishedAt: "2026-01-02T01:00:00Z" }),
        outcome({ ...skip, finishedAt: "2026-01-02T03:00:00Z" })
      ]
    });
    expect(text).toContain("0 updated, 1 failed, 0 skipped");
    expect(text).toContain(`- Look at @types/left-pad@1.0.1: ${url(1)} (no quality gate result in time)`);
    expect(text).not.toContain("already exists");

    const later = render({
      outcomes: [
        outcome({ ...skip, finishedAt: "2026-01-02T02:00:00Z" }),
        outcome({ ...skip, reason: "closed pull request already exists", finishedAt: "2026-01-02T03:00:00Z" })
      ]
    });
    expect(later).toContain("0 updated, 0 failed, 1 skipped");
    expect(later).toContain("(closed pull request already exists)");
  });

  it("never calls the gate passed in a dry run", () => {
    const text = render({ dryRun: true, outcomes: [outcome({ results: { test: { status: "ok" }, gate: { status: "skipped" } } })] });
    expect(text).toContain("1 would be updated");
    expect(text).toContain("quality gate: not evaluated");
    expect(text).not.toContain("Review and merge");
  });
});
