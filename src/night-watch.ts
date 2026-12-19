import { join } from "node:path";
import { createFixer } from "./agents/fixer.ts";
import { createGatekeeper } from "./agents/gatekeeper.ts";
import { scout } from "./agents/scout.ts";
import { createRedactor, type Config } from "./config.ts";
import type { CycleDeps } from "./cycle.ts";
import { exec, type Exec } from "./lib/exec.ts";
import { createGit } from "./lib/git.ts";
import { GitHub } from "./lib/github.ts";
import { createLogger } from "./lib/log.ts";
import { SonarClient } from "./lib/sonar.ts";
import { createTirion } from "./lib/tirion.ts";
import { stopLeftoverWorker, workerCommand } from "./lib/worker.ts";
import { JobWorkspace } from "./lib/workspace.ts";
import type { StepHandlers } from "./types.ts";
import { CheckpointStore } from "./workflow/checkpoint.ts";
import { Ledger } from "./workflow/ledger.ts";

export interface NightWatchOptions {
  readonly root: string;
  readonly signal: AbortSignal;
  readonly echo?: (line: string) => void;
  readonly repoUrl?: string;
  readonly tirionCommand?: string;
}

/** Builds the agents for one target repo. Dry runs keep their own log, reports, ledger and checkpoints. */
export function createNightWatch(config: Config, options: NightWatchOptions): CycleDeps {
  const { root, signal, echo, repoUrl = `https://github.com/${config.repo}.git`, tirionCommand = "tirion" } = options;
  const { dryRun, githubToken } = config;
  const repoDir = config.repo.replace("/", "__");
  const runsDir = dryRun ? join(root, "runs", "dry-run") : join(root, "runs");
  const stateDir = join(runsDir, "state", repoDir);
  const workDir = join(root, "work", repoDir);
  const mirrorDir = join(workDir, "mirror");
  const jobDir = join(workDir, "job");
  const recordFile = join(root, "work", "worker.json");
  const redact = createRedactor(config);

  const remoteGit = createGit(exec, githubToken);
  const sonar = new SonarClient({ token: config.sonarToken, projectKey: config.sonarProjectKey });
  const fixer = createFixer({
    exec, recordFile, redact,
    tirion: createTirion({ command: tirionCommand, cwd: jobDir, timeoutMs: config.tirionTimeoutMs, recordFile }),
    workspace: new JobWorkspace(createGit(exec), { mirrorDir, jobDir }),
    outputDir: join(runsDir, "tirion")
  });
  const gatekeeper = createGatekeeper({
    git: remoteGit, sonar, mirrorDir, dryRun,
    ...(githubToken ? { github: new GitHub(exec, config.repo, githubToken) } : {})
  });
  const handlers: StepHandlers = {
    ...fixer,
    prepare: async (state, stepSignal) => (await gatekeeper.precheck(state, stepSignal)) ?? fixer.prepare(state, stepSignal),
    push: gatekeeper.push,
    draft_pr: gatekeeper.draft_pr,
    gate: gatekeeper.gate,
    finalize: gatekeeper.finalize
  };

  return {
    lockFile: join(root, "runs", "night-watch.lock"),
    queueFile: join(stateDir, "queue.json"),
    runsDir, dryRun, handlers, redact, signal,
    checkpoints: new CheckpointStore(stateDir),
    ledger: new Ledger(stateDir),
    createLog: (cycle) => createLogger({ runsDir, cycle, redact, ...(echo ? { echo } : {}) }),
    scout: async (log, isFinished) => {
      const queue = await scout({
        exec: recorded(recordFile), git: remoteGit, sonar, log, repoUrl, mirrorDir, maxJobs: config.maxJobsPerCycle, isFinished, signal
      });
      if (!dryRun && queue.jobs.length > 0) await gatekeeper.checkPushAccess(queue.baseCommit, signal);
      return queue;
    },
    stopLeftovers: () => stopLeftoverWorker(recordFile)
  };
}

/** Runs commands so that a later start can stop them if this process is killed. */
const recorded = (recordFile: string): Exec => (command, args, options) => {
  const worker = workerCommand(recordFile, command, args);
  return exec(worker.command, worker.args, { ...options, label: `${command} ${args[0] ?? ""}`.trim() });
};
