# Demo manual: Dependency Night Watch

A 7-minute live demo, plus a checklist for the day before, a fallback for each step, and answers to likely questions.

**The story in one line:** *"Every night, a team of AI agents upgrades our dependencies, proves the upgrades work, opens pull requests a human can trust, and survives being killed halfway through."*

---

## 1. The day before

Do all of this once, a day ahead, so the live demo only shows things you have already seen work.

### Check the machine

```sh
cd ~/workspace/fanaka-night-watch
git pull
npm install
npm test                                     # all tests should pass
tirion doctor                                # Tirion signed in to a model provider
gh auth status                               # GitHub CLI works
sed -n 's/^\([A-Z_]*\)=..*/\1 is set/p' .env # names only, never values
```

You should see `TARGET_REPO`, `SONAR_TOKEN`, `SONAR_PROJECT_KEY` and `GITHUB_TOKEN` listed as set.

### Rehearse the live part

Run the dry run once, exactly as you will on stage:

```sh
DRY_RUN=1 MAX_JOBS_PER_CYCLE=3 npm run once
```

- Note how long the `upgrade` step takes. It was 45 seconds to 2 minutes in testing, and that is your window for the pull-the-plug kill.
- If every job says `skipped - open pull request already exists`, the queue is full of upgrades that already have PRs. Raise `MAX_JOBS_PER_CYCLE` until one job reaches `upgrade: started`.
- The dry run uses a little model credit, about $0.10 to $0.50 per upgrade.

### Prepare the screen

Open these before you start, each in its own window or tab:

| Window | What it shows |
|---|---|
| Terminal 1 | Project folder, font size large enough for the back row |
| Terminal 2 | Project folder, ready for the kill command |
| Browser tab 1 | <https://github.com/Fleur41/dependency-night-watch>, the README with the Mermaid diagram |
| Browser tab 2 | <https://github.com/Fleur41/floki24-commerce/pulls>, the PRs the agents opened |
| Browser tab 3 | SonarQube Cloud, `floki24-commerce` project, **Pull Requests** tab |
| Editor | The latest `runs/morning-report-*.md`, in preview (VS Code: **Cmd+Shift+V**) |

### Safety

- Delete the old settings copy: `rm ~/workspace/night-shift/dependency-night-watch/.env`
- Never open `.env` on screen. It holds your tokens.
- Turn off notifications so tokens or messages don't pop up.

---

## 2. The live demo (about 7 minutes)

### Step 1: The problem (30 seconds)

**Show:** nothing, or the title slide.

**Say:** "Dependency updates are boring, risky and never get done. Bots open hundreds of PRs that break the build. We built a team of agents that does the upgrade, fixes what breaks, proves the tests pass, checks code quality, and only then asks a human to merge. And it keeps going all night without anyone watching."

### Step 2: The team (1 minute)

**Show:** browser tab 1, scrolled to the Mermaid diagram.

**Say:**
- "The **Scout** checks for outdated and vulnerable packages and queues them: security fixes first, then patch, minor and major."
- "The **Fixer** hands one upgrade at a time to Tirion, a coding agent, which upgrades the package and fixes any code it breaks. Then the Fixer runs the tests **itself**. It doesn't trust the agent's claim that they pass."
- "The **Gatekeeper** pushes the branch, opens a **draft** PR and waits for the SonarQube quality gate. Only if tests and gate both pass does it mark the PR ready. It never merges."
- "The **Reporter** writes a morning report that is honest about failures."
- "Every step is checkpointed to disk using Omega's crash-safe workflow."

### Step 3: The results from real nights (1.5 minutes)

**Show:** browser tab 2, the pull requests.

**Say:** "These PRs were opened by the agents, not by us."

