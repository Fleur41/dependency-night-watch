import { describe, expect, it } from "vitest";
import { createGatekeeper, decide, type GatekeeperDeps } from "../src/agents/gatekeeper.ts";
import type { Exec } from "../src/lib/exec.ts";
import { GitHub, type PullRequest } from "../src/lib/github.ts";
import { SonarClient, SonarHttpError, type QualityGate } from "../src/lib/sonar.ts";
import type { JobState, StepResult, StepResults } from "../src/types.ts";
import { JOB } from "./helpers.ts";

const signal = new AbortController().signal;
const ok: StepResult = { status: "ok" };
const COMMIT = "c0ffee";
const BRANCH = "nightwatch/@types/left-pad-1.0.1";
const PASSED: QualityGate = { status: "OK", failedMetrics: [] };

const pr = (change: Partial<PullRequest> = {}): PullRequest => ({
  number: 7, url: "https://github.com/acme/app/pull/7", state: "OPEN", isDraft: true, headRefOid: COMMIT, isCrossRepository: false, ...change
});

/** A Gatekeeper on an in-memory GitHub; `gates` are SonarQube's answers in order, the last one repeating. */
function setup(change: Partial<GatekeeperDeps> & { prs?: PullRequest[]; remote?: string; gates?: (QualityGate | Error | undefined)[] } = {}) {
  const { prs = [], gates = [PASSED], ...deps } = change;
  let remote = change.remote;
  const calls: string[] = [];
  const gh: Exec = async (_command, args, options) => {
    expect(args.join(" ")).not.toContain("gh-token");
    expect(options?.env?.GH_TOKEN).toBe("gh-token");
    const name = args.slice(0, 2).join(" ");
    if (name !== "pr list") calls.push(name);
    if (name === "pr create") prs.unshift(pr());
    if (name === "pr ready") prs[0] = pr({ isDraft: false });
    if (args[0] === "api") calls.push(args.at(-1) ?? "");
    return { code: 0, stdout: name === "pr list" ? JSON.stringify(prs) : "", stderr: "" };
  };
  const gatekeeper = createGatekeeper({
    git: async (args) => {
      if (args[0] === "ls-remote") return remote ? `${remote}\trefs/heads/${BRANCH}` : "";
      calls.push(args.join(" "));
      remote = COMMIT;
      return "";
    },
    github: new GitHub(gh, "acme/app", "gh-token"),
    sonar: {
      qualityGate: async () => {
        const answer = gates.length > 1 ? gates.shift() : gates[0];
        if (answer instanceof Error) throw answer;
        return answer;
      }
    },
    mirrorDir: "/mirror", dryRun: false, gateTimeoutMs: 1_000, pollMs: 1, retryDelaysMs: [], ...deps
  });
  const state: JobState = {
    job: JOB, results: { test: ok, upgrade: { status: "ok", data: { changedFiles: "package.json" } }, commit: { status: "ok", data: { commit: COMMIT } } }
  };
  const run = async (...steps: ("push" | "draft_pr" | "gate" | "finalize")[]) => {
    let result: StepResult = ok;
    for (const step of steps) {
      result = await gatekeeper[step](state, signal);
      state.results = { ...state.results, [step]: result };
    }
    return result;
  };
  return { gatekeeper, run, state, calls, prs };
}

describe("decide", () => {
  const failed: StepResult = { status: "failed", reason: "quality gate failed: new_violations" };
  it.each<[string, StepResults, string]>([
    ["tests and gate passed", { test: ok, draft_pr: ok, gate: ok }, "mark_ready"],
    ["the gate failed", { test: ok, draft_pr: ok, gate: failed }, "keep_draft"],
    ["the gate was skipped", { test: ok, draft_pr: ok, gate: { status: "skipped" } }, "keep_draft"],
    ["the gate is missing", { test: ok, draft_pr: ok }, "keep_draft"],
    ["the tests failed", { test: failed, draft_pr: ok, gate: ok }, "keep_draft"],
    ["there is no pull request", { test: ok, gate: ok }, "none"]
  ])("when %s", (_name, results, action) => {
    expect(decide(results).action).toBe(action);
  });
});

