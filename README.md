# Dependency Night Watch

A team of agents that keeps a GitHub repo's npm dependencies up to date overnight and leaves a morning report. It opens pull requests and never merges them.

## The agents

| Agent | What it does |
|---|---|
| **Scout** | Clones or updates the target repo, runs `npm outdated` and `npm audit`, counts open SonarQube Cloud issues, and queues one job per package: security fixes first, then patch, minor and major upgrades. |
| **Fixer** | For each job, has Tirion apply the upgrade and fix what breaks. Then it runs `npm ci` and `npm test` itself and commits exactly the files it tested. |
| **Gatekeeper** | Pushes the branch, opens a **draft** pull request and waits for its SonarQube quality gate. It marks the pull request ready only if the tests and the gate passed; otherwise it stays a draft with the reason. |
| **Reporter** | Writes the morning report: what was updated, what failed and why, crashes and resumes, and what needs you. |

Only the Fixer uses a model, through Tirion. The rest is plain code.

```mermaid
flowchart TD
  Scout -->|queue.json| Workflow
  subgraph Workflow["Omega workflow, one per job"]
    direction LR
    prepare --> upgrade --> test --> commit --> push --> draft["draft PR"] --> gate --> finalize
  end
  upgrade <-->|subprocess with a time limit| Tirion
  push --> GitHub
  draft --> GitHub
  finalize -->|mark ready, never merge| GitHub
  gate <-->|poll| Sonar["SonarQube Cloud"]
  Workflow -->|after every step| Checkpoint[("checkpoint")]
  Workflow -->|finished jobs| Ledger[("ledger")]
  Ledger --> Reporter
  Log[("JSONL log")] --> Reporter
  Reporter --> Report["morning-report-YYYY-MM-DD.md"]
```

`prepare` to `commit` belong to the Fixer, `push` to `finalize` to the Gatekeeper. Before any job, a real run checks with a `git push --dry-run` that GitHub will accept the branch, so a token without write access costs no model credit.

## Setup

You need Node.js 22.18 or later, `git`, the GitHub CLI (`gh`), and `tirion`, signed in to a model provider. Run `tirion doctor` to check it.

The target repo must be on GitHub and have a root `package.json`, an npm lockfile and a working `npm test`. Its SonarQube Cloud project must analyse pull requests. GitHub must allow draft pull requests on it, which some plans do not for private repos.

```sh
npm install
cp .env.example .env   # then fill it in
```

| Setting | Meaning |
|---|---|
| `TARGET_REPO` | `owner/name` of the repo to keep up to date |
| `SONAR_TOKEN`, `SONAR_PROJECT_KEY` | SonarQube Cloud token and the target repo's project key |
| `GITHUB_TOKEN` | Token with read and write access to contents and pull requests on the target repo only. Optional in a dry run of a public repo. |
| `CYCLE_MINUTES` | Minutes between the starts of two cycles (default 60) |
| `MAX_JOBS_PER_CYCLE` | Most upgrades tried in one cycle (default 5) |
| `TIRION_TIMEOUT_MS` | Time limit for one Tirion call (default 1200000, 20 minutes) |
| `DRY_RUN` | `1` does everything except push and open pull requests |

The last four can also be set in the shell. Secrets are read only from `.env`.

## Running it

Start with a dry run. `.env.example` sets `DRY_RUN=1`:

```sh
npm run once
```

When you are happy with the report, set `DRY_RUN=0` and leave it running overnight. On a Mac, `caffeinate` keeps the machine awake:

```sh
caffeinate -i npm run night
```

Stop it with Ctrl+C. The next start resumes the unfinished job. Every Tirion call costs model credit, so `MAX_JOBS_PER_CYCLE` also limits the cost of a cycle.

## Reading the results

Everything is in `runs/`, or in `runs/dry-run/` for dry runs:

- `morning-report-YYYY-MM-DD.md` covers the last 24 hours. Start with "Needs you". Each upgrade appears once, as the try that says most about its pull request.
- `nightwatch-YYYY-MM-DD.jsonl` has one line per step: `time`, `cycle`, `agent`, `job`, `step`, `status`, `durationMs`, `detail`.
- `tirion/` holds Tirion's output for each job.
- `state/` holds the queue, checkpoints and ledger.

To list only the failures:

```sh
grep '"status":"failed"' runs/nightwatch-*.jsonl
```

A finished job, failed ones included, is not tried again until the target repo's default branch moves. To retry sooner, stop Night Watch and delete `runs/state`. An existing branch or pull request for the same version still stops a retry.

## Pull-the-plug test

1. With `DRY_RUN=1`, start `npm run once` and wait for a line such as `fixer left-pad@1.3.0 upgrade: started`.
2. In another terminal, kill it without warning:

   ```sh
   pkill -9 -f "src/main.ts once"
   ```

3. Run `npm run once` again. The log shows `crash`, then `resume` with the step it continues from. Finished jobs and steps do not run again.
4. Open the report. "Crashes and resumes" lists both events with timestamps.

`npm test` includes an automated version that kills a job with SIGKILL and checks which steps run afterwards.

### How it works

- Omega saves a checkpoint after every step, written to a temp file and then renamed. The step that was interrupted runs again, so every step is safe to repeat.
- `upgrade` always starts from a clean copy of the base commit. Its result is saved as a Git tree, which `test` and `commit` both use.
- `push` and `draft PR` check what already exists first, and the gate's deadline is saved.
- The lock is taken over only when the process that owns it is gone. A worker left over from a crash is stopped.

## Security

- Tirion and the target repo's scripts do not get the Sonar or GitHub token in their environment. Configured tokens are masked in logs, reports and saved output.
- Tirion runs with its OS sandbox required and network consent for the npm registry only. Other permission prompts follow its `allow-and-record` mode: ordinary ones are approved once and printed to its saved output. **This can include rerunning a command outside the OS sandbox**, so the sandbox is not a guarantee. Look for `outside the OS sandbox` in `runs/tirion/`.
- Upgrades that change `.github` or the scripts in `package.json` are refused and reported.
- **Remaining risk:** the target repo's tests and its packages' install scripts run as your user, outside Tirion's sandbox, and can read your files. Use a separate machine account or a container for unattended runs.

## Limits

- Only npm projects with a lockfile, and only the root `package.json`.
- Vulnerabilities in indirect dependencies are listed under "Needs you" unless upgrading a direct dependency fixes them.
- All pull requests start from the same base, so merging one can cause lockfile conflicts in the others.
- The tests are not run on the base commit first. If they already fail there, every job fails.
- Tirion is told not to run builds or end-to-end tests, because it can reach only the npm registry. Night Watch does not wait for the target repo's CI either, so check that CI is green before merging.
- The quality gate is awaited for 30 minutes. After that the pull request stays a draft. A pull request opened before SonarQube Cloud analyses pull requests is never scanned: update its branch to trigger a scan, then mark it ready yourself.
- If `npm audit` fails or takes over 3 minutes, that cycle queues only ordinary upgrades and the report says security fixes were not checked.

## Development

```sh
npm run typecheck
npm test
```
