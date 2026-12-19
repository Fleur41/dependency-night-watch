import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STEPS, type Job, type StepHandler, type StepHandlers, type StepName } from "../src/types.ts";

export const tempDir = (): string => mkdtempSync(join(tmpdir(), "nightwatch-test-"));

export const JOB: Job = { pkg: "@types/left-pad", from: "1.0.0", to: "1.0.1", kind: "patch", baseCommit: "abc123" };

/** Handlers that succeed and report each call, with some steps replaced. */
export function fakeHandlers(onCall: (step: StepName) => void, overrides: Partial<StepHandlers> = {}): StepHandlers {
  const handler = (step: StepName): StepHandler => async (state, signal) => {
    onCall(step);
    return (await overrides[step]?.(state, signal)) ?? { status: "ok" };
  };
  return Object.fromEntries(STEPS.map((step) => [step, handler(step)])) as unknown as StepHandlers;
}
