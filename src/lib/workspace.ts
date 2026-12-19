import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Job } from "../types.ts";
import { branchName } from "../types.ts";
import type { Git } from "./git.ts";

const IDENTITY = "Dependency Night Watch";
const EMAIL = "nightwatch@localhost";

export interface WorkspacePaths {
  /** The trusted clone: commits are made in it and pushed from it. */
  readonly mirrorDir: string;
  /** The throwaway clone Tirion and the target repo's scripts run in. */
  readonly jobDir: string;
}

/**
 * Moves file trees between the mirror and the job folder. After untrusted code has run in the job folder,
 * its .git folder is never used again: snapshots are taken with the mirror's own repository.
 */
export class JobWorkspace {
  readonly jobDir: string;
  private readonly git: Git;
  private readonly mirrorDir: string;
  private readonly indexFile: string;

  constructor(git: Git, { mirrorDir, jobDir }: WorkspacePaths) {
    this.git = git;
    this.mirrorDir = mirrorDir;
    this.jobDir = jobDir;
    this.indexFile = `${jobDir}.index`;
  }

  async hasCommit(commit: string, signal: AbortSignal): Promise<boolean> {
    try {
      await this.git(["cat-file", "-e", `${commit}^{commit}`], { cwd: this.mirrorDir, signal });
      return true;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }

  /** Replaces the job folder with a fresh clone at `base` whose files are those of `tree`. */
  async reset(base: string, tree: string, signal: AbortSignal): Promise<void> {
    rmSync(this.jobDir, { recursive: true, force: true });
    mkdirSync(dirname(this.jobDir), { recursive: true });
    const job = { cwd: this.jobDir, signal };
    await this.git(["clone", "--no-checkout", "--no-hardlinks", "--", this.mirrorDir, this.jobDir], { signal });
    await this.git(["remote", "remove", "origin"], job);
    await this.git(["update-ref", "--no-deref", "HEAD", base], job);
    await this.git(["read-tree", base], job);
    await this.loadIndex(tree, signal);
    await this.mirror(["checkout-index", "--all", "--force"], signal);
  }

  /** Saves the job folder's files as a tree in the mirror and returns its id. */
  async snapshot(base: string, signal: AbortSignal): Promise<string> {
    await this.loadIndex(base, signal);
    await this.mirror(["add", "--all", "--", ".", ":(exclude,glob)**/node_modules/**"], signal);
    return this.mirror(["write-tree"], signal);
  }

  async changedFiles(base: string, tree: string, signal: AbortSignal): Promise<string[]> {
    const names = await this.mirror(["diff-tree", "-r", "-z", "--name-only", base, tree], signal);
    return names.split("\0").filter((name) => name !== "");
  }

  readFile(tree: string, path: string, signal: AbortSignal): Promise<string> {
    return this.mirror(["cat-file", "blob", `${tree}:${path}`], signal);
  }

  /** Commits the tree on the job's branch. The same tree and date give the same commit, so it can be repeated. */
  async commit(job: Job, tree: string, date: string, signal: AbortSignal): Promise<string> {
    const env = {
      GIT_AUTHOR_NAME: IDENTITY, GIT_AUTHOR_EMAIL: EMAIL, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: IDENTITY, GIT_COMMITTER_EMAIL: EMAIL, GIT_COMMITTER_DATE: date
    };
    const options = { cwd: this.mirrorDir, env, signal };
    const message = `Upgrade ${job.pkg} from ${job.from} to ${job.to}`;
    const commit = await this.git(["commit-tree", tree, "-p", job.baseCommit, "-m", message], options);
    await this.git(["update-ref", `refs/heads/${branchName(job)}`, commit], options);
    return commit;
  }

  private async loadIndex(tree: string, signal: AbortSignal): Promise<void> {
    // A crash can leave the index or its lock behind.
    for (const file of [this.indexFile, `${this.indexFile}.lock`]) rmSync(file, { force: true });
    await this.mirror(["read-tree", tree], signal);
  }

  /** Runs git on the job folder's files with the mirror's repository and configuration. */
  private mirror(args: readonly string[], signal: AbortSignal): Promise<string> {
    const env = { GIT_DIR: `${this.mirrorDir}/.git`, GIT_WORK_TREE: this.jobDir, GIT_INDEX_FILE: this.indexFile };
    return this.git(args, { cwd: this.jobDir, env, signal });
  }
}
