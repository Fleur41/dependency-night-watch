import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { LogInput } from "../src/lib/log.ts";
import { STEPS, type StepHandlers, type StepName } from "../src/types.ts";
import { CheckpointStore } from "../src/workflow/checkpoint.ts";
import { runJob } from "../src/workflow/job-workflow.ts";
import { Ledger } from "../src/workflow/ledger.ts";
import { JOB, fakeHandlers, tempDir } from "./helpers.ts";

function setup(overrides: Partial<StepHandlers> = {}, dir = tempDir()) {
  const calls: StepName[] = [];
  const logged: LogInput[] = [];
  const shutdown = new AbortController();
  const deps = {
    handlers: fakeHandlers((step) => calls.push(step), overrides),
    checkpoints: new CheckpointStore(dir),
    ledger: new Ledger(dir),
    log: (entry: LogInput) => void logged.push(entry),
    redact: (text: string) => text.replaceAll("s3cret", "[redacted]"),
    signal: shutdown.signal
  };
  return { calls, logged, shutdown, deps, dir };
}

describe("runJob", () => {
  it("runs every step in order, passes results on and records the outcome", async () => {
    const { calls, deps } = setup({
      prepare: async () => ({ status: "ok", data: { branch: "b" } }),
      upgrade: async ({ job, results }) => ({ status: "ok", reason: `${job.pkg} on ${results.prepare?.data?.branch}` })
    });
    const outcome = await runJob(JOB, deps);
    expect(calls).toEqual([...STEPS]);
    expect(outcome.status).toBe("updated");
    expect(outcome.results.upgrade?.reason).toBe("@types/left-pad on b");
    expect(deps.ledger.get(JOB)).toEqual(outcome);
    expect(deps.checkpoints.load(JOB)).toBeUndefined();
  });

  it("never repeats a finished job on the same base commit", async () => {
    const { calls, deps } = setup();
    await runJob(JOB, deps);
    await runJob(JOB, deps);
    expect(calls).toHaveLength(STEPS.length);
    await runJob({ ...JOB, baseCommit: "def456" }, deps);
    expect(calls).toHaveLength(STEPS.length * 2);
  });

  it("skips to finalize after a failure and keeps the redacted reason", async () => {
    const { calls, deps } = setup({ test: async () => { throw new Error("tests failed with s3cret"); } });
    const outcome = await runJob(JOB, deps);
    expect(calls).toEqual(["prepare", "upgrade", "test", "finalize"]);
    expect(outcome).toMatchObject({ status: "failed", reason: "tests failed with [redacted]" });
    expect(outcome.results.push?.status).toBe("skipped");
  });

  it("records a halted job as skipped, not failed", async () => {
    const { deps } = setup({ prepare: async () => ({ status: "skipped", halt: true, reason: "PR exists" }) });
    expect(await runJob(JOB, deps)).toMatchObject({ status: "skipped", reason: "PR exists" });
  });

  it("resumes the interrupted step after a shutdown instead of failing the job", async () => {
    const first = setup({
      test: async () => {
        first.shutdown.abort(new Error("shutting down"));
        return { status: "failed", reason: "child killed" };
      }
    });
    await expect(runJob(JOB, first.deps)).rejects.toThrow();
    expect(first.deps.ledger.get(JOB)).toBeUndefined();

    const second = setup({}, first.dir);
    expect((await runJob(JOB, second.deps)).status).toBe("updated");
    expect(second.calls).toEqual(STEPS.slice(STEPS.indexOf("test")));
  });

  it("stops when a checkpoint cannot be saved", async () => {
    const { calls, deps } = setup();
    const save = deps.checkpoints.save.bind(deps.checkpoints);
    vi.spyOn(deps.checkpoints, "save").mockImplementation((job, checkpoint) => {
      if (checkpoint.completedNodeIds.includes("upgrade")) throw new Error("ENOSPC");
      save(job, checkpoint);
    });
    await expect(runJob(JOB, deps)).rejects.toThrow("ENOSPC");
    expect(calls).toEqual(["prepare", "upgrade"]);
  });

  it("resumes after SIGKILL mid-step without redoing finished steps", async () => {
    const dir = tempDir();
    const callsFile = join(dir, "calls.txt");
    const readCalls = () => (existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n") : []);
    const child = spawn(process.execPath, [fileURLToPath(new URL("./crash-child.ts", import.meta.url))], { cwd: dir, stdio: "ignore" });
    const exited = once(child, "exit");
    try {
      await vi.waitFor(() => expect(readCalls()).toContain("test"), { timeout: 20_000, interval: 25 });
    } finally {
      child.kill("SIGKILL");
    }
    expect((await exited)[1]).toBe("SIGKILL");
    expect(readCalls()).toEqual(["prepare", "upgrade", "test"]);

    const { deps, logged } = setup({}, dir);
    const handlers = fakeHandlers((step) => appendFileSync(callsFile, `${step}\n`));
    expect((await runJob(JOB, { ...deps, handlers })).status).toBe("updated");
    expect(readCalls()).toEqual(["prepare", "upgrade", "test", ...STEPS.slice(STEPS.indexOf("test"))]);
    expect(logged[0]).toMatchObject({ step: "resume", status: "resumed" });
  }, 30_000);
});
