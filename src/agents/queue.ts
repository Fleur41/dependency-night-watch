import semver from "semver";
import type { Job, JobQueue, UpgradeKind } from "../types.ts";

export interface OutdatedEntry {
  readonly current?: string;
  readonly wanted?: string;
  readonly latest?: string;
}

/** `npm outdated --json`: a package used by several workspaces has a list of entries. */
export type Outdated = Readonly<Record<string, OutdatedEntry | readonly OutdatedEntry[]>>;

export interface Vulnerability {
  readonly name: string;
  readonly severity: string;
  readonly isDirect: boolean;
  /** `true`: fixed by an update within the declared ranges. An object: fixed by upgrading that direct dependency. */
  readonly fixAvailable: boolean | { readonly name: string; readonly version: string };
}

export interface QueueInput {
  readonly baseCommit: string;
  /** Packages the target repo's own package.json depends on. */
  readonly direct: ReadonlySet<string>;
  /** Installed version of each direct dependency. */
  readonly installed: Readonly<Record<string, string>>;
  readonly outdated: Outdated;
  readonly vulnerabilities: readonly Vulnerability[];
  readonly maxJobs: number;
  readonly isFinished: (job: Job) => boolean;
}

const KIND_ORDER: readonly UpgradeKind[] = ["security", "patch", "minor", "major"];
const SEVERITY_ORDER = ["critical", "high", "moderate", "low", "info"];
// Names become branch names and prompt text, so anything unusual is left to a person.
const PACKAGE_NAME = /^(?:@[a-z0-9-][a-z0-9._-]*\/)?[a-z0-9-][a-z0-9._-]*$/i;

/** Builds the queue: one job per package, security fixes first, then patch, minor and major upgrades. */
export function buildQueue(input: QueueInput): JobQueue {
  const notes: string[] = [];
  const jobs = new Map<string, Job>();
  for (const vulnerability of input.vulnerabilities) {
    const job = securityJob(vulnerability, input);
    if (typeof job === "string") notes.push(job);
    else addSecurityJob(jobs, job);
  }
  for (const pkg of Object.keys(input.outdated)) {
    const job = jobs.has(pkg) ? undefined : upgradeJob(pkg, input);
    if (job) jobs.set(pkg, job);
  }

  const open = [...jobs.values()].filter((job) => !input.isFinished(job)).sort(compareJobs);
  const waiting = open.length - input.maxJobs;
  if (waiting > 0) notes.push(`${waiting} more upgrade(s) are waiting for a later cycle.`);
  return { baseCommit: input.baseCommit, jobs: open.slice(0, input.maxJobs), notes };
}

/** The job that fixes a vulnerability, or a note saying why a person has to look at it. */
function securityJob({ name, severity, isDirect, fixAvailable }: Vulnerability, input: QueueInput): Job | string {
  const found = `${name} has a ${severity} vulnerability`;
  if (fixAvailable === false) return `${found} and no fix is available.`;
  if (fixAvailable === true && !isDirect) return `${found} in an indirect dependency; \`npm audit fix\` can update it.`;

  const pkg = fixAvailable === true ? name : fixAvailable.name;
  const to = fixAvailable === true ? outdatedEntry(pkg, input)?.wanted : fixAvailable.version;
  const job = createJob(pkg, to, input);
  // npm sometimes suggests going back to an older version.
  return job ? { ...job, kind: "security", severity } : `${found}, but npm suggests no newer version of ${pkg} to fix it.`;
}

function addSecurityJob(jobs: Map<string, Job>, job: Job): void {
  const other = jobs.get(job.pkg);
  if (!other) {
    jobs.set(job.pkg, job);
    return;
  }
  const severity = severityRank(job) < severityRank(other) ? job.severity : other.severity;
  jobs.set(job.pkg, { ...(semver.gt(job.to, other.to) ? job : other), ...(severity ? { severity } : {}) });
}

const upgradeJob = (pkg: string, input: QueueInput): Job | undefined =>
  createJob(pkg, outdatedEntry(pkg, input)?.latest, input);

function createJob(pkg: string, to: string | undefined, input: QueueInput): Job | undefined {
  const from = input.installed[pkg] ?? outdatedEntry(pkg, input)?.current;
  if (!input.direct.has(pkg) || !PACKAGE_NAME.test(pkg)) return undefined;
  if (!from || !to || !semver.valid(from) || !semver.valid(to) || !semver.gt(to, from)) return undefined;
  return { pkg, from, to, kind: upgradeKind(from, to), baseCommit: input.baseCommit };
}

function upgradeKind(from: string, to: string): UpgradeKind {
  if (semver.major(from) !== semver.major(to)) return "major";
  return semver.minor(from) === semver.minor(to) ? "patch" : "minor";
}

function outdatedEntry(pkg: string, { outdated }: QueueInput): OutdatedEntry | undefined {
  return [outdated[pkg] ?? []].flat().find((entry) => entry.current !== undefined);
}

function severityRank({ severity }: Job): number {
  const rank = SEVERITY_ORDER.indexOf(severity ?? "");
  return rank === -1 ? SEVERITY_ORDER.length : rank;
}

const compareJobs = (a: Job, b: Job): number =>
  KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || severityRank(a) - severityRank(b) || a.pkg.localeCompare(b.pkg);
