import type { Exec } from "./exec.ts";

export interface PullRequest {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly headRefOid: string;
  readonly isCrossRepository: boolean;
}

export interface NewPullRequest {
  readonly branch: string;
  readonly title: string;
  readonly body: string;
}

const PR_FIELDS = "number,url,state,isDraft,headRefOid,isCrossRepository";

/** The few GitHub operations Night Watch needs, through the gh CLI. There is deliberately no merge. */
export class GitHub {
  private readonly exec: Exec;
  private readonly repo: string;
  private readonly token: string;

  constructor(exec: Exec, repo: string, token: string) {
    this.exec = exec;
    this.repo = repo;
    this.token = token;
  }

  /** Pull requests from this repo's branch, newest first, whether open, closed or merged. */
  async pullRequests(branch: string, signal: AbortSignal): Promise<PullRequest[]> {
    const args = ["pr", "list", "--repo", this.repo, "--head", branch, "--state", "all", "--json", PR_FIELDS];
    const found = JSON.parse(await this.gh(args, signal)) as PullRequest[];
    return found.filter((pr) => !pr.isCrossRepository);
  }

  async createDraft({ branch, title, body }: NewPullRequest, signal: AbortSignal): Promise<void> {
    await this.gh(["pr", "create", "--repo", this.repo, "--draft", "--head", branch, "--title", title, "--body", body], signal);
  }

  async markReady(number: number, signal: AbortSignal): Promise<void> {
    await this.gh(["pr", "ready", String(number), "--repo", this.repo], signal);
  }

  async setBody(number: number, body: string, signal: AbortSignal): Promise<void> {
    await this.gh(["api", "--method", "PATCH", `repos/${this.repo}/pulls/${number}`, "--raw-field", `body=${body}`], signal);
  }

  private async gh(args: readonly string[], signal: AbortSignal): Promise<string> {
    const env = { GH_TOKEN: this.token, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
    const { stdout } = await this.exec("gh", args, { env, signal, label: `gh ${args.slice(0, 2).join(" ")}` });
    return stdout;
  }
}
