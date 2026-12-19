import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export interface Config {
  readonly repo: string;
  readonly sonarToken: string;
  readonly sonarProjectKey: string;
  readonly githubToken: string;
  readonly cycleMinutes: number;
  readonly maxJobsPerCycle: number;
  readonly tirionTimeoutMs: number;
  readonly dryRun: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Settings that may be overridden from the shell, e.g. `DRY_RUN=1 npm run once`. Secrets may not. */
const OVERRIDABLE = ["CYCLE_MINUTES", "MAX_JOBS_PER_CYCLE", "TIRION_TIMEOUT_MS", "DRY_RUN"] as const;

// setTimeout fires at once when given more than this.
const MAX_TIMER_MS = 2_147_483_647;

export function loadConfig(envFile: string, shell: Env = process.env): Config {
  const file: Env = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const overrides = Object.fromEntries(OVERRIDABLE.filter((name) => shell[name]).map((name) => [name, shell[name]]));
  return parseConfig({ ...file, ...overrides });
}

export function parseConfig(env: Env): Config {
  const dryRun = parseFlag(env, "DRY_RUN");
  return {
    repo: parseRepo(required(env, "TARGET_REPO")),
    sonarToken: required(env, "SONAR_TOKEN"),
    sonarProjectKey: required(env, "SONAR_PROJECT_KEY"),
    githubToken: dryRun ? (env.GITHUB_TOKEN?.trim() ?? "") : required(env, "GITHUB_TOKEN"),
    cycleMinutes: positiveInteger(env, "CYCLE_MINUTES", 60, Math.floor(MAX_TIMER_MS / 60_000)),
    maxJobsPerCycle: positiveInteger(env, "MAX_JOBS_PER_CYCLE", 5, 1_000),
    tirionTimeoutMs: positiveInteger(env, "TIRION_TIMEOUT_MS", 1_200_000, MAX_TIMER_MS),
    dryRun
  };
}

/** Returns a function that masks every configured secret in a text. */
export function createRedactor(config: Pick<Config, "sonarToken" | "githubToken">): (text: string) => string {
  const secrets = [config.sonarToken, config.githubToken].filter((secret) => secret !== "");
  return (text) => secrets.reduce((masked, secret) => masked.replaceAll(secret, "[redacted]"), text);
}

function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is missing. Set it in .env (see .env.example).`);
  return value;
}

function parseRepo(value: string): string {
  const match = /^(?:https:\/\/github\.com\/)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(value);
  if (!match || match[2] === "." || match[2] === "..") {
    throw new Error("TARGET_REPO must be owner/name or an https://github.com/ URL.");
  }
  return `${match[1]}/${match[2]}`;
}

function parseFlag(env: Env, name: string): boolean {
  const value = env[name]?.trim().toLowerCase() ?? "";
  if (["1", "true"].includes(value)) return true;
  if (["", "0", "false"].includes(value)) return false;
  throw new Error(`${name} must be 1 or 0.`);
}

function positiveInteger(env: Env, name: string, fallback: number, max: number): number {
  const text = env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}.`);
  }
  return value;
}
