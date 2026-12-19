export const STEPS = ["prepare", "upgrade", "test", "commit", "push", "draft_pr", "gate", "finalize"] as const;
export type StepName = (typeof STEPS)[number];

export type AgentName = "scout" | "fixer" | "gatekeeper" | "reporter" | "watch";

export const STEP_AGENT: Readonly<Record<StepName, AgentName>> = {
  prepare: "fixer",
  upgrade: "fixer",
  test: "fixer",
  commit: "fixer",
  push: "gatekeeper",
  draft_pr: "gatekeeper",
  gate: "gatekeeper",
  finalize: "gatekeeper"
};

export type UpgradeKind = "security" | "patch" | "minor" | "major";

/** One job is one package upgrade on top of one base commit. */
export type Job = {
  pkg: string;
  from: string;
  to: string;
  kind: UpgradeKind;
  baseCommit: string;
  /** npm audit severity, for security upgrades. */
  severity?: string;
};

export type SonarIssues = { total: number; bugs: number; vulnerabilities: number; codeSmells: number };

/** What the Scout hands on: the jobs of one cycle, and what a person should know about the rest. */
export type JobQueue = {
  baseCommit: string;
  jobs: Job[];
  notes: string[];
  sonarIssues?: SonarIssues;
};

export type StepResult = {
  status: "ok" | "failed" | "skipped";
  reason?: string;
  /** Stops the remaining steps without counting the job as failed. A failed step always stops them. */
  halt?: boolean;
  data?: Record<string, string | number | boolean>;
};

export type StepResults = Partial<Record<StepName, StepResult>>;

export type JobState = { job: Job; results: StepResults };

export type JobOutcome = JobState & {
  status: "updated" | "failed" | "skipped";
  reason?: string;
  finishedAt: string;
};

export type StepHandler = (state: JobState, signal: AbortSignal) => Promise<StepResult>;
export type StepHandlers = Readonly<Record<StepName, StepHandler>>;

/** Identifies a finished job in the ledger: package, version and base commit. */
export const jobKey = (job: Job): string => `${job.pkg}@${job.to}#${job.baseCommit}`;

/** The job key as a file name; package names may contain a slash. */
export const jobFileName = (job: Job): string => encodeURIComponent(jobKey(job));

export const jobLabel = (job: Job): string => `${job.pkg}@${job.to}`;

export const branchName = (job: Job): string => `nightwatch/${job.pkg}-${job.to}`;
