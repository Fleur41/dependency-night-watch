import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Exec } from "../lib/exec.ts";
import { readJson } from "../lib/files.ts";
import { syncMirror, type Git } from "../lib/git.ts";
import type { Logger } from "../lib/log.ts";
import type { SonarClient } from "../lib/sonar.ts";
import type { Job, JobQueue, SonarIssues } from "../types.ts";
import { buildQueue, type Outdated, type Vulnerability } from "./queue.ts";

export interface ScoutDeps {
  readonly exec: Exec;
  readonly git: Git;
  readonly sonar: Pick<SonarClient, "openIssues">;
  readonly log: Logger;
  readonly repoUrl: string;
  readonly mirrorDir: string;
  readonly maxJobs: number;
  readonly isFinished: (job: Job) => boolean;
  readonly signal: AbortSignal;
}

interface PackageJson {
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

interface NpmError {
  readonly error?: { readonly code?: string; readonly summary?: string };
}

const NPM_TIMEOUT_MS = 600_000;
// The audit service sometimes hangs; the next cycle tries again.
const AUDIT_TIMEOUT_MS = 180_000;

/** Updates the mirror clone, checks its dependencies and open SonarQube issues, and builds the job queue. */
export async function scout(deps: ScoutDeps): Promise<JobQueue> {
  const { git, log, mirrorDir, signal } = deps;
  const baseCommit = await timed(log, "sync", () => syncMirror(git, deps.repoUrl, mirrorDir, signal));
  const packageJson = readJson<PackageJson>(join(mirrorDir, "package.json"));
  if (!packageJson) throw new Error("the target repo has no package.json at its root");
  if (!["package-lock.json", "npm-shrinkwrap.json"].some((name) => existsSync(join(mirrorDir, name)))) {
    throw new Error("the target repo has no package-lock.json; only npm projects with a lockfile are supported");
  }
  const direct = new Set(
    Object.keys({ ...packageJson.dependencies, ...packageJson.devDependencies, ...packageJson.optionalDependencies })
  );

  // Install scripts stay off: nothing from the target repo runs in the clone that is pushed from.
  await timed(log, "install", () => npm(deps, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]));
  const outdated = await timed(log, "outdated", () => npmJson<Outdated>(deps, ["outdated", "--json"]));
  const audit = await readAudit(deps);

  const queue = buildQueue({
    baseCommit,
    direct,
    installed: installedVersions(mirrorDir, direct),
    outdated,
    vulnerabilities: audit.vulnerabilities,
    maxJobs: deps.maxJobs,
    isFinished: deps.isFinished
  });
  if (audit.problem) queue.notes.unshift(audit.problem);
  const sonarIssues = await readSonarIssues(deps, queue.notes);
  log({ agent: "scout", step: "queue", status: "ok", detail: `${queue.jobs.length} job(s) queued` });
  return { ...queue, ...(sonarIssues ? { sonarIssues } : {}) };
}

/**
 * A slow or failing audit service does not stop the other upgrades. Security fixes are then missing from the
 * queue, which the report says plainly.
 */
async function readAudit(deps: ScoutDeps): Promise<{ vulnerabilities: Vulnerability[]; problem?: string }> {
  try {
    const audit = await timed(deps.log, "audit", () =>
      npmJson<{ vulnerabilities?: Record<string, Vulnerability> }>(deps, ["audit", "--json"], AUDIT_TIMEOUT_MS)
    );
    if (!audit.vulnerabilities) throw new Error("npm audit returned no vulnerability list");
    return { vulnerabilities: Object.values(audit.vulnerabilities) };
  } catch (error) {
    deps.signal.throwIfAborted();
    return { vulnerabilities: [], problem: `Security fixes were not checked this cycle: ${messageOf(error)}` };
  }
}

/** SonarQube being down does not stop the upgrades; it is noted for the report. */
async function readSonarIssues({ log, signal, sonar }: ScoutDeps, notes: string[]): Promise<SonarIssues | undefined> {
  try {
    return await timed(log, "sonar_issues", () => sonar.openIssues(signal));
  } catch (error) {
    signal.throwIfAborted();
    notes.push(`Open SonarQube issues could not be read: ${messageOf(error)}`);
    return undefined;
  }
}

function installedVersions(dir: string, packages: ReadonlySet<string>): Record<string, string> {
  return Object.fromEntries(
    [...packages].flatMap((pkg) => {
      const version = readJson<{ version?: string }>(join(dir, "node_modules", pkg, "package.json"))?.version;
      return version ? [[pkg, version]] : [];
    })
  );
}

const npm = ({ exec, mirrorDir, signal }: ScoutDeps, args: readonly string[], okCodes = [0], timeoutMs = NPM_TIMEOUT_MS) =>
  exec("npm", args, { cwd: mirrorDir, signal, timeoutMs, okCodes });

/** `npm outdated` and `npm audit` exit 1 both when they find something and when they fail. */
async function npmJson<T extends object>(deps: ScoutDeps, args: readonly string[], timeoutMs?: number): Promise<T> {
  const { code, stdout, stderr } = await npm(deps, args, [0, 1], timeoutMs);
  if (stdout.trim() === "") {
    if (code === 0) return {} as T;
    throw new Error(`npm ${args[0]} failed: ${stderr.trim().slice(-500)}`);
  }
  const result = JSON.parse(stdout) as T & NpmError;
  const failure = result.error;
  if (code === 1 && failure && (failure.code || failure.summary)) {
    throw new Error(`npm ${args[0]} failed: ${failure.code ?? ""} ${failure.summary ?? ""}`.trim());
  }
  return result;
}

async function timed<T>(log: Logger, step: string, action: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const entry = { agent: "scout", step } as const;
  const durationMs = () => Math.round(performance.now() - started);
  log({ ...entry, status: "started" });
  try {
    const result = await action();
    log({ ...entry, status: "ok", durationMs: durationMs() });
    return result;
  } catch (error) {
    log({ ...entry, status: "failed", durationMs: durationMs(), detail: messageOf(error) });
    throw error;
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
