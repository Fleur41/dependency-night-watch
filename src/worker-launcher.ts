// Runs one command for Night Watch: worker-launcher.ts <record file> <watched pid> <command> [args...]
// It records its process group first, so a later start can stop a leftover, and it stops the command
// itself when the watched Night Watch process is gone.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { constants } from "node:os";
import { writeJsonAtomic } from "./lib/files.ts";
import { isAlive, processStart } from "./lib/lock.ts";
import type { WorkerRecord } from "./lib/worker.ts";

const WATCH_INTERVAL_MS = 1_000;
const KILL_GRACE_MS = 5_000;

const [recordFile, watched, command, ...args] = process.argv.slice(2);
if (!recordFile || !watched || !command) throw new Error("usage: worker-launcher.ts <record file> <watched pid> <command> [args...]");
const watchedPid = Number(watched);

const record: WorkerRecord = { pid: process.pid, processStart: processStart(process.pid) ?? "unknown" };
writeJsonAtomic(recordFile, record);

// Signals go to the whole group. This process outlives the command so it can clean up after it.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {});

const child = spawn(command, args, { stdio: "inherit" });
const watch = setInterval(() => {
  if (isAlive(watchedPid)) return;
  clearInterval(watch);
  signalGroup("SIGTERM");
  setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
}, WATCH_INTERVAL_MS);

child.once("error", (error) => {
  console.error(`could not run ${command}: ${error.message}`);
  finish(127);
});
child.once("exit", (code, signal) => finish(code ?? 128 + (signal ? constants.signals[signal] : 0)));

function finish(code: number): void {
  // Stops background processes the command left behind.
  signalGroup("SIGTERM");
  rmSync(recordFile as string, { force: true });
  process.exit(code);
}

function signalGroup(signal: NodeJS.Signals): void {
  try {
    process.kill(-process.pid, signal);
  } catch {
    // Not a group leader, or nothing is left in the group.
  }
}
