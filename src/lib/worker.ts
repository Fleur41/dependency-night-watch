import { rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readJson } from "./files.ts";
import { isAlive, processStart } from "./lock.ts";

/** The process group a worker command runs in; the launcher leads it. */
export interface WorkerRecord {
  readonly pid: number;
  readonly processStart: string;
}

export interface WorkerCommand {
  readonly command: string;
  readonly args: readonly string[];
}

const LAUNCHER = fileURLToPath(new URL("../worker-launcher.ts", import.meta.url));
const STOP_GRACE_MS = 5_000;
const POLL_MS = 50;

/** Wraps a command so it is recorded while it runs and stops when this process dies. */
export function workerCommand(recordFile: string, command: string, args: readonly string[]): WorkerCommand {
  return { command: process.execPath, args: [LAUNCHER, recordFile, String(process.pid), command, ...args] };
}

/** Stops what is left of a worker from a crashed run. Returns whether there was anything to stop. */
export async function stopLeftoverWorker(recordFile: string): Promise<boolean> {
  const record = readJson<WorkerRecord>(recordFile);
  if (!record) return false;
  const stopped = belongsToWorker(record) && (await stopGroup(record.pid));
  rmSync(recordFile, { force: true });
  return stopped;
}

function belongsToWorker({ pid, processStart: recorded }: WorkerRecord): boolean {
  // A group outlives its leader, and its id is not reused while it exists.
  if (!isAlive(pid)) return true;
  const actual = processStart(pid);
  if (actual === undefined || recorded === "unknown") {
    throw new Error(`process ${pid} may be a leftover worker, but its start time cannot be read; stop it by hand`);
  }
  return actual === recorded;
}

async function stopGroup(pid: number): Promise<boolean> {
  if (!signalGroup(pid, "SIGTERM")) return false;
  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline) {
    if (!signalGroup(pid, 0)) return true;
    await sleep(POLL_MS);
  }
  signalGroup(pid, "SIGKILL");
  return true;
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}
