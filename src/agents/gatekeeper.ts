import { setTimeout as sleep } from "node:timers/promises";
import type { Git } from "../lib/git.ts";
import type { GitHub, PullRequest } from "../lib/github.ts";
import { retry } from "../lib/retry.ts";
import { SonarHttpError, type QualityGate, type SonarClient } from "../lib/sonar.ts";
import { branchName, type Job, type JobState, type StepHandlers, type StepResult, type StepResults } from "../types.ts";
import { saved } from "./fixer.ts";

export interface GatekeeperDeps {
  /** Git that can sign in to GitHub. */
  readonly git: Git;
  /** Absent in a dry run without a GitHub token. */
  readonly github?: GitHub;
  readonly sonar: Pick<SonarClient, "qualityGate">;
  readonly mirrorDir: string;
  readonly dryRun: boolean;
  readonly gateTimeoutMs?: number;
  readonly pollMs?: number;
  readonly retryDelaysMs?: readonly number[];
}

export type Decision =
  | { readonly action: "mark_ready" }
  | { readonly action: "keep_draft"; readonly reason: string }
  | { readonly action: "none" };

const GATE_TIMEOUT_MS = 30 * 60_000;
const POLL_MS = 30_000;

/** A pull request becomes ready only if the Fixer's tests AND the quality gate passed. */
export function decide(results: StepResults): Decision {
  if (results.draft_pr?.status !== "ok") return { action: "none" };
  if (results.test?.status !== "ok") return { action: "keep_draft", reason: "the tests did not pass" };
  if (results.gate?.status !== "ok") {
    return { action: "keep_draft", reason: results.gate?.reason ?? "the quality gate was not evaluated" };
  }
  return { action: "mark_ready" };
}

