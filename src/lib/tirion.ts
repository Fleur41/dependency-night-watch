import { CommandSubagentRunner, LocalSandbox, createShellSubagentProfile } from "@future-agi/omega-core";
import type { SubagentRunResult } from "@future-agi/omega-core";
import { baseEnv } from "./exec.ts";
import { workerCommand } from "./worker.ts";

export interface TirionOptions {
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly recordFile: string;
}

export type TirionRunner = (prompt: string, signal: AbortSignal) => Promise<SubagentRunResult>;

/** How long before the hard limit Tirion is told to stop, so that it can wrap up. */
const WRAP_UP_MS = 15_000;

/** The only host Tirion's commands may reach. Tirion applies this consent to commands that name the host. */
export const REGISTRY_HOST = "registry.npmjs.org";

/** Runs Tirion headlessly as an Omega subagent, without this process's tokens in its environment. */
export function createTirion({ command, cwd, timeoutMs, recordFile }: TirionOptions): TirionRunner {
  const softTimeout = Math.max(1, Math.floor((timeoutMs - WRAP_UP_MS) / 1_000));
  const flags = [
    "--access", "workspace",
    "--shell-sandbox", "required",
    // fail-on-ask would cancel the run at its first prompt, even one for the npm registry. This mode approves
    // ordinary prompts, prints each one to the saved output, and refuses hosts that are not listed below.
    "--prompt-permission-mode", "allow-and-record",
    `--allow-network=${REGISTRY_HOST}`,
    "--timeout", String(softTimeout)
  ];
  return (prompt, signal) => {
    const worker = workerCommand(recordFile, command, [...flags, "--prompt", prompt]);
    return new CommandSubagentRunner().run({
      task: prompt,
      stdin: "",
      profile: createShellSubagentProfile({
        id: "tirion", name: "Tirion", command: worker.command, args: worker.args, env: baseEnv(), timeoutMs
      }),
      sandbox: new LocalSandbox({ mode: "local", root: cwd, inheritEnv: false, timeoutMs }),
      signal
    });
  };
}
