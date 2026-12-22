import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localDay, logFile, readLog, type LogEntry } from "../lib/log.ts";
import { jobLabel, type JobOutcome, type JobQueue } from "../types.ts";

export interface ReportInput {
  readonly now: Date;
  readonly dryRun: boolean;
  /** Every finished job on record; the report picks those of the last 24 hours. */
  readonly outcomes: readonly JobOutcome[];
  readonly log: readonly LogEntry[];
  readonly queue?: JobQueue | undefined;
  /** Problems of the cycle itself, such as a failed scan or a job that could not be completed. */
  readonly problems: readonly string[];
}

const DAY_MS = 24 * 60 * 60_000;
const MAX_REASON_CHARS = 400;
const CRASH_STEPS = ["crash", "resume", "shutdown"];

/** Writes the report of the last 24 hours, replacing the one of an earlier cycle on the same day. */
export function writeReport(runsDir: string, input: Omit<ReportInput, "log">, redact: (text: string) => string): string {
  const days = [new Date(input.now.getTime() - DAY_MS), input.now].map(localDay);
  const log = days.flatMap((day) => readLog(logFile(runsDir, day)));
  mkdirSync(runsDir, { recursive: true });
  const path = join(runsDir, `morning-report-${localDay(input.now)}.md`);
  writeFileSync(`${path}.tmp`, redact(renderReport({ ...input, log })));
  renameSync(`${path}.tmp`, path);
  return path;
}

export function renderReport(input: ReportInput): string {
  const { dryRun, now, problems, queue } = input;
  const recent = (time: string) => Date.parse(time) > now.getTime() - DAY_MS;
  const outcomes = latestPerUpgrade(input.outcomes.filter((outcome) => recent(outcome.finishedAt)));
  const updated = outcomes.filter((outcome) => outcome.status === "updated");
  const failed = outcomes.filter((outcome) => outcome.status === "failed");
  const skipped = outcomes.filter((outcome) => outcome.status === "skipped");
  const events = input.log.filter((entry) => entry.agent === "watch" && CRASH_STEPS.includes(entry.step) && recent(entry.time));
  const issues = queue?.sonarIssues;

  const summary = `${updated.length} ${dryRun ? "would be updated" : "updated"}, ${failed.length} failed, ${skipped.length} skipped`;
  return [
    `# Morning report ${localDay(now)}${dryRun ? " (dry run)" : ""}`,
    `Covers the 24 hours up to ${now.toISOString()}: ${summary}.`,
    ...(dryRun ? ["This was a dry run: nothing was pushed, no pull request was opened and no quality gate was evaluated."] : []),
    ...section("Needs you", needsYou(updated, failed, skipped, queue, problems, dryRun)),
    ...section(dryRun ? "Would be updated" : "Updated", updated.map(describe)),
    ...section("Failed", failed.map(describe)),
    ...section("Skipped", skipped.map(describe)),
    ...section("Crashes and resumes", events.map(describeEvent)),
    ...section("Open SonarQube issues on the main branch", [
      issues
        ? `${issues.total} open: ${issues.bugs} bugs, ${issues.vulnerabilities} vulnerabilities, ${issues.codeSmells} code smells`
        : "Not read in the latest cycle."
    ])
  ].join("\n\n") + "\n";
}

/**
 * One line per upgrade. A later cycle on a new base commit retries the same package and version, shares the
 * branch and pull request, and is usually skipped because that pull request exists. The latest try that got
 * further says more about the pull request, so a skip is shown only when there is no other try.
 */
function latestPerUpgrade(outcomes: readonly JobOutcome[]): JobOutcome[] {
  const rank = (outcome: JobOutcome) => [outcome.status === "skipped" ? 0 : 1, Date.parse(outcome.finishedAt)] as const;
  const latest = new Map<string, JobOutcome>();
  for (const outcome of outcomes) {
    const label = jobLabel(outcome.job);
    const seen = latest.get(label);
    const [tier, time] = rank(outcome);
    const [seenTier, seenTime] = seen ? rank(seen) : [-1, 0];
    if (tier > seenTier || (tier === seenTier && time >= seenTime)) latest.set(label, outcome);
  }
  return [...latest.values()];
}

function needsYou(
  updated: readonly JobOutcome[], failed: readonly JobOutcome[], skipped: readonly JobOutcome[],
  queue: JobQueue | undefined, problems: readonly string[], dryRun: boolean
): string[] {
  const ready = dryRun ? [] : updated.map((outcome) => `Review and merge ${jobLabel(outcome.job)}: ${link(outcome)}`);
  const look = [...failed, ...skipped].map((outcome) => {
    const url = link(outcome);
    return `Look at ${jobLabel(outcome.job)}${url ? `: ${url}` : ""} (${oneLine(outcome.reason ?? "no reason recorded")})`;
  });
  const open = [...updated, ...failed].filter(link).length;
  const conflicts = open > 1
    ? [`The ${open} pull requests share a base commit or lockfile, so merging one may cause lockfile conflicts in the others.`]
    : [];
  return [...problems.map(oneLine), ...ready, ...look, ...conflicts, ...(queue?.notes ?? []).map(oneLine)];
}

function describe(outcome: JobOutcome): string {
  const { job, results } = outcome;
  const url = link(outcome);
  const parts = [
    `**${job.pkg}** ${job.from} → ${job.to} (${job.kind}${job.severity ? `, ${job.severity}` : ""})`,
    ...(url ? [url] : []),
    `tests: ${results.test?.status === "ok" ? "passed" : results.test?.status ?? "not run"}`,
    `quality gate: ${results.gate?.data?.gate ?? "not evaluated"}`,
    ...(outcome.reason ? [`reason: ${oneLine(outcome.reason)}`] : [])
  ];
  return parts.join("; ");
}

const describeEvent = ({ time, job, step, detail }: LogEntry): string =>
  `${time} ${step}${job ? ` of ${job}` : ""}${detail ? `: ${oneLine(detail)}` : ""}`;

function link({ results }: JobOutcome): string | undefined {
  const url = results.draft_pr?.data?.url ?? results.prepare?.data?.url;
  return typeof url === "string" ? url : undefined;
}

const section = (heading: string, lines: readonly string[]): string[] => [
  `## ${heading}`,
  lines.length > 0 ? lines.map((line) => `- ${line}`).join("\n") : "Nothing."
];

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > MAX_REASON_CHARS ? `${line.slice(0, MAX_REASON_CHARS)}...` : line;
}
