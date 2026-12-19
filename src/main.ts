import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig, type Config } from "./config.ts";
import { runCycle, type CycleDeps, type CycleStatus } from "./cycle.ts";
import { exec } from "./lib/exec.ts";
import { createNightWatch } from "./night-watch.ts";

const ROOT = join(import.meta.dirname, "..");

async function main(mode: string | undefined): Promise<number> {
  if (mode !== "once" && mode !== "night") throw new Error("usage: npm run once | npm run night");
  const config = loadConfig(join(ROOT, ".env"));
  await checkTools(config);

  const shutdown = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(name, () => shutdown.abort(new Error(`stopped by ${name}`)));
  }
  const watch = createNightWatch(config, { root: ROOT, signal: shutdown.signal, echo: console.log });
  if (mode === "once") return (await runCycle(watch)) === "completed" ? 0 : 1;
  await repeat(watch, config.cycleMinutes * 60_000);
  return 0;
}

/** Starts a cycle every `intervalMs`, or right after the previous one if that took longer. */
async function repeat(watch: CycleDeps, intervalMs: number): Promise<void> {
  while (!watch.signal.aborted) {
    const next = Date.now() + intervalMs;
    const status = await runSafely(watch);
    if (status === "locked") throw new Error("another Night Watch is already running");
    if (watch.signal.aborted) return;
    console.log(`Next cycle at ${new Date(Math.max(next, Date.now())).toISOString()}`);
    await sleep(Math.max(0, next - Date.now()), undefined, { signal: watch.signal }).catch(() => {});
  }
}

/** One broken cycle must not end the night. */
async function runSafely(watch: CycleDeps): Promise<CycleStatus> {
  try {
    return await runCycle(watch);
  } catch (error) {
    console.error(watch.redact(`The cycle failed: ${error instanceof Error ? error.message : String(error)}`));
    return "problems";
  }
}

async function checkTools({ githubToken }: Config): Promise<void> {
  for (const tool of ["git", "npm", "tirion", ...(githubToken ? ["gh"] : [])]) await exec(tool, ["--version"]);
}

try {
  process.exitCode = await main(process.argv[2]);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
