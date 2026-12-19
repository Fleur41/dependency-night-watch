import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeJsonAtomic } from "../src/lib/files.ts";
import { acquireLock, processStart } from "../src/lib/lock.ts";
import { tempDir } from "./helpers.ts";

const lockPath = () => join(tempDir(), "night.lock");

describe("acquireLock", () => {
  it("refuses a second run while the owner is alive, and frees the lock on release", async () => {
    const path = lockPath();
    const first = await acquireLock(path);
    expect(await acquireLock(path)).toMatchObject({ acquired: false, owner: { pid: process.pid } });
    if (first.acquired) first.release();
    expect(existsSync(path)).toBe(false);
    expect(await acquireLock(path)).toMatchObject({ acquired: true });
  });

  it("lets only one of several simultaneous starters in", async () => {
    const path = lockPath();
    const results = await Promise.all(Array.from({ length: 5 }, () => acquireLock(path)));
    expect(results.filter((result) => result.acquired)).toHaveLength(1);
  });

  it("takes over a lock whose owner has exited", async () => {
    const path = lockPath();
    const { pid } = spawnSync(process.execPath, ["--version"]);
    writeJsonAtomic(path, { pid, processStart: "Mon Jan  1 00:00:00 2024", acquiredAt: "2024-01-01T00:00:00Z" });
    expect(await acquireLock(path)).toMatchObject({ acquired: true, staleOwner: { pid } });
  });

  it.runIf(processStart(process.pid) !== undefined)("takes over a lock whose pid now belongs to another process", async () => {
    const path = lockPath();
    writeJsonAtomic(path, { pid: process.pid, processStart: "Mon Jan  1 00:00:00 2024", acquiredAt: "2024-01-01T00:00:00Z" });
    expect(await acquireLock(path)).toMatchObject({ acquired: true });
  });

  it("takes over an unreadable lock file", async () => {
    const path = lockPath();
    writeFileSync(path, "{");
    expect(await acquireLock(path)).toMatchObject({ acquired: true });
  });
});