describe("gatekeeper", () => {
  it("pushes, opens a draft and marks it ready after the gate passes, without merging", async () => {
    const { run, calls } = setup({ gates: [undefined, new Error("HTTP 503"), PASSED] });
    expect(await run("push", "draft_pr", "gate", "finalize")).toEqual({ status: "ok", data: { ready: true } });
    expect(calls).toEqual([`push origin ${COMMIT}:refs/heads/${BRANCH}`, "pr create", "pr ready"]);
  });

  it("changes nothing when every step is repeated", async () => {
    const { run, calls } = setup();
    await run("push", "push", "draft_pr", "draft_pr", "gate", "finalize", "finalize");
    expect(calls).toHaveLength(3);
  });

  it("leaves the draft open with the reason when the gate fails", async () => {
    const { run, calls, state } = setup({ gates: [{ status: "ERROR", failedMetrics: ["new_violations"] }] });
    await run("push", "draft_pr", "gate", "finalize");
    expect(state.results.gate).toMatchObject({ status: "failed", reason: "quality gate failed: new_violations" });
    expect(calls).not.toContain("pr ready");
    expect(calls.at(-1)).toContain("**Left as a draft:** quality gate failed: new_violations");
  });

  it("gives up on the gate at the saved deadline, and at once when access is refused", async () => {
    const late = setup({ gates: [undefined], gateTimeoutMs: 0 });
    expect((await late.run("draft_pr", "gate")).reason).toContain("no quality gate result in time");
    const refused = setup({ gates: [new SonarHttpError("qualitygates/project_status", 401)], gateTimeoutMs: 60_000 });
    expect((await refused.run("draft_pr", "gate")).reason).toContain("HTTP 401");
  });

  it("does not mark a pull request ready when its branch changed after the tests", async () => {
    const { run, calls, prs } = setup();
    await run("push", "draft_pr", "gate");
    prs[0] = pr({ headRefOid: "someone-else" });
    expect((await run("finalize")).status).toBe("failed");
    expect(calls).not.toContain("pr ready");
  });

  it.each([["OPEN"], ["CLOSED"]] as const)("skips a job that already has an %s pull request", async (state) => {
    const { gatekeeper, state: job } = setup({ prs: [pr({ state })] });
    expect(await gatekeeper.precheck(job, signal)).toMatchObject({ status: "skipped", halt: true, reason: expect.stringContaining("/pull/7") });
  });

  it("ignores a fork's pull request from a branch with the same name", async () => {
    const { gatekeeper, state } = setup({ prs: [pr({ isCrossRepository: true })] });
    expect(await gatekeeper.precheck(state, signal)).toBeUndefined();
  });

  it("checks push access without pushing, and says what the token needs", async () => {
    const { gatekeeper, calls } = setup();
    await gatekeeper.checkPushAccess(COMMIT, signal);
    expect(calls).toEqual([`push --dry-run origin ${COMMIT}:refs/heads/nightwatch/access-check`]);
    const refused = setup({ git: async () => { throw new Error("git push exited 128: 403"); } });
    await expect(refused.gatekeeper.checkPushAccess(COMMIT, signal)).rejects.toThrow(/write access to Contents.*403/);
  });

  it("never overwrites a branch it did not push", async () => {
    const { run, calls } = setup({ remote: "0ther" });
    expect(await run("push")).toMatchObject({ status: "failed" });
    expect(calls).toEqual([]);
  });

  it("touches nothing in a dry run, and does not call the gate passed", async () => {
    const { run, calls, state } = setup({ dryRun: true });
    await run("push", "draft_pr", "gate", "finalize");
    expect(calls).toEqual([]);
    expect(state.results.gate).toEqual({ status: "skipped", reason: "dry run: quality gate not evaluated" });
  });
});

describe("SonarClient.qualityGate", () => {
  const client = (response: () => Response) =>
    new SonarClient({ token: "t", projectKey: "p", fetch: (async () => response()) as typeof fetch });

  it("reads the status and failed metrics, and treats 404 as not analysed yet", async () => {
    const conditions = [{ status: "ERROR", metricKey: "new_violations" }, { status: "OK", metricKey: "new_coverage" }];
    expect(await client(() => Response.json({ projectStatus: { status: "ERROR", conditions } })).qualityGate(1)).toEqual({ status: "ERROR", failedMetrics: ["new_violations"] });
    expect(await client(() => new Response("", { status: 404 })).qualityGate(1)).toBeUndefined();
    await expect(client(() => new Response("", { status: 500 })).qualityGate(1)).rejects.toThrow("HTTP 500");
  });
});
