import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { withFileLock } from "@future-agi/omega-core";
import { readJson, writeJsonAtomic } from "./files.ts";

export interface LockOwner {
  readonly pid: number;
  /** When the process started, so a reused pid is not mistaken for the owner. */
  readonly processStart: string;
  readonly acquiredAt: string;
}

export type LockResult =
  | { readonly acquired: true; readonly staleOwner?: LockOwner; readonly release: () => void }
  | { readonly acquired: false; readonly owner: LockOwner };

/**
 * Takes the run lock, or reports who holds it. The lock has no age limit: it is taken over only when its
 * owner process is gone. Omega's short-lived file lock guards the check, so two starters cannot both win.
 */
export async function acquireLock(path: string): Promise<LockResult> {
  mkdirSync(dirname(path), { recursive: true });
  return withFileLock(`${path}.guard`, async () => {
    const current = readOwner(path);
    if (current && isRunning(current)) return { acquired: false, owner: current };
    const owner: LockOwner = {
      pid: process.pid,
      processStart: processStart(process.pid) ?? "unknown",
      acquiredAt: new Date().toISOString()
    };
    writeJsonAtomic(path, owner);
    return {
      acquired: true,
      ...(current ? { staleOwner: current } : {}),
      release: () => rmSync(path, { force: true })
    };
  });
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isRunning({ pid, processStart: recorded }: Pick<LockOwner, "pid" | "processStart">): boolean {
  if (!isAlive(pid)) return false;
  const actual = processStart(pid);
  // When the start time cannot be read, assume the owner is alive rather than run twice.
  return actual === undefined || recorded === "unknown" || actual === recorded;
}

export function processStart(pid: number): string | undefined {
  try {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" };
    const started = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    return started.trim() || undefined;
  } catch {
    return undefined;
  }
}

function readOwner(path: string): LockOwner | undefined {
  try {
    const owner = readJson<LockOwner>(path);
    return Number.isInteger(owner?.pid) && (owner?.pid ?? 0) > 0 ? owner : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
