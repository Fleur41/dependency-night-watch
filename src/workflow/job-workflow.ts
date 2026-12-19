import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  WorkflowGraphChangedError,
  defineWorkflow,
  inputStep,
  tool,
  toolStep,
  type AgentWorkflowRunOutput,
  type JsonObject
} from "@future-agi/omega-core";
import type { Logger } from "../lib/log.ts";
import {
  STEPS,
  STEP_AGENT,
  jobLabel,
  type Job,
  type JobOutcome,
  type JobState,
  type StepHandlers,
  type StepName,
  type StepResult
} from "../types.ts";
import type { CheckpointStore } from "./checkpoint.ts";
import type { Ledger } from "./ledger.ts";

export interface JobRunnerDeps {
  readonly handlers: StepHandlers;
  readonly checkpoints: CheckpointStore;
  readonly ledger: Ledger;
  readonly log: Logger;
  readonly redact: (text: string) => string;
  readonly signal: AbortSignal;
}

// Each step receives the state returned by the step before it.
const JOB_WORKFLOW = defineWorkflow({
  id: "dependency-upgrade",
  name: "Dependency upgrade",
  steps: [
    inputStep(),
    ...STEPS.map((step, index) => {
      const state = index === 0 ? "{{input}}" : `{{nodes.${STEPS[index - 1]}.content}}`;
      return toolStep(step, step, { arguments: { state } });
    })
  ]
}).workflow;

/**
 * Runs one job to its outcome, continuing from its saved checkpoint if there is one. Throws only when the
 * run was interrupted or its state could not be saved; the checkpoint then stays for the next start.
 */
export async function runJob(job: Job, deps: JobRunnerDeps): Promise<JobOutcome> {
  const { checkpoints, ledger } = deps;
  if (!ledger.get(job)) {
    const run = await runOrResume(job, deps);
    if (run.status !== "succeeded") throw new Error(deps.redact(`job ${jobLabel(job)} stopped: ${JSON.stringify(run.output)}`));
  }
  const outcome = ledger.get(job);
  if (!outcome) throw new Error(`job ${jobLabel(job)} ended without an outcome`);
  checkpoints.clear(job);
  return outcome;
}

async function runOrResume(job: Job, deps: JobRunnerDeps): Promise<AgentWorkflowRunOutput> {
  const { checkpoints, log, signal } = deps;
  const tools = new ToolRegistry();
  for (const step of STEPS) tools.register(stepTool(step, deps));
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools }),
    // Every step is safe to repeat, so the interrupted one simply runs again on resume.
    journal: false,
    onCheckpoint: (checkpoint) => checkpoints.save(job, checkpoint)
  });
  const input = { input: { job, results: {} } satisfies JobState as JsonObject, signal };

  const saved = checkpoints.load(job);
  if (!saved) return runner.run(JOB_WORKFLOW, input);

  const entry = { agent: "watch", job: jobLabel(job), step: "resume" } as const;
  try {
    const next = saved.checkpoint.nextNodeIds.join(", ") || "the interrupted step";
    log({ ...entry, status: "resumed", detail: `checkpoint saved ${saved.savedAt}; continuing with ${next}` });
    return await runner.resume(JOB_WORKFLOW, input, { checkpoint: saved.checkpoint });
  } catch (error) {
    if (!(error instanceof WorkflowGraphChangedError)) throw error;
    log({ ...entry, status: "info", detail: "the workflow changed since the checkpoint; starting the job again" });
    return runner.run(JOB_WORKFLOW, input);
  }
}

function stepTool(step: StepName, deps: JobRunnerDeps) {
  return tool({
    name: step,
    description: `Dependency upgrade step: ${step}`,
    inputSchema: { type: "object", properties: { state: { type: "object" } }, required: ["state"] },
    execute: async (input: JsonObject) => {
      const state = input.state as unknown as JobState;
      const result = await runStep(step, state, deps);
      const next: JobState = { job: state.job, results: { ...state.results, [step]: result } };
      // Recorded before the step's checkpoint is saved, and safe to record twice.
      if (step === "finalize") deps.ledger.record(toOutcome(next));
      return next as unknown as JsonObject;
    }
  });
}

async function runStep(step: StepName, state: JobState, deps: JobRunnerDeps): Promise<StepResult> {
  const { handlers, log, redact, signal } = deps;
  const entry = { agent: STEP_AGENT[step], job: jobLabel(state.job), step };
  if (step !== "finalize" && findHalt(state)) {
    log({ ...entry, status: "skipped", detail: "an earlier step stopped the job" });
    return { status: "skipped" };
  }

  signal.throwIfAborted();
  const started = performance.now();
  log({ ...entry, status: "started" });
  let result: StepResult;
  try {
    result = await handlers[step](state, signal);
  } catch (error) {
    result = { status: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
  // A shutdown kills the step's child processes. That is not the upgrade's failure, so do not save it as one.
  if (result.status === "failed") signal.throwIfAborted();

  const reason = result.reason === undefined ? undefined : redact(result.reason);
  log({
    ...entry,
    status: result.status,
    durationMs: Math.round(performance.now() - started),
    ...(reason ? { detail: reason } : {})
  });
  return { ...result, ...(reason === undefined ? {} : { reason }) };
}

/** The first result that stopped the job, if any. */
export function findHalt({ results }: JobState): StepResult | undefined {
  return STEPS.map((step) => results[step]).find((result) => result?.status === "failed" || result?.halt);
}

function toOutcome(state: JobState): JobOutcome {
  const halt = findHalt(state);
  const stopped = halt?.status === "failed" ? "failed" : "skipped";
  return {
    ...state,
    status: halt ? stopped : "updated",
    ...(halt?.reason ? { reason: halt.reason } : {}),
    finishedAt: new Date().toISOString()
  };
}
