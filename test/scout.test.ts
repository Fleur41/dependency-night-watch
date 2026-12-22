import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scout, type ScoutDeps } from "../src/agents/scout.ts";
import { exec, type Exec, type ExecResult } from "../src/lib/exec.ts";
import { createGit, syncMirror } from "../src/lib/git.ts";
import { SonarClient } from "../src/lib/sonar.ts";
import { tempDir } from "./helpers.ts";

const git = createGit(exec);

async function createRemote() {
  const cwd = tempDir();
  const commit = async (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
    await git(["add", "-A"], { cwd });
    await git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "change"], { cwd });
    return git(["rev-parse", "HEAD"], { cwd });
  };
  await git(["init", "-q", "-b", "trunk"], { cwd });
  const first = await commit({ "package.json": JSON.stringify({ dependencies: { minimist: "1.2.0" } }), "package-lock.json": "{}" });
  return { url: cwd, commit, first };
}

describe("exec", () => {
  it("does not pass this process's other variables on", async () => {
    process.env.NIGHTWATCH_TEST_SECRET = "leak";
    const { stdout } = await exec(process.execPath, ["-p", "JSON.stringify(process.env)"]);
    delete process.env.NIGHTWATCH_TEST_SECRET;
    expect(stdout).not.toContain("leak");
  });

  it("stops a command that runs too long, and one that is interrupted", async () => {
    const hang = ["-e", "setInterval(() => {}, 1000)"];
    await expect(exec(process.execPath, hang, { timeoutMs: 100 })).rejects.toThrow("timed out");
    await expect(exec(process.execPath, hang, { signal: AbortSignal.timeout(100) })).rejects.toThrow("interrupted");
  });
});

describe("createGit", () => {
  it("signs in to github.com only, and keeps the token out of the arguments", async () => {
    const dummy = ["dummy", "value"].join("-");
    const ask = async (host: string) => {
      const withInput: Exec = async (command, args, options) => {
        expect(args.join(" ")).not.toContain(dummy);
        const env = { PATH: process.env.PATH, HOME: tempDir(), GIT_CONFIG_NOSYSTEM: "1", ...options?.env };
        const run = spawnSync(command, args, { input: `protocol=https\nhost=${host}\n\n`, encoding: "utf8", env });
        return { code: run.status ?? -1, stdout: run.stdout, stderr: run.stderr };
      };
      return createGit(withInput, dummy)(["credential", "fill"]);
    };
    expect((await ask("github.com")).split("\n")).toContain(`password=${dummy}`);
    expect(await ask("example.com")).not.toContain(dummy);
  });
});

describe("syncMirror", () => {
  it("clones, follows new commits and recovers from a leftover git lock", async () => {
    const remote = await createRemote();
    const dir = join(tempDir(), "mirror");
    expect(await syncMirror(git, remote.url, dir)).toBe(remote.first);
    const second = await remote.commit({ "a.txt": "a" });
    expect(await syncMirror(git, remote.url, dir)).toBe(second);
    writeFileSync(join(dir, ".git", "index.lock"), "");
    expect(await syncMirror(git, remote.url, dir)).toBe(second);
  });
});

describe("SonarClient", () => {
  it("counts open issues by type and sends the token only as a header", async () => {
    let url = "";
    const fetchIssues = (async (input: string | URL | Request, init?: RequestInit) => {
      url = String(input);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer tok");
      return Response.json({ paging: { total: 5 }, facets: [{ property: "types", values: [{ val: "BUG", count: 2 }, { val: "CODE_SMELL", count: 3 }] }] });
    }) as typeof fetch;
    const client = new SonarClient({ token: "tok", projectKey: "acme_app", fetch: fetchIssues });
    expect(await client.openIssues()).toEqual({ total: 5, bugs: 2, vulnerabilities: 0, codeSmells: 3 });
    expect(url).toContain("componentKeys=acme_app");
    expect(url).not.toContain("tok");
  });
});

describe("scout", () => {
  async function run(npm: Record<string, Partial<ExecResult>>, change: Partial<ScoutDeps> = {}) {
    const remote = await createRemote();
    const mirrorDir = join(tempDir(), "mirror");
    const fakeNpm: Exec = async (_command, args) => {
      if (args[0] === "ci") {
        mkdirSync(join(mirrorDir, "node_modules", "minimist"), { recursive: true });
        writeFileSync(join(mirrorDir, "node_modules", "minimist", "package.json"), '{"version":"1.2.0"}');
      }
      return { code: 0, stdout: "", stderr: "", ...npm[args[0] ?? ""] };
    };
    const queue = await scout({
      exec: fakeNpm, git, sonar: { openIssues: async () => ({ total: 1, bugs: 1, vulnerabilities: 0, codeSmells: 0 }) },
      log: () => {}, repoUrl: remote.url, mirrorDir, maxJobs: 5, isFinished: () => false, signal: new AbortController().signal, ...change
    });
    return { queue, remote };
  }
  const outdated = { code: 1, stdout: JSON.stringify({ minimist: { current: "1.2.0", wanted: "1.2.0", latest: "1.2.8" } }) };
  const audit = { stdout: '{"vulnerabilities":{}}' };

  it("queues upgrades on the current base commit, with the open SonarQube issues", async () => {
    const { queue, remote } = await run({ outdated, audit });
    expect(queue.jobs).toEqual([{ pkg: "minimist", from: "1.2.0", to: "1.2.8", kind: "patch", baseCommit: remote.first }]);
    expect(queue.sonarIssues?.total).toBe(1);
  });

  it("still queues upgrades when SonarQube is unavailable, and notes it", async () => {
    const { queue } = await run({ outdated, audit }, { sonar: { openIssues: async () => { throw new Error("HTTP 503"); } } });
    expect(queue.jobs).toHaveLength(1);
    expect(queue.notes).toEqual([expect.stringContaining("HTTP 503")]);
  });

  it("fails instead of reporting no work when npm outdated fails", async () => {
    const failed = { code: 1, stdout: '{"error":{"code":"ENOTFOUND","summary":"registry unreachable"}}' };
    await expect(run({ outdated: failed, audit })).rejects.toThrow("ENOTFOUND");
  });

  it("still queues upgrades when npm audit fails, and says security was not checked", async () => {
    const failed = { code: 1, stdout: '{"error":{"code":"ETIMEDOUT","summary":"audit endpoint slow"}}' };
    const { queue } = await run({ outdated, audit: failed });
    expect(queue.jobs.map((job) => job.pkg)).toEqual(["minimist"]);
    expect(queue.notes[0]).toMatch(/^Security fixes were not checked this cycle: .*ETIMEDOUT/);
  });
});
