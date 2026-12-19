import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Exec, ExecOptions } from "./exec.ts";

const TOKEN_VARIABLE = "NIGHTWATCH_GIT_TOKEN";
// Git asks this helper for credentials, so the token is never in a URL, an argument or .git/config.
const TOKEN_HELPER = `!f() { test "$1" = get && echo username=x-access-token && echo "password=$${TOKEN_VARIABLE}"; }; f`;
const NETWORK_TIMEOUT_MS = 600_000;

export type Git = (args: readonly string[], options?: ExecOptions) => Promise<string>;

/** Runs git without hooks or prompts. With a token, git can sign in to GitHub over HTTPS. */
export function createGit(exec: Exec, token = ""): Git {
  const safe = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper="];
  const auth = token ? ["-c", `credential.https://github.com.helper=${TOKEN_HELPER}`] : [];
  return async (args, options = {}) => {
    const env = { ...options.env, GIT_TERMINAL_PROMPT: "0", ...(token ? { [TOKEN_VARIABLE]: token } : {}) };
    const { stdout } = await exec("git", [...safe, ...auth, ...args], { label: `git ${args[0]}`, ...options, env });
    return stdout.trim();
  };
}

/**
 * Brings the mirror clone to the tip of the remote's default branch and returns that commit. A clone that
 * cannot be updated, for example after a crash left a lock file in it, is replaced by a fresh one.
 */
export async function syncMirror(git: Git, url: string, dir: string, signal?: AbortSignal): Promise<string> {
  if (existsSync(join(dir, ".git"))) {
    try {
      return await checkoutDefaultBranch(git, dir, signal);
    } catch {
      signal?.throwIfAborted();
    }
  }
  const partial = `${dir}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  await git(["clone", "--no-checkout", "--", url, partial], { signal, timeoutMs: NETWORK_TIMEOUT_MS });
  rmSync(dir, { recursive: true, force: true });
  renameSync(partial, dir);
  return checkoutDefaultBranch(git, dir, signal);
}

async function checkoutDefaultBranch(git: Git, cwd: string, signal?: AbortSignal): Promise<string> {
  const network = { cwd, signal, timeoutMs: NETWORK_TIMEOUT_MS };
  await git(["fetch", "--prune", "origin"], network);
  await git(["remote", "set-head", "origin", "--auto"], network);
  await git(["checkout", "--force", "--detach", "refs/remotes/origin/HEAD"], { cwd, signal });
  await git(["clean", "-ffdxq"], { cwd, signal });
  return git(["rev-parse", "HEAD"], { cwd, signal });
}
