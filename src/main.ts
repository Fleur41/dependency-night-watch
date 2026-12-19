import { join } from "node:path";
import { loadConfig, type Config } from "./config.ts";
import { runCycle } from "./cycle.ts";
import { exec } from "./lib/exec.ts";
import { createNightWatch } from "./night-watch.ts";
import { repeat } from "./repeat.ts";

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
  const { redact, signal } = watch;
  await repeat(() => runCycle(watch), { intervalMs: config.cycleMinutes * 60_000, signal, redact, print: console.log });
  return 0;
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