export function createGatekeeper(deps: GatekeeperDeps) {
  const { dryRun, git, github, mirrorDir, sonar } = deps;
  const { gateTimeoutMs = GATE_TIMEOUT_MS, pollMs = POLL_MS } = deps;
  const again = <T>(action: () => Promise<T>, signal: AbortSignal) => retry(action, signal, deps.retryDelaysMs);

  /** Throws if GitHub would refuse a push, so that no upgrade is paid for in vain. Pushes nothing. */
  async function checkPushAccess(commit: string, signal: AbortSignal): Promise<void> {
    try {
      const args = ["push", "--dry-run", "origin", `${commit}:refs/heads/nightwatch/access-check`];
      await again(() => git(args, { cwd: mirrorDir, signal }), signal);
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`cannot push to the target repo; GITHUB_TOKEN needs write access to Contents and Pull requests (${message})`);
    }
  }

  /** Before any work: stops a job whose branch or pull request already exists. */
  async function precheck({ job }: JobState, signal: AbortSignal): Promise<StepResult | undefined> {
    if (!github) return undefined;
    const branch = branchName(job);
    const [existing] = await again(() => github.pullRequests(branch, signal), signal);
    if (existing) {
      const state = existing.state.toLowerCase();
      return { status: "skipped", halt: true, reason: `${state} pull request already exists: ${existing.url}`, data: { url: existing.url } };
    }
    if (!(await again(() => remoteCommit(branch, signal), signal))) return undefined;
    return { status: "skipped", halt: true, reason: `branch ${branch} already exists on GitHub without a pull request; delete it to retry` };
  }

  async function push({ job, results }: JobState, signal: AbortSignal): Promise<StepResult> {
    if (dryRun) return { status: "skipped", reason: "dry run: not pushed" };
    const branch = branchName(job);
    const commit = saved(results, "commit", "commit");
    return again(async () => {
      const remote = await remoteCommit(branch, signal);
      if (remote === commit) return { status: "ok" };
      if (remote) return { status: "failed", reason: `branch ${branch} on GitHub has another commit; not overwriting it` };
      await git(["push", "origin", `${commit}:refs/heads/${branch}`], { cwd: mirrorDir, signal, timeoutMs: 600_000 });
      return { status: "ok" };
    }, signal);
  }

  async function draftPr({ job, results }: JobState, signal: AbortSignal): Promise<StepResult> {
    if (dryRun) return { status: "skipped", reason: "dry run: no pull request opened" };
    const pr = await again(async () => {
      const existing = await openPr(job, signal);
      if (existing) return existing;
      await client().createDraft({ branch: branchName(job), title: title(job), body: body(job, results) }, signal);
      const created = await openPr(job, signal);
      if (!created) throw new Error("the new pull request is not listed by GitHub yet");
      return created;
    }, signal);
    // The deadline is saved with this step, so a restart does not start the wait over.
    const gateDeadline = new Date(Date.now() + gateTimeoutMs).toISOString();
    return { status: "ok", data: { number: pr.number, url: pr.url, gateDeadline } };
  }

  async function gate({ results }: JobState, signal: AbortSignal): Promise<StepResult> {
    if (dryRun) return { status: "skipped", reason: "dry run: quality gate not evaluated" };
    const number = Number(results.draft_pr?.data?.number);
    const deadline = Date.parse(saved(results, "draft_pr", "gateDeadline"));
    for (;;) {
      const answer = await askGate(number, signal);
      if (typeof answer !== "string") return answer;
      const left = deadline - Date.now();
      if (left <= 0) return { status: "failed", reason: `no quality gate result in time: ${answer}`, data: { gate: "no result" } };
      await sleep(Math.min(pollMs, left), undefined, { signal });
    }
  }

  /** The final gate result, or why there is none yet. */
  async function askGate(number: number, signal: AbortSignal): Promise<StepResult | string> {
    try {
      const result = await sonar.qualityGate(number, signal);
      return result ? gateResult(result) : "SonarQube has not analysed the pull request";
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      const refused = error instanceof SonarHttpError && [401, 403].includes(error.status);
      return refused ? { status: "failed", reason: message, data: { gate: "no result" } } : message;
    }
  }

  async function finalize({ job, results }: JobState, signal: AbortSignal): Promise<StepResult> {
    const decision = decide(results);
    if (decision.action === "none") return { status: "ok" };
    return again(async () => {
      const pr = await openPr(job, signal);
      if (!pr) return { status: "failed", reason: "the pull request was closed before the gate finished" };
      if (decision.action === "keep_draft") {
        await client().setBody(pr.number, body(job, results, decision.reason), signal);
      } else if (pr.headRefOid !== saved(results, "commit", "commit")) {
        return { status: "failed", reason: "someone changed the branch after it was tested; left as it is" };
      } else if (pr.isDraft) {
        await client().markReady(pr.number, signal);
      }
      return { status: "ok", data: { ready: decision.action === "mark_ready" } };
    }, signal);
  }

  async function remoteCommit(branch: string, signal: AbortSignal): Promise<string | undefined> {
    const line = await git(["ls-remote", "origin", `refs/heads/${branch}`], { cwd: mirrorDir, signal });
    return line.split(/\s/)[0] || undefined;
  }

  async function openPr(job: Job, signal: AbortSignal): Promise<PullRequest | undefined> {
    return (await client().pullRequests(branchName(job), signal)).find((pr) => pr.state === "OPEN");
  }

  function client(): GitHub {
    if (!github) throw new Error("GITHUB_TOKEN is needed to open pull requests");
    return github;
  }

  const steps: Pick<StepHandlers, "push" | "draft_pr" | "gate" | "finalize"> = { push, draft_pr: draftPr, gate, finalize };
  return { checkPushAccess, precheck, ...steps };
}

function gateResult({ status, failedMetrics }: QualityGate): StepResult | string {
  if (status === "OK") return { status: "ok", data: { gate: "passed" } };
  if (status === "NONE") return "SonarQube has no quality gate for the pull request";
  const metrics = failedMetrics.length > 0 ? failedMetrics.join(", ") : status;
  return { status: "failed", reason: `quality gate failed: ${metrics}`, data: { gate: "failed" } };
}

const title = ({ pkg, from, to, kind }: Job): string => `${kind === "security" ? "Security: upgrade" : "Upgrade"} ${pkg} from ${from} to ${to}`;

function body(job: Job, results: StepResults, draftReason?: string): string {
  const files = saved(results, "upgrade", "changedFiles").split("\n").map((file) => `- \`${file.replaceAll("`", "'")}\``);
  const status = draftReason
    ? `**Left as a draft:** ${draftReason}`
    : "Opened as a draft. It is marked ready only if the SonarQube quality gate passes.";
  return [
    `Dependency Night Watch upgraded \`${job.pkg}\` from ${job.from} to ${job.to} (${job.kind}${job.severity ? `, ${job.severity}` : ""}).`,
    "", status, "",
    "The changes were made by a coding agent, and `npm ci` and `npm test` passed on this commit. Please review before merging.",
    "", "Changed files:", ...files
  ].join("\n");
}
