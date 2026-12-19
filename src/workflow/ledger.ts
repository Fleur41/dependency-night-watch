import { join } from "node:path";
import { readJson, writeJsonAtomic } from "../lib/files.ts";
import { jobKey, type Job, type JobOutcome } from "../types.ts";

/** Finished jobs, keyed by package, version and base commit. A job in the ledger is never run again. */
export class Ledger {
  private readonly path: string;

  constructor(stateDir: string) {
    this.path = join(stateDir, "ledger.json");
  }

  get(job: Job): JobOutcome | undefined {
    return this.read()[jobKey(job)];
  }

  all(): JobOutcome[] {
    return Object.values(this.read());
  }

  record(outcome: JobOutcome): void {
    writeJsonAtomic(this.path, { ...this.read(), [jobKey(outcome.job)]: outcome });
  }

  private read(): Record<string, JobOutcome> {
    return readJson<Record<string, JobOutcome>>(this.path) ?? {};
  }
}
