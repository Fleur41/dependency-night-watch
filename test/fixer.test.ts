import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFixer } from "../src/agents/fixer.ts";
import { exec, type Exec } from "../src/lib/exec.ts";
import { readJson } from "../src/lib/files.ts";
import { createGit } from "../src/lib/git.ts";
import { isAlive, processStart } from "../src/lib/lock.ts";
import { createTirion } from "../src/lib/tirion.ts";
import { stopLeftoverWorker, workerCommand, type WorkerRecord } from "../src/lib/worker.ts";
import { JobWorkspace } from "../src/lib/workspace.ts";
import type { Job, JobState, StepName, StepResult } from "../src/types.ts";
import { tempDir } from "./helpers.ts";

const git = createGit(exec);
const signal = new AbortController().signal;
const lock = (version: string) => JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/pad": { version } } });
const manifest = (version: string, test = "node test.js") => JSON.stringify({ scripts: { test }, dependencies: { pad: version } });

/** What a well-behaved Tirion does, as the body of a fake one. */
const UPGRADE = `
  fs.writeFileSync("package.json", ${JSON.stringify(manifest("1.0.1"))});
  fs.writeFileSync("package-lock.json", ${JSON.stringify(lock("1.0.1"))});
  fs.rmSync("old.js");
  fs.mkdirSync("node_modules/pad", { recursive: true });
  fs.writeFileSync("node_modules/pad/index.js", "");
`;

