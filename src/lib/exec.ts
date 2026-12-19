import { spawn } from "node:child_process";

export interface ExecOptions {
  readonly cwd?: string;
  /** Added to the base environment. Nothing else from this process reaches the command. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal | undefined;
  /** Names the command in error messages. Default: the command and its subcommand. */
  readonly label?: string;
  /** Exit codes that are not errors. Default: only 0. */
  readonly okCodes?: readonly number[];
}

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type Exec = (command: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

const BASE_ENV = ["PATH", "HOME", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG"] as const;
const MAX_OUTPUT_CHARS = 50_000_000;
const KILL_GRACE_MS = 5_000;

/** The only variables child processes get from this one, so a token in the shell is never passed on. */
export function baseEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(BASE_ENV.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]])));
}

/** Runs a command without a shell. On timeout or abort, stops it together with everything it started. */
export const exec: Exec = (command, args, options = {}) => {
  const { cwd, env, timeoutMs = 120_000, signal, okCodes = [0] } = options;
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...(cwd ? { cwd } : {}),
      env: { ...baseEnv(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    let stdout = "";
    let stderr = "";
    let stopReason: string | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const stop = (reason: string) => {
      if (stopReason) return;
      stopReason = reason;
      killGroup(child.pid, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
    };
    const onAbort = () => stop("was interrupted");
    const timer = setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    const cleanUp = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const collect = (text: string, chunk: string) => {
      if (text.length + chunk.length > MAX_OUTPUT_CHARS) stop("produced too much output");
      return stopReason ? text : text + chunk;
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout = collect(stdout, chunk); });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = collect(stderr, chunk); });
    child.once("error", (error) => {
      cleanUp();
      reject(new Error(`could not run ${command}: ${error.message}`));
    });
    child.once("close", (exitCode) => {
      cleanUp();
      const code = exitCode ?? -1;
      const name = options.label ?? `${command} ${args.find((arg) => /^[a-z]/.test(arg)) ?? ""}`.trim();
      if (stopReason) reject(new Error(`${name} ${stopReason}`));
      else if (!okCodes.includes(code)) reject(new Error(`${name} exited ${code}: ${tail(stderr || stdout)}`));
      else resolve({ code, stdout, stderr });
    });
  });
};

/** The end of a command's output, where the error usually is. */
export const tail = (text: string, maxChars = 1_500): string => text.trim().slice(-maxChars);

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already exited.
  }
}
