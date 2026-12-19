import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "../lib/exec.ts";
import { tail } from "../lib/exec.ts";
import { REGISTRY_HOST, type TirionRunner } from "../lib/tirion.ts";
import { stopLeftoverWorker, workerCommand } from "../lib/worker.ts";
import type { JobWorkspace } from "../lib/workspace.ts";
import { jobFileName, type Job, type JobState, type StepHandlers, type StepName, type StepResult } from "../types.ts";

export interface FixerDeps {
  readonly exec: Exec;
  readonly tirion: TirionRunner;
  readonly workspace: JobWorkspace;
  /** Where the running worker process is recorded. */
  readonly recordFile: string;
  /** Folder for Tirion's captured output. */
  readonly outputDir: string;
  readonly redact: (text: string) => string;
}

interface PackageJson {
  readonly scripts?: Record<string, string>;
}

interface Lockfile {
  readonly packages?: Record<string, { readonly version?: string }>;
}

const NPM_TIMEOUT_MS = 1_200_000;
const LOCKFILES = ["npm-shrinkwrap.json", "package-lock.json"];

/** The Fixer's steps. Each one can run again after a crash: it starts from saved Git objects, not from leftovers. */
export function createFixer(deps: FixerDeps): Pick<StepHandlers, "prepare" | "upgrade" | "test" | "commit"> {
  const { exec, recordFile, tirion, workspace } = deps;

  async function prepare({ job }: JobState, signal: AbortSignal): Promise<StepResult> {
    await stopLeftoverWorker(recordFile);
    if (await workspace.hasCommit(job.baseCommit, signal)) return { status: "ok" };
    return { status: "failed", reason: `base commit ${job.baseCommit} is no longer in the local clone` };
  }

  async function upgrade({ job }: JobState, signal: AbortSignal): Promise<StepResult> {
    await stopLeftoverWorker(recordFile);
    await workspace.reset(job.baseCommit, job.baseCommit, signal);
    const run = await tirion(upgradePrompt(job), signal);
    const outputFile = saveOutput(deps, job, `${run.stdout}\n--- stderr ---\n${run.stderr}\n`);
    if (run.status !== "succeeded") {
      const why = run.timedOut ? `timed out after ${run.timeoutMs} ms` : `exited ${run.exitCode}: ${tail(run.stderr || run.stdout, 500)}`;
      return { status: "failed", reason: `Tirion ${why}`, data: { outputFile } };
    }
    const tree = await workspace.snapshot(job.baseCommit, signal);
    const files = await workspace.changedFiles(job.baseCommit, tree, signal);
    const problem = await findProblem(workspace, job, tree, files, signal);
    const data = { outputFile, tree, changedFiles: files.join("\n"), upgradedAt: new Date().toISOString() };
    return problem ? { status: "failed", reason: problem, data } : { status: "ok", data };
  }

  async function test({ job, results }: JobState, signal: AbortSignal): Promise<StepResult> {
    await stopLeftoverWorker(recordFile);
    await workspace.reset(job.baseCommit, saved(results, "upgrade", "tree"), signal);
    await npm(["ci", "--no-audit", "--no-fund"], signal);
    await npm(["test"], signal);
    return { status: "ok" };
  }

  async function commit({ job, results }: JobState, signal: AbortSignal): Promise<StepResult> {
    const tree = saved(results, "upgrade", "tree");
    const sha = await workspace.commit(job, tree, saved(results, "upgrade", "upgradedAt"), signal);
    return { status: "ok", data: { commit: sha } };
  }

  async function npm(args: readonly string[], signal: AbortSignal): Promise<void> {
    const worker = workerCommand(recordFile, "npm", args);
    await exec(worker.command, worker.args, {
      cwd: workspace.jobDir, env: { CI: "1" }, label: `npm ${args[0]}`, timeoutMs: NPM_TIMEOUT_MS, signal
    });
  }

  return { prepare, upgrade, test, commit };
}

export function upgradePrompt({ pkg, from, to }: Job): string {
  return [
    `Upgrade the npm package ${pkg} from ${from} to ${to} in this repository.`,
    `Change its version in package.json, keeping the existing range style, and update the lockfile with npm so that exactly ${to} is installed.`,
    `This run may only use the network for ${REGISTRY_HOST}, and only in commands that name it. Add --registry=https://${REGISTRY_HOST}/ to each npm command that downloads packages, and run it on its own, not chained with other commands.`,
    "Then fix any code that the upgrade breaks, and run `npm test`, plus the lint and type check scripts if there are any.",
    "Do not run builds, servers or end-to-end tests: they may need hosts this run cannot reach, and the repository's CI covers them. List them as not run instead.",
    "Do not read .env files, including .env.example.",
    "Keep the change small: do not upgrade other direct dependencies or refactor unrelated code.",
    "Do not delete, skip or weaken tests, do not change the scripts in package.json, and do not touch .github.",
    "Do not commit, push or change git settings. Finish with a short summary of what you changed and anything left broken."
  ].join("\n");
}

/** Checks Tirion's result against what was asked, without relying on its own summary. */
async function findProblem(
  workspace: JobWorkspace, job: Job, tree: string, files: readonly string[], signal: AbortSignal
): Promise<string | undefined> {
  if (files.length === 0) return "Tirion made no changes";
  if (files.some((file) => file.startsWith(".github/"))) return "the upgrade changed files in .github, which needs a person";

  const lockName = LOCKFILES.find((name) => files.includes(name));
  if (!lockName) return "the upgrade did not change the lockfile";
  const lock = await readTreeJson<Lockfile>(workspace, tree, lockName, signal);
  const version = lock.packages?.[`node_modules/${job.pkg}`]?.version;
  if (version !== job.to) return `the lockfile has ${job.pkg} ${version ?? "missing"} instead of ${job.to}`;

  const before = await readTreeJson<PackageJson>(workspace, job.baseCommit, "package.json", signal);
  const after = await readTreeJson<PackageJson>(workspace, tree, "package.json", signal);
  const sameScripts = JSON.stringify(before.scripts ?? {}) === JSON.stringify(after.scripts ?? {});
  return sameScripts ? undefined : "the upgrade changed the scripts in package.json, which needs a person";
}

async function readTreeJson<T>(workspace: JobWorkspace, tree: string, path: string, signal: AbortSignal): Promise<T> {
  return JSON.parse(await workspace.readFile(tree, path, signal)) as T;
}

function saveOutput({ outputDir, redact }: FixerDeps, job: Job, output: string): string {
  mkdirSync(outputDir, { recursive: true });
  const path = join(outputDir, `${jobFileName(job)}.log`);
  writeFileSync(path, redact(output));
  return path;
}

/** A value an earlier step saved in the checkpoint. */
export function saved(results: JobState["results"], step: StepName, name: string): string {
  const value = results[step]?.data?.[name];
  if (typeof value !== "string") throw new Error(`step ${step} saved no ${name}`);
  return value;
}
