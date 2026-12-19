import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createRedactor, loadConfig, parseConfig } from "../src/config.ts";
import { createLogger, localDay, logFile, readLog } from "../src/lib/log.ts";
import { tempDir } from "./helpers.ts";

const ENV = { TARGET_REPO: "acme/app", SONAR_TOKEN: "sonar-token", SONAR_PROJECT_KEY: "acme_app", GITHUB_TOKEN: "github-token" };

describe("config", () => {
  it("applies defaults and accepts a GitHub URL", () => {
    expect(parseConfig({ ...ENV, TARGET_REPO: "https://github.com/acme/app.git" })).toMatchObject({
      repo: "acme/app", cycleMinutes: 60, maxJobsPerCycle: 5, tirionTimeoutMs: 1_200_000, dryRun: false
    });
  });

  it.each([
    [{ TARGET_REPO: "https://evil.example/acme/app" }, "TARGET_REPO"],
    [{ SONAR_TOKEN: "" }, "SONAR_TOKEN"],
    [{ GITHUB_TOKEN: undefined }, "GITHUB_TOKEN"],
    [{ MAX_JOBS_PER_CYCLE: "0" }, "MAX_JOBS_PER_CYCLE"],
    [{ CYCLE_MINUTES: "soon" }, "CYCLE_MINUTES"],
    [{ DRY_RUN: "maybe" }, "DRY_RUN"]
  ])("rejects %o", (change, name) => {
    expect(() => parseConfig({ ...ENV, ...change })).toThrow(name);
  });

  it("says what to set when the settings file is missing", () => {
    expect(() => loadConfig(join(tempDir(), "missing-settings"), {})).toThrow(/TARGET_REPO is missing.*example/);
  });

  it("takes DRY_RUN from the shell, but secrets only from .env", () => {
    const file = join(tempDir(), ".env");
    writeFileSync(file, Object.entries(ENV).map(([name, value]) => `${name}=${value}`).join("\n"));
    const config = loadConfig(file, { DRY_RUN: "1", GITHUB_TOKEN: "from-shell" });
    expect(config).toMatchObject({ dryRun: true, githubToken: "github-token" });
  });
});

describe("log", () => {
  it("writes timestamped lines without secrets and skips a line cut short by a crash", () => {
    const runsDir = tempDir();
    const now = new Date("2026-01-02T12:00:00Z");
    const log = createLogger({ runsDir, cycle: "c1", redact: createRedactor(parseConfig(ENV)), now: () => now });
    log({ agent: "fixer", job: "a@1", step: "test", status: "failed", durationMs: 5, detail: "used github-token" });
    const path = logFile(runsDir, localDay(now));
    appendFileSync(path, '{"time":');
    expect(readFileSync(path, "utf8")).not.toContain("github-token");
    expect(readLog(path)).toEqual([
      { time: now.toISOString(), cycle: "c1", agent: "fixer", job: "a@1", step: "test", status: "failed", durationMs: 5, detail: "used [redacted]" }
    ]);
  });
});