async function setup(tirionBody: string, timeoutMs = 20_000) {
  const root = tempDir();
  const mirrorDir = join(root, "mirror");
  mkdirSync(mirrorDir);
  for (const [name, text] of Object.entries({ "package.json": manifest("1.0.0"), "package-lock.json": lock("1.0.0"), "old.js": "old" })) {
    writeFileSync(join(mirrorDir, name), text);
  }
  await git(["init", "-q"], { cwd: mirrorDir });
  await git(["add", "-A"], { cwd: mirrorDir });
  await git(["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "base"], { cwd: mirrorDir });
  const baseCommit = await git(["rev-parse", "HEAD"], { cwd: mirrorDir });

  const command = join(root, "fake-tirion.cjs");
  writeFileSync(command, `#!${process.execPath}\nconst fs = require("node:fs");\n${tirionBody}`);
  chmodSync(command, 0o755);

  const jobDir = join(root, "job");
  const recordFile = join(root, "worker.json");
  const npmCalls: string[] = [];
  const fakeNpm: Exec = async (_command, args) => {
    npmCalls.push(args.slice(args.indexOf("npm")).join(" "));
    writeFileSync(join(jobDir, "test-output.txt"), "left by the tests");
    return { code: 0, stdout: "", stderr: "" };
  };
  const fixer = createFixer({
    exec: fakeNpm, tirion: createTirion({ command, cwd: jobDir, timeoutMs, recordFile }),
    workspace: new JobWorkspace(git, { mirrorDir, jobDir }), recordFile, outputDir: join(root, "output"),
    redact: (text) => text.replaceAll("s3cret", "[redacted]")
  });
  const job: Job = { pkg: "pad", from: "1.0.0", to: "1.0.1", kind: "patch", baseCommit };
  const state: JobState = { job, results: {} };
  const run = async (step: "prepare" | "upgrade" | "test" | "commit"): Promise<StepResult> => {
    const result = await fixer[step](state, signal);
    state.results = { ...state.results, [step satisfies StepName]: result };
    return result;
  };
  return { run, state, mirrorDir, jobDir, npmCalls, recordFile };
}

describe("fixer", () => {
  it("commits exactly the upgraded files, and gives the same commit when repeated", async () => {
    const { run, mirrorDir, jobDir, npmCalls } = await setup(UPGRADE);
    expect(await run("prepare")).toEqual({ status: "ok" });
    expect((await run("upgrade")).data?.changedFiles).toBe("old.js\npackage-lock.json\npackage.json");
    expect(await run("test")).toEqual({ status: "ok" });
    expect(existsSync(join(jobDir, "old.js"))).toBe(false);
    expect(npmCalls).toEqual(["npm ci --no-audit --no-fund", "npm test"]);

    const first = await run("commit");
    expect(await run("commit")).toEqual(first);
    const branch = await git(["log", "--format=%H %s", "-1", "nightwatch/pad-1.0.1"], { cwd: mirrorDir });
    expect(branch).toBe(`${first.data?.commit} Upgrade pad from 1.0.0 to 1.0.1`);
    expect(await git(["ls-tree", "-r", "--name-only", "nightwatch/pad-1.0.1"], { cwd: mirrorDir })).toBe("package-lock.json\npackage.json");
  });

  it("starts again from the base commit when the upgrade is repeated", async () => {
    const { run, jobDir } = await setup(`if (fs.existsSync("half-done.txt")) process.exit(9);\n${UPGRADE}`);
    const first = await run("upgrade");
    writeFileSync(join(jobDir, "half-done.txt"), "");
    expect((await run("upgrade")).data?.tree).toBe(first.data?.tree);
  });

  it("keeps tokens out of Tirion's environment and masks secrets in its saved output", async () => {
    vi.stubEnv("GITHUB_TOKEN", "from-shell");
    const { run } = await setup(`console.log("token:" + process.env.GITHUB_TOKEN, "s3cret");\n${UPGRADE}`);
    const result = await run("upgrade");
    vi.unstubAllEnvs();
    const output = readFileSync(String(result.data?.outputFile), "utf8");
    expect(output).toContain("token:undefined [redacted]");
  });

  it("limits Tirion to the npm registry, and tells it to name the registry", async () => {
    const { run } = await setup(`console.log(JSON.stringify(process.argv.slice(2)));\n${UPGRADE}`);
    const result = await run("upgrade");
    const args = JSON.parse(readFileSync(String(result.data?.outputFile), "utf8").split("\n")[0] ?? "") as string[];
    expect(args.filter((arg) => arg.startsWith("--allow-network"))).toEqual(["--allow-network=registry.npmjs.org"]);
    expect(args.join(" ")).toContain("--access workspace --shell-sandbox required");
    expect(args.at(-1)).toContain("--registry=https://registry.npmjs.org/");
    expect(args.at(-1)).toContain("Do not run builds, servers or end-to-end tests");
  });

  it.each([
    ["nothing changed", "", "no changes"],
    ["Tirion failed", "console.error('gave up'); process.exit(3);", "exited 3: gave up"],
    ["the wrong version was installed", UPGRADE.replaceAll("1.0.1", "1.0.2"), "1.0.2 instead of 1.0.1"],
    ["the test script was replaced", `${UPGRADE}fs.writeFileSync("package.json", ${JSON.stringify(manifest("1.0.1", "true"))});`, "scripts"],
    ["a workflow was changed", `${UPGRADE}fs.mkdirSync(".github"); fs.writeFileSync(".github/ci.yml", "");`, ".github"]
  ])("fails when %s", async (_name, body, reason) => {
    const { run } = await setup(body);
    expect(await run("upgrade")).toMatchObject({ status: "failed", reason: expect.stringContaining(reason) });
  });

  it("stops Tirion at the time limit", async () => {
    const { run } = await setup("setInterval(() => {}, 1000);", 1_000);
    expect((await run("upgrade")).reason).toContain("timed out");
  }, 15_000);
});

describe("worker launcher", () => {
  const hang = ["-e", "setInterval(() => {}, 1000)"];

  it("passes the exit code on and removes its record", async () => {
    const recordFile = join(tempDir(), "worker.json");
    const worker = workerCommand(recordFile, process.execPath, ["-e", "process.exit(7)"]);
    await expect(exec(worker.command, worker.args, { label: "worker" })).rejects.toThrow("worker exited 7");
    expect(existsSync(recordFile)).toBe(false);
  });

  it("stops its command when the process that started it is gone", async () => {
    const watched = spawn(process.execPath, hang, { stdio: "ignore" });
    const worker = workerCommand(join(tempDir(), "worker.json"), process.execPath, hang);
    const args = worker.args.map((arg) => (arg === String(process.pid) ? String(watched.pid) : arg));
    const launcher = spawn(worker.command, args, { stdio: "ignore", detached: true });
    const exited = once(launcher, "exit");
    watched.kill("SIGKILL");
    expect((await exited)[0]).toBe(128 + 15);
  }, 15_000);

  it.runIf(processStart(process.pid) !== undefined)("can be stopped by the next start", async () => {
    const recordFile = join(tempDir(), "worker.json");
    const worker = workerCommand(recordFile, process.execPath, hang);
    const launcher = spawn(worker.command, worker.args, { stdio: "ignore", detached: true });
    const exited = once(launcher, "exit");
    await vi.waitFor(() => expect(existsSync(recordFile)).toBe(true), { timeout: 5_000 });
    const { pid } = readJson<WorkerRecord>(recordFile) as WorkerRecord;
    expect(await stopLeftoverWorker(recordFile)).toBe(true);
    await exited;
    expect(isAlive(pid)).toBe(false);
    expect(await stopLeftoverWorker(recordFile)).toBe(false);
  }, 15_000);
});