Click one PR that is **ready**, for example `@types/react` 19.3.4 (#3) or `react-dom` 19.3.1 (#5):
- Point at the description: what changed, that `npm ci` and `npm test` passed, and the changed files.
- Point at the SonarQube check: quality gate passed.

Then click PR **#1** (`next` 16.5.3), which is still a draft:
- **Say:** "This one is still a draft, on purpose. SonarQube never analysed it, so the Gatekeeper refused to mark it ready and wrote the reason into the PR. No result means no approval."

**Show:** browser tab 3, the SonarQube Pull Requests list, as independent proof.

### Step 4: The morning report (1 minute)

**Show:** the editor with the morning report.

**Say:** "This is what you read over coffee."
- **Needs you:** the PRs to review, what failed and why, and the warning that PRs share a base and may conflict in the lockfile.
- **Crashes and resumes:** every crash and resume, with timestamps.
- **Open SonarQube issues:** the health of the main branch.

Optionally show the raw log in Terminal 1:

```sh
grep '"status":"failed"' runs/nightwatch-*.jsonl | tail -3
```

**Say:** "Every step of every job is a timestamped JSON line: agent, job, step, status, duration."

### Step 5: Pull the plug (2.5 minutes)

This is the highlight. Use a dry run, so nothing reaches GitHub.

**Terminal 1:**

```sh
DRY_RUN=1 MAX_JOBS_PER_CYCLE=3 npm run once
```

**Say while it scans:** "It's cloning the repo, running npm outdated and npm audit, and asking SonarQube for open issues."

Wait for a line like:

```
fixer next@16.5.3 upgrade: started
```

**Say:** "Tirion is now in the middle of an upgrade. Let's pull the plug."

**Terminal 2:**

```sh
pkill -9 -f "src/main.ts once"
```

Terminal 1 stops dead: no clean-up, no goodbye. **Say:** "That's a power cut. A SIGKILL can't be caught."

**Terminal 1, same command again:**

```sh
DRY_RUN=1 MAX_JOBS_PER_CYCLE=3 npm run once
```

Point at these lines as they appear:

```
watch crash: info - the run started ... (pid ...) ended without cleaning up; took over its lock
watch <job> resume: resumed - checkpoint saved ...; continuing with upgrade
```

**Say:**
- "It found the stale lock from the dead process and took it over."
- "It stopped the leftover Tirion process from the killed run."
- "It resumed **at the step that was interrupted**. Finished jobs and steps did not run again."

When it finishes, refresh the report in `runs/dry-run/` and show **Crashes and resumes** with both timestamps.

### Step 6: Close (30 seconds)

**Show:** Terminal 1.

```sh
npm test
```

**Say:** "Every piece is tested, including a test that SIGKILLs a job mid-step and checks it resumes without redoing work. To run it overnight it's one command, `npm run night`, which repeats every hour until you stop it. Thank you."

---

## 3. If something goes wrong on stage

| Problem | What to do |
|---|---|
| No network, or npm or GitHub is slow | Skip the live run. Show the crash test instead, which needs no network and no model credit: `npx vitest run test/job-workflow.test.ts -t SIGKILL`. Then show the **Crashes and resumes** section of an earlier report. |
| Every job is skipped because its PR exists | Say: "These upgrades already have PRs, so it doesn't open duplicates." That is a feature. For the kill, use the vitest crash test above. |
| You kill it too early, during the scan | Just run it again. It starts a new scan, and nothing is lost. Kill it at `upgrade: started` next time. |
| You kill it too late, after the job finished | Run it again and point out that the finished job is **not** repeated. |
| `another run is active` | A previous run is still going. Run `pkill -f "src/main.ts"` and start again. |
| Tirion fails or times out | Say: "The Fixer caught it, nothing was pushed, and the reason is in the report." Show `runs/dry-run/tirion/` for its output. |
| Browser shows a login page | Use the public pages; both GitHub repos are public. |

Keep one finished dry-run report in `runs/dry-run/` from your rehearsal as a backup to show.

---

## 4. Questions the judges may ask

**"What if the AI breaks something?"**
The Fixer runs `npm ci` and `npm test` itself and checks the lockfile has exactly the requested version. Upgrades that touch `.github` or the test scripts are refused. Then SonarQube has to pass, and a human still merges.

**"Why draft PRs?"**
SonarQube Cloud's free plan only analyses the main branch and pull requests. A draft PR gets analysed without asking anyone to review it until it has passed.

**"What happens if it crashes at night?"**
It checkpoints after every step with an atomic write. On restart, it takes over the stale lock, stops leftover processes, and continues from the last checkpoint. Every step is safe to repeat. That's what you just saw.

**"Can two runs collide?"**
No. A lock file allows one run at a time. It is only taken over when its owner process is dead.

**"Are the secrets safe?"**
Tokens come only from `.env`, which is git-ignored. They are kept out of Tirion's and the tests' environment and masked in every log and report. Git gets the token through a credential helper, never in a URL.

**"How much does it cost?"**
Only the Tirion upgrade costs model credit: between $0.09 and $0.46 per upgrade in our runs. `MAX_JOBS_PER_CYCLE` caps the cost of each cycle.

**"What are the limits?"**
npm projects with a lockfile only. PRs share a base, so merging one may cause lockfile conflicts in others; the report warns about it. The tests and package install scripts run as the local user, so for real use we'd run it in a container.

**"What did you build it with?"**
Node.js and TypeScript on Omega (`@future-agi/omega-core`), using its crash-safe workflow and CLI subagent patterns. Tirion is the coding agent, `gh` drives GitHub, and SonarQube Cloud provides the quality gate.

---

## 5. One-page cheat sheet

```sh
cd ~/workspace/fanaka-night-watch

# live run, nothing pushed
DRY_RUN=1 MAX_JOBS_PER_CYCLE=3 npm run once

# pull the plug (second terminal, during "upgrade: started")
pkill -9 -f "src/main.ts once"

# resume: same command again
DRY_RUN=1 MAX_JOBS_PER_CYCLE=3 npm run once

# offline fallback for the crash demo
npx vitest run test/job-workflow.test.ts -t SIGKILL

# failures and crash events in the log
grep '"status":"failed"' runs/nightwatch-*.jsonl | tail -3
grep -E '"step":"(crash|resume)"' runs/dry-run/nightwatch-*.jsonl

# everything is tested
npm test
```
