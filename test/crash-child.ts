// Runs one job whose `test` step never ends, so the crash test can kill this process in the middle of it.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../src/lib/log.ts";
import { CheckpointStore } from "../src/workflow/checkpoint.ts";
import { runJob } from "../src/workflow/job-workflow.ts";
import { Ledger } from "../src/workflow/ledger.ts";
import { JOB, fakeHandlers } from "./helpers.ts";

const dir = process.argv[2];
if (!dir) throw new Error("usage: crash-child.ts <state dir>");

const redact = (text: string) => text;
setInterval(() => {}, 1_000);
await runJob(JOB, {
  handlers: fakeHandlers((step) => appendFileSync(join(dir, "calls.txt"), `${step}\n`), { test: () => new Promise(() => {}) }),
  checkpoints: new CheckpointStore(dir),
  ledger: new Ledger(dir),
  log: createLogger({ runsDir: dir, cycle: "crashed", redact }),
  redact,
  signal: new AbortController().signal
});
