import { writeReport } from "./agents/reporter.ts";
import { readJson, writeJsonAtomic } from "./lib/files.ts";
import { acquireLock } from "./lib/lock.ts";
import type { Logger } from "./lib/log.ts";
import { jobLabel, type Job, type JobQueue, type StepHandlers } from "./types.ts";
import type { CheckpointStore } from "./workflow/checkpoint.ts";
import { runJob } from "./workflow/job-workflow.ts";
import type { Ledger } from "./workflow/ledger.ts";

export interface CycleDeps {
  readonly lockFile: string;
  /** The Scout's queue, kept until every job in it is finished. */
  readonly queueFile: string;
  readonly runsDir: string;
  readonly dryRun: boolean;
  readonly checkpoints: CheckpointStore;
  readonly ledger: Ledger;
  readonly handlers: StepHandlers;
  readonly createLog: (cycle: string) => Logger;
  readonly scout: (log: Logger, isFinished: (job: Job) => boolean) => Promise<JobQueue>;
  /** Stops a worker process that outlived a crashed run. */
  readonly stopLeftovers: () => Promise<boolean>;
  readonly redact: (text: string) => string;
  readonly signal: AbortSignal;
}

export type CycleStatus = "completed" | "problems" | "interrupted" | "locked";

interface SavedQueue {
  readonly cycle: string;
  readonly finished: boolean;
  readonly queue: JobQueue;
}

/** One cycle: finish the queue of an interrupted run, or scout for a new one, then write the report. */
export async function runCycle(deps: CycleDeps): Promise<CycleStatus> {
  const lock = await acquireLock(deps.lockFile);
  const startedAt = new Date().toISOString();
  if (!lock.acquired) {
    deps.createLog(startedAt)({ agent: "watch", step: "lock", status: "skipped", detail: `another run is active (pid ${lock.owner.pid})` });
    return "locked";
  }
  try {
    const previous = readJson<SavedQueue>(deps.queueFile);
    const unfinished = previous && !previous.finished ? previous : undefined;
    const cycle = unfinished?.cycle ?? startedAt;
    const log = deps.createLog(cycle);
    if (lock.staleOwner) {
      const { acquiredAt, pid } = lock.staleOwner;
      log({ agent: "watch", step: "crash", status: "info", detail: `the run started ${acquiredAt} (pid ${pid}) ended without cleaning up; took over its lock` });
    }
    return await runLocked(deps, log, cycle, unfinished?.queue);
  } finally {
    lock.release();
  }
}

async function runLocked(deps: CycleDeps, log: Logger, cycle: string, unfinished: JobQueue | undefined): Promise<CycleStatus> {
  const problems: string[] = [];
  let queue = unfinished;
  log({ agent: "watch", step: "cycle", status: unfinished ? "resumed" : "started" });
  try {
    if (await deps.stopLeftovers()) log({ agent: "watch", step: "crash", status: "info", detail: "stopped a worker left over from the crashed run" });
    if (!queue) {
      queue = await deps.scout(log, (job) => deps.ledger.get(job) !== undefined);
      writeJsonAtomic(deps.queueFile, { cycle, finished: false, queue } satisfies SavedQueue);
    }
    for (const job of queue.jobs) await runQueuedJob(job, deps, log, problems);
    writeJsonAtomic(deps.queueFile, { cycle, finished: true, queue } satisfies SavedQueue);
  } catch (error) {
    if (!deps.signal.aborted) problems.push(`The cycle stopped: ${messageOf(error)}`);
  }
  const interrupted = deps.signal.aborted;
  if (interrupted) log({ agent: "watch", step: "shutdown", status: "info", detail: "stopped on request; the next start resumes from the last checkpoint" });

  const { dryRun, ledger, redact, runsDir } = deps;
  const report = writeReport(runsDir, { now: new Date(), dryRun, outcomes: ledger.all(), queue, problems }, redact);
  log({ agent: "reporter", step: "report", status: "ok", detail: report });
  const status = problems.length > 0 ? "problems" : "completed";
  log({ agent: "watch", step: "cycle", status: problems.length > 0 ? "failed" : "ok", ...(problems[0] ? { detail: problems[0] } : {}) });
  return interrupted ? "interrupted" : status;
}

/** A job that cannot be completed keeps its checkpoint and does not hold up the others. */
async function runQueuedJob(job: Job, deps: CycleDeps, log: Logger, problems: string[]): Promise<void> {
  deps.signal.throwIfAborted();
  try {
    await runJob(job, { ...deps, log });
  } catch (error) {
    deps.signal.throwIfAborted();
    problems.push(`${jobLabel(job)} could not be completed and will resume in a later cycle: ${messageOf(error)}`);
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
