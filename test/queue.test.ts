import { describe, expect, it } from "vitest";
import { buildQueue, type QueueInput, type Vulnerability } from "../src/agents/queue.ts";

const outdated = (current: string, latest: string, wanted = current) => ({ current, wanted, latest });
const vulnerability = (change: Partial<Vulnerability>): Vulnerability => ({
  name: "bad", severity: "high", isDirect: true, fixAvailable: true, ...change
});

function queue(change: Partial<QueueInput>) {
  const packages = Object.keys(change.outdated ?? {});
  return buildQueue({
    baseCommit: "abc", direct: new Set(packages), installed: {}, outdated: {}, vulnerabilities: [],
    maxJobs: 10, isFinished: () => false, ...change
  });
}

const summary = (change: Partial<QueueInput>) => queue(change).jobs.map(({ kind, pkg, to }) => `${kind} ${pkg}@${to}`);

describe("buildQueue", () => {
  it("puts security fixes first, worst first, then patch, minor and major", () => {
    const jobs = summary({
      outdated: {
        major: outdated("1.0.0", "2.0.0"), minor: outdated("1.0.0", "1.1.0"), patch: outdated("1.0.0", "1.0.1"),
        low: outdated("1.0.0", "3.0.0", "1.0.5"), critical: outdated("1.0.0", "1.0.2", "1.0.2")
      },
      vulnerabilities: [vulnerability({ name: "low", severity: "low" }), vulnerability({ name: "critical", severity: "critical" })]
    });
    expect(jobs).toEqual(["security critical@1.0.2", "security low@1.0.5", "patch patch@1.0.1", "minor minor@1.1.0", "major major@2.0.0"]);
  });

  it("fixes an indirect vulnerability through the direct dependency npm names, once", () => {
    const { jobs, notes } = queue({
      direct: new Set(["mkdirp"]), installed: { mkdirp: "0.5.1" }, outdated: { mkdirp: outdated("0.5.1", "3.0.1") },
      vulnerabilities: [
        vulnerability({ name: "minimist", severity: "critical", isDirect: false, fixAvailable: { name: "mkdirp", version: "0.5.6" } }),
        vulnerability({ name: "mkdirp", severity: "low", fixAvailable: { name: "mkdirp", version: "0.5.5" } })
      ]
    });
    expect(jobs).toEqual([{ pkg: "mkdirp", from: "0.5.1", to: "0.5.6", kind: "security", severity: "critical", baseCommit: "abc" }]);
    expect(notes).toEqual([]);
  });

  it("notes vulnerabilities it cannot turn into an upgrade", () => {
    const { jobs, notes } = queue({
      direct: new Set(["tool"]), installed: { tool: "5.0.0" },
      vulnerabilities: [
        vulnerability({ name: "nofix", fixAvailable: false }),
        vulnerability({ name: "deep", isDirect: false, fixAvailable: true }),
        vulnerability({ name: "older", isDirect: false, fixAvailable: { name: "tool", version: "4.0.0" } })
      ]
    });
    expect(jobs).toEqual([]);
    expect(notes).toEqual([
      expect.stringContaining("no fix is available"), expect.stringContaining("npm audit fix"), expect.stringContaining("no newer version of tool")
    ]);
  });

  it("caps the queue after leaving out finished jobs, and says how many wait", () => {
    const { jobs, notes } = queue({
      outdated: { a: outdated("1.0.0", "1.0.1"), b: outdated("1.0.0", "1.0.1"), c: outdated("1.0.0", "1.0.1") },
      maxJobs: 1, isFinished: (job) => job.pkg === "a"
    });
    expect(jobs.map((job) => job.pkg)).toEqual(["b"]);
    expect(notes).toEqual(["1 more upgrade(s) are waiting for a later cycle."]);
  });

  it("ignores packages that are not direct, not from the registry, or oddly named", () => {
    const entries = { indirect: outdated("1.0.0", "2.0.0"), fork: outdated("1.0.0", "git"), "-x $(id)": outdated("1.0.0", "1.0.1"), newer: outdated("2.0.0-beta.1", "1.9.0") };
    expect(summary({ direct: new Set(["fork", "-x $(id)", "newer"]), outdated: entries })).toEqual([]);
  });

  it("reads packages listed once per workspace", () => {
    expect(summary({ outdated: { shared: [{ latest: "1.2.0" }, outdated("1.0.0", "1.2.0")] } })).toEqual(["minor shared@1.2.0"]);
  });
});
