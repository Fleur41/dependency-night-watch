import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentName } from "../types.ts";

export interface LogEntry {
  readonly time: string;
  readonly cycle: string;
  readonly agent: AgentName;
  readonly job?: string;
  readonly step: string;
  readonly status: "started" | "ok" | "failed" | "skipped" | "resumed" | "info";
  readonly durationMs?: number;
  readonly detail?: string;
}

export type LogInput = Omit<LogEntry, "time" | "cycle">;
export type Logger = (entry: LogInput) => void;

export interface LoggerOptions {
  readonly runsDir: string;
  readonly cycle: string;
  readonly redact: (text: string) => string;
  readonly now?: () => Date;
  readonly echo?: (line: string) => void;
}

/** The local calendar day, as YYYY-MM-DD. Logs and reports are named after it. */
export function localDay(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const logFile = (runsDir: string, day: string): string => join(runsDir, `nightwatch-${day}.jsonl`);

/** Appends one JSON line per entry, with secrets masked, before the caller carries on. */
export function createLogger({ runsDir, cycle, redact, now = () => new Date(), echo }: LoggerOptions): Logger {
  mkdirSync(runsDir, { recursive: true });
  return (input) => {
    const time = now();
    const entry: LogEntry = { time: time.toISOString(), cycle, ...input };
    appendFileSync(logFile(runsDir, localDay(time)), `${redact(JSON.stringify(entry))}\n`);
    echo?.(redact(formatEntry(entry)));
  };
}

/** Reads a log file. A line cut short by a crash is left out. */
export function readLog(path: string): LogEntry[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text.split("\n").flatMap((line) => {
    try {
      return line === "" ? [] : [JSON.parse(line) as LogEntry];
    } catch {
      return [];
    }
  });
}

function formatEntry({ time, agent, job, step, status, durationMs, detail }: LogEntry): string {
  const duration = durationMs === undefined ? "" : ` (${durationMs} ms)`;
  return `${time} ${agent}${job ? ` ${job}` : ""} ${step}: ${status}${duration}${detail ? ` - ${detail}` : ""}`;
}
