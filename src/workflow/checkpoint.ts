import { rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import { readJson, writeJsonAtomic } from "../lib/files.ts";
import { jobFileName, type Job } from "../types.ts";

export interface SavedCheckpoint {
  readonly job: Job;
  readonly savedAt: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

/** One checkpoint file per unfinished job, replaced atomically after every step. */
export class CheckpointStore {
  private readonly dir: string;

  constructor(stateDir: string) {
    this.dir = join(stateDir, "checkpoints");
  }

  save(job: Job, checkpoint: AgentWorkflowCheckpoint): void {
    const saved: SavedCheckpoint = { job, savedAt: new Date().toISOString(), checkpoint };
    writeJsonAtomic(this.path(job), saved);
  }

  load(job: Job): SavedCheckpoint | undefined {
    return readJson<SavedCheckpoint>(this.path(job));
  }

  clear(job: Job): void {
    rmSync(this.path(job), { force: true });
  }

  private path(job: Job): string {
    return join(this.dir, `${jobFileName(job)}.json`);
  }
}
