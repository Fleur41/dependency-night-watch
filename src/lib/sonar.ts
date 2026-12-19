import type { SonarIssues } from "../types.ts";

const SONAR_API = "https://sonarcloud.io/api";
const REQUEST_TIMEOUT_MS = 30_000;

export interface SonarOptions {
  readonly token: string;
  readonly projectKey: string;
  readonly fetch?: typeof fetch;
}

interface IssueSearch {
  readonly total?: number;
  readonly paging?: { readonly total?: number };
  readonly facets?: readonly { readonly property: string; readonly values: readonly { readonly val: string; readonly count: number }[] }[];
}

export interface QualityGate {
  readonly status: string;
  /** Metrics that missed their threshold. */
  readonly failedMetrics: readonly string[];
}

interface ProjectStatus {
  readonly projectStatus?: {
    readonly status?: string;
    readonly conditions?: readonly { readonly status: string; readonly metricKey: string }[];
  };
}

export class SonarHttpError extends Error {
  readonly status: number;

  constructor(path: string, status: number) {
    super(`SonarQube ${path} answered HTTP ${status}`);
    this.status = status;
  }
}

export class SonarClient {
  private readonly options: SonarOptions;

  constructor(options: SonarOptions) {
    this.options = options;
  }

  /** Counts the project's open issues on its main branch, by type. */
  async openIssues(signal?: AbortSignal): Promise<SonarIssues> {
    const query = { componentKeys: this.options.projectKey, resolved: "false", facets: "types", ps: "1" };
    const body = await this.get<IssueSearch>("issues/search", query, signal);
    const total = body.paging?.total ?? body.total;
    if (typeof total !== "number") throw new Error("SonarQube issues/search returned no total");
    const types = body.facets?.find((facet) => facet.property === "types")?.values ?? [];
    const count = (type: string) => types.find((entry) => entry.val === type)?.count ?? 0;
    return { total, bugs: count("BUG"), vulnerabilities: count("VULNERABILITY"), codeSmells: count("CODE_SMELL") };
  }

  /** The pull request's quality gate, or undefined while SonarQube has no analysis of it. */
  async qualityGate(pullRequest: number, signal?: AbortSignal): Promise<QualityGate | undefined> {
    const query = { projectKey: this.options.projectKey, pullRequest: String(pullRequest) };
    try {
      const { projectStatus } = await this.get<ProjectStatus>("qualitygates/project_status", query, signal);
      if (!projectStatus?.status) throw new Error("SonarQube qualitygates/project_status returned no status");
      const failed = (projectStatus.conditions ?? []).filter((condition) => condition.status === "ERROR");
      return { status: projectStatus.status, failedMetrics: failed.map((condition) => condition.metricKey) };
    } catch (error) {
      if (error instanceof SonarHttpError && error.status === 404) return undefined;
      throw error;
    }
  }

  private async get<T>(path: string, query: Record<string, string>, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await (this.options.fetch ?? fetch)(`${SONAR_API}/${path}?${new URLSearchParams(query)}`, {
      headers: { Authorization: `Bearer ${this.options.token}`, Accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok) throw new SonarHttpError(path, response.status);
    return (await response.json()) as T;
  }
}
