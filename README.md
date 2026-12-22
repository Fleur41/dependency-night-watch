# Dependency Night Watch

A team of AI agents that keeps a GitHub repo's npm dependencies up to date overnight, without anyone watching, and leaves a morning report.

Every night it finds outdated and vulnerable packages, upgrades them one at a time with the Tirion coding agent, runs the tests itself, opens a **draft** pull request per upgrade, waits for the SonarQube Cloud quality gate, and marks the pull request ready only if the tests and the gate both passed. **It never merges.** If the machine crashes or the process is killed, the next start picks up exactly where it stopped.

## What happened on real runs

Built for the Night Shift hackathon, it takes over a job I'd normally do myself: keeping npm packages up to date. On 21 and 22 December 2026 it worked on [floki24-commerce](https://github.com/Fleur41/floki24-commerce):

- **It refused to approve its own work.** On the first pull request, a Next.js security upgrade ([#1](https://github.com/Fleur41/floki24-commerce/pull/1)), the tests passed but no SonarQube quality gate result arrived within 30 minutes. The Gatekeeper left it as a draft and put the reason in the morning report. SonarQube was not analysing the pull request, so I added a scan to the repo's CI.
- **The next 7 upgrades passed both the tests and the quality gate:** [#3](https://github.com/Fleur41/floki24-commerce/pull/3), [#4](https://github.com/Fleur41/floki24-commerce/pull/4), [#5](https://github.com/Fleur41/floki24-commerce/pull/5), [#9](https://github.com/Fleur41/floki24-commerce/pull/9), [#10](https://github.com/Fleur41/floki24-commerce/pull/10), [#11](https://github.com/Fleur41/floki24-commerce/pull/11), [#12](https://github.com/Fleur41/floki24-commerce/pull/12).
- **Cost:** $1.73 in model credit for the 8 pull requests.
- **The agents merged none of them.** That is still a person's job.

![Morning report for 21 December 2026: the @types/react upgrade passed the tests and the quality gate, and the Next.js upgrade is listed as failed because no quality gate result arrived in time](docs/morning-report.png)

*From the morning report of 21 December 2026, showing its Updated and Failed sections.*

![GitHub list of the 8 pull requests opened by Night Watch: 3 open and 5 merged, all with 5 of 5 checks passing](docs/pull-requests.png)

*The 8 pull requests on 22 December 2026. They appear under my account because the agents use my GitHub token. [See the live list](https://github.com/Fleur41/floki24-commerce/pulls?q=is%3Apr+head%3Anightwatch).*

### Pulling the plug

[![Animated log of a run killed with kill -9 during an upgrade, then restarted: it reports the crash, resumes at the upgrade step, passes the tests and finishes](docs/pull-the-plug.gif)](docs/pull-the-plug.mp4)

*A dry run on 22 December 2026, killed with `kill -9` during an upgrade and started again. Animated from the run's real log lines, with waits shortened and some lines hidden. [Watch the video](docs/pull-the-plug.mp4), or [try it yourself](#8-pull-the-plug-test).*

Giving a demo? See [DEMO.md](DEMO.md) for a step-by-step script.

**Contents**

1. [What the agents do](#1-what-the-agents-do)
2. [Before you start](#2-before-you-start)
3. [Installation](#3-installation)
4. [Getting the tokens](#4-getting-the-tokens)
5. [Configuration (.env)](#5-configuration-env)
6. [Running it](#6-running-it)
7. [Reading the results](#7-reading-the-results)
8. [Pull-the-plug test](#8-pull-the-plug-test)
9. [Troubleshooting](#9-troubleshooting)
10. [Security](#10-security)
11. [Limits](#11-limits)
12. [Development](#12-development)

---

## 1. What the agents do

| Agent | What it does |
|---|---|
| **Scout** | Clones or updates the target repo, runs `npm outdated` and `npm audit`, counts open SonarQube Cloud issues, and queues one job per package: security fixes first (worst first), then patch, minor and major upgrades. |
| **Fixer** | For each job, creates branch `nightwatch/<package>-<version>` and asks Tirion to apply the upgrade and fix what breaks. It then checks Tirion's work (right version in the lockfile, no changed test scripts, nothing in `.github`), runs `npm ci` and `npm test` **itself**, and commits exactly the files it tested. |
| **Gatekeeper** | Pushes the branch, opens a **draft** pull request and polls its SonarQube quality gate. Tests and gate passed: it marks the pull request ready. Anything else: it stays a draft, with the reason in its description. It never opens a second pull request for the same branch and never merges. |
| **Reporter** | At the end of each cycle, writes `runs/morning-report-YYYY-MM-DD.md`: what was updated, pull request links, what failed and why, crashes and resumes, quality gate results, and a "Needs you" list. |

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

`prepare` to `commit` belong to the Fixer, `push` to `finalize` to the Gatekeeper. Before any job, a real run checks with `git push --dry-run` that GitHub will accept the branch, so a token without write access costs no model credit.

### One cycle, step by step

1. Take the run lock (`runs/night-watch.lock`). If another run holds it, stop.
2. If the previous cycle was interrupted, finish its queue first. Otherwise the Scout builds a new one, capped at `MAX_JOBS_PER_CYCLE`.
3. Run each job through the eight steps, saving a checkpoint after every step.
4. Record each finished job in the ledger, so it is never repeated on the same base commit.
5. Write the morning report and release the lock.

---

## 2. Before you start

**On your machine**

| Tool | Check with | Notes |
|---|---|---|
| Node.js 22.18 or later | `node --version` | Runs the TypeScript directly; no build step. |
| npm | `npm --version` | Comes with Node.js. |
| git | `git --version` | |
| GitHub CLI | `gh --version` | Used to list, open and update pull requests. Install with `brew install gh`. |
| Tirion | `tirion --version` | Must be signed in to a model provider. Run `tirion doctor` to check. |

**The target repo** (the one Night Watch upgrades) must:

- be on GitHub;
- have a `package.json` and an npm lockfile (`package-lock.json` or `npm-shrinkwrap.json`) at its root;
- pass `npm test` **today**, on its default branch. If its tests already fail, every upgrade will be reported as failed;
- have a SonarQube Cloud project that analyses pull requests (see [step 4](#sonarqube-cloud));
- allow draft pull requests. Public repos always do; some GitHub plans do not for private repos.

> The target repo is a different repo from this one. Night Watch lives in its own folder and only clones the target into `work/`.

---

## 3. Installation

```sh
git clone https://github.com/Fleur41/dependency-night-watch.git
cd dependency-night-watch
npm install
cp .env.example .env
```

Check the install:

```sh
npm run typecheck
npm test
```

All tests should pass. On some sandboxed machines, two process tests are skipped because `ps` is blocked; that is harmless.

---

## 4. Getting the tokens

### GitHub token

Use a **fine-grained** personal access token limited to the target repo.

1. Open <https://github.com/settings/personal-access-tokens> and choose **Generate new token**.
2. **Resource owner:** the account or organisation that owns the target repo.
3. **Repository access:** **Only select repositories**, then pick the target repo. "Public repositories" is read-only and will not work.
4. **Repository permissions:**
   - **Contents:** Read and write (needed to push the branch)
   - **Pull requests:** Read and write (needed to open and update pull requests)
   - Metadata: Read-only (selected automatically)
5. Choose an expiry date, generate the token and copy it into `.env` as `GITHUB_TOKEN`.

Contents and Pull requests are **separate** settings. Missing Contents write is the most common cause of a 403 on push.

### SonarQube Cloud

1. Sign in at <https://sonarcloud.io> with GitHub.
2. Click **+**, then **Analyze new project**, and choose the target repo.
3. Use **Automatic Analysis** or a CI scan, as long as **pull requests are analysed**. Wait for the first analysis of the main branch to finish.
4. Copy the project key from the project's **Information** page into `.env` as `SONAR_PROJECT_KEY`.
5. Create a token under **My Account → Security** and copy it into `.env` as `SONAR_TOKEN`.

Why draft pull requests: the SonarQube Cloud Free plan analyses only the main branch and pull requests, so a branch without a pull request would never get a quality gate result.

---

## 5. Configuration (.env)

Open the file and fill it in:

```sh
open -e .env      # macOS; or use any editor
```

| Setting | Required | Default | Meaning |
|---|---|---|---|
| `TARGET_REPO` | yes | | `owner/name` of the repo to keep up to date. An `https://github.com/owner/name` URL also works. |
| `SONAR_TOKEN` | yes | | SonarQube Cloud token. |
| `SONAR_PROJECT_KEY` | yes | | The target repo's SonarQube Cloud project key. |
| `GITHUB_TOKEN` | yes, except dry runs | | Fine-grained token described above. |
| `CYCLE_MINUTES` | no | `60` | Minutes between the **starts** of two cycles in `npm run night`. |
| `MAX_JOBS_PER_CYCLE` | no | `5` | Most upgrades tried in one cycle. Also limits the model cost of a cycle. |
| `TIRION_TIMEOUT_MS` | no | `1200000` (20 min) | Time limit for one Tirion call. |
| `DRY_RUN` | no | `0` | `1` does everything except push and open pull requests. `.env.example` sets it to `1`. |

The last four can be overridden from the shell for one run, for example `DRY_RUN=1 npm run once`. **Secrets are read only from `.env`**, never from the shell. `.env` is in `.gitignore`; never commit it, and never paste its contents into chats or issues.

To check which settings are filled in without printing any values:

```sh
sed -n 's/^\([A-Z_]*\)=..*/\1 is set/p' .env
```

---

## 6. Running it

All commands run from the project folder.

### 6.1 Dry run first

```sh
DRY_RUN=1 MAX_JOBS_PER_CYCLE=1 npm run once
```

This scans the target repo, upgrades one package with Tirion and runs the tests, but **pushes nothing and opens no pull request**. The quality gate is reported as "not evaluated", never as passed. Results go to `runs/dry-run/`, kept apart from real runs, so a dry run never marks real work as done.

You will see one line per step:

```
2026-12-19T11:41:48.420Z fixer next@16.5.3 prepare: started
2026-12-19T11:43:53.153Z fixer next@16.5.3 upgrade: ok (123030 ms)
2026-12-19T11:43:59.650Z gatekeeper next@16.5.3 push: skipped (0 ms) - dry run: not pushed
```

Read `runs/dry-run/morning-report-*.md` and the Tirion output in `runs/dry-run/tirion/` before going further.

### 6.2 First real run

```sh
DRY_RUN=0 MAX_JOBS_PER_CYCLE=1 npm run once
```

This opens **one** draft pull request on the target repo. Open it on GitHub and check the change. The Gatekeeper waits up to 30 minutes for the quality gate, then marks the pull request ready or leaves it as a draft with the reason.

`npm run once` exits with code `0` when the cycle completed cleanly and `1` when it had problems, so you can use it from a scheduler such as `cron` or `launchd`.

### 6.3 Overnight

Set `DRY_RUN=0` in `.env`, choose `MAX_JOBS_PER_CYCLE` and `CYCLE_MINUTES`, then:

```sh
caffeinate -i npm run night     # macOS: keeps the machine awake
```

On Linux, run `npm run night` inside `tmux` or `screen` so it survives closing the terminal.

`npm run night` starts a cycle every `CYCLE_MINUTES`, or straight after the previous one if that took longer. Cycles never overlap. A cycle that fails is reported and the next one still runs.

**To stop:** press **Ctrl+C**. The current step is interrupted, a `shutdown` line is logged, and the next start resumes from the last checkpoint. Killing it harder (`kill -9`, power loss) is also safe; see [section 8](#8-pull-the-plug-test).

### 6.4 Cost

Only Tirion calls cost model credit. In testing, one upgrade cost between $0.09 and $0.72. A cycle costs at most about `MAX_JOBS_PER_CYCLE` Tirion calls; a cycle with nothing to upgrade costs nothing. Each call's cost is on the last line of its output in `runs/tirion/`.

---

## 7. Reading the results

Everything is in `runs/` (or `runs/dry-run/` for dry runs). The step logs and morning reports of real runs are committed to this repo; the rest stays on your machine.

| Path | What it is |
|---|---|
| `morning-report-YYYY-MM-DD.md` | The report. Covers the last 24 hours and is rewritten after each cycle. |
| `nightwatch-YYYY-MM-DD.jsonl` | One JSON line per step. |
| `tirion/<job>.log` | Tirion's full output for each job, with secrets masked. |
| `state/<owner>__<name>/` | Queue, checkpoints and ledger of finished jobs. |
| `night-watch.lock` | Present only while a run is active. |

`work/<owner>__<name>/` holds the clone of the target repo (`mirror/`) and the throwaway copy that Tirion and the tests run in (`job/`). It can be deleted at any time when Night Watch is not running.

### The morning report

Open it in any Markdown viewer (in VS Code, press **Cmd+Shift+V**). Sections:

- **Needs you:** start here. Pull requests to review and merge, failed or skipped upgrades with the reason, cycle problems such as an unreachable service, vulnerabilities that need a person, and lockfile-conflict warnings.
- **Updated:** upgrades whose tests and quality gate passed, with pull request links.
- **Failed:** upgrades that stopped, with the step's reason.
- **Skipped:** for example, a pull request for that version already exists.
- **Crashes and resumes:** every crash takeover, resume and shutdown, with timestamps.
- **Open SonarQube issues on the main branch:** bugs, vulnerabilities and code smells.

Each upgrade appears once, as the try that says most about its pull request.

### The JSONL log

Each line has `time`, `cycle`, `agent`, `job`, `step`, `status`, `durationMs` and `detail`.

- **agent:** `scout`, `fixer`, `gatekeeper`, `reporter`, or `watch` (the cycle itself)
- **status:** `started`, `ok`, `failed`, `skipped`, `resumed` or `info`
- **Scout steps:** `sync`, `install`, `outdated`, `audit`, `sonar_issues`, `queue`
- **Job steps:** `prepare`, `upgrade`, `test`, `commit`, `push`, `draft_pr`, `gate`, `finalize`
- **Watch steps:** `cycle`, `lock`, `crash`, `resume`, `shutdown`

Useful commands:

```sh
grep '"status":"failed"' runs/nightwatch-*.jsonl          # every failure
grep -E '"step":"(crash|resume)"' runs/nightwatch-*.jsonl  # crash and resume events
tail -f runs/nightwatch-$(date +%F).jsonl                   # follow a live run
```

### Retrying an upgrade

A finished job, failed ones included, is not tried again until the target repo's default branch moves. An existing branch or pull request for the same version also stops a retry. To retry sooner:

1. Stop Night Watch.
2. Close the pull request and delete the `nightwatch/...` branch on GitHub, if there is one.
3. Move `runs/state` aside (for example to `runs/backup/`) and start again.

---

## 8. Pull-the-plug test

This shows that a killed run resumes without redoing finished work.

1. Start a dry run:

   ```sh
   DRY_RUN=1 MAX_JOBS_PER_CYCLE=2 npm run once
   ```

2. Wait for a line such as `fixer next@16.5.3 upgrade: started`. In a second terminal, kill it without warning:

   ```sh
   pkill -9 -f "src/main.ts once"
   ```

3. Run the same command again. The log shows:
   - `watch crash: info - the run started ... ended without cleaning up; took over its lock`
   - `watch <job> resume: resumed - checkpoint saved ...; continuing with upgrade`

   Finished jobs and steps do not run again; only the interrupted step repeats. A Tirion process left over from the killed run is stopped.
4. Open the morning report. **Crashes and resumes** lists both events with timestamps.

`npm test` includes an automated version that kills a job with SIGKILL mid-step and checks which steps run afterwards.

### How resuming works

- Omega's crash-safe workflow saves a checkpoint after every step, written to a temp file and then renamed, so a kill leaves either the old or the new file, never half of one.
- The interrupted step runs again, so every step is safe to repeat: `upgrade` starts from a clean copy of the base commit, `push` and `draft PR` check what already exists, and the gate's deadline is saved.
- The lock is taken over only when the process that owns it is gone.

---

## 9. Troubleshooting

| Message | Cause | Fix |
|---|---|---|
| `TARGET_REPO is missing. Set it in .env` | No `.env` in the project folder, or the setting is empty. | Check with `ls -l .env` from the project folder. Saving it in another folder is a common mistake. |
| `the target repo has no package.json at its root` | `TARGET_REPO` points at the wrong repo. | Point it at the npm project you want upgraded. |
| `cannot push to the target repo ... 403` | Token lacks **Contents: Read and write**, or does not include the repo. | Edit the token on GitHub (see [section 4](#github-token)). No model credit was used. |
| `Invalid username or token` | Token expired, revoked or pasted incompletely. | Create a new token and save it in this project's `.env`. |
| `no quality gate result in time: SonarQube has not analysed the pull request` | SonarQube Cloud does not analyse pull requests for this project, or did not finish in 30 minutes. | Turn on pull request analysis. For an existing draft, click **Update branch** on GitHub to trigger a scan, then mark it ready yourself if the gate passes. |
| `Security fixes were not checked this cycle` | `npm audit` failed or took over 3 minutes. | Nothing to do; the next cycle tries again. Ordinary upgrades still ran. |
| `another run is active (pid ...)` | A Night Watch run is already going. | Wait for it, or stop it. A lock left by a crashed run is taken over automatically. |
| `Tirion exited 1` or `timed out` | Tirion could not finish the upgrade. | Read `runs/tirion/<job>.log`. Raise `TIRION_TIMEOUT_MS` for large upgrades. |
| `the lockfile has <pkg> X instead of Y` | Tirion installed the wrong version. | The job is reported as failed and nothing is pushed. |
| `the upgrade changed ... .github` or `... scripts` | Tirion touched files that need a person. | Refused on purpose; do that upgrade by hand. |

---

## 10. Security

- Tirion and the target repo's npm scripts run **without** the Sonar and GitHub tokens in their environment. Configured tokens are masked in logs, reports and saved output.
- Git gets the GitHub token through a credential helper limited to `github.com`, never in a URL, argument or `.git/config`.
- Tirion runs with `--access workspace`, its OS sandbox required, and network consent for `registry.npmjs.org` only. Other permission prompts follow its `allow-and-record` mode: ordinary ones are approved once and printed to its saved output. **This can include rerunning a command outside the OS sandbox**, so the sandbox is not a guarantee. Search for `outside the OS sandbox` in `runs/tirion/`.
- Upgrades that change `.github` or the scripts in `package.json` are refused.
- **Remaining risk:** the target repo's tests and its packages' install scripts run as your user and can read your files. For unattended runs, use a separate machine account or a container.

---

## 11. Limits

- Only npm projects with a lockfile, and only the root `package.json`.
- Vulnerabilities in indirect dependencies are listed under "Needs you" unless upgrading a direct dependency fixes them.
- All pull requests start from the same base, so merging one can cause lockfile conflicts in the others. The report warns about this.
- The tests are not run on the base commit first. If they already fail there, every job fails.
- Tirion is told not to run builds or end-to-end tests, because it can reach only the npm registry. Night Watch does not wait for the target repo's CI, so check that CI is green before merging.
- The quality gate is awaited for 30 minutes. After that the pull request stays a draft.

---

## 12. Development

```sh
npm run typecheck   # TypeScript, strict
npm test            # vitest: queue, checkpoint/resume, crash, lock, gatekeeper, reporter
```

```
src/
  main.ts            npm run once / night, signal handling
  config.ts          .env parsing and secret masking
  cycle.ts           lock -> scout -> jobs -> report
  repeat.ts          the night loop
  night-watch.ts     wires the agents together
  agents/            scout, queue, fixer, gatekeeper, reporter
  workflow/          Omega job workflow, checkpoints, ledger
  lib/               exec, git, github (gh), sonar, lock, log, Tirion worker
test/                one test file per area, including a SIGKILL crash test
```

Built on [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-core`), following its crash-safe workflow, nightly agent and CLI subagent examples.

### AI tools used

- **Tirion** built the project from the brief in [PROMPT.md](PROMPT.md), and is the coding agent the Fixer runs for every upgrade.
- **Claude Code** helped with this README's results section, the screenshots, the pull-the-plug clip and the hackathon write-up.
