# Build brief: Dependency Night Watch

You are building "Dependency Night Watch" for the Night Shift hackathon: a team of AI agents that keeps a GitHub repo's npm dependencies up to date overnight, without a human watching, and leaves a morning report.

## Stack (must follow)
- Node.js 22.18+, TypeScript, ESM.
- Install @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory from npm. Never install anything from the @omega scope.
- Use github.com/future-agi/omega as the reference. Read these first and follow their patterns: examples/cookbook/39-crash-safe-workflow, examples/cookbook/41-nightly-scheduled-agent, examples/cookbook/52-supervise-cli-subagents (running a coding agent as a worker). The examples import `@omega/core`; use `@future-agi/omega-core` instead.

## The agent team
1. Scout: clones or pulls TARGET_REPO into a work folder, runs `npm outdated --json` and `npm audit --json`, reads open issues for SONAR_PROJECT_KEY through the SonarQube Cloud Web API, and writes a prioritized job queue (security fixes first, then patch, minor, major). One job = one package upgrade.
2. Fixer: for each job, creates branch nightwatch/<pkg>-<version>, runs `tirion --prompt "<clear upgrade instructions>"` as a subprocess with a timeout to apply the upgrade and fix breakage, then runs the target repo's tests. Captures Tirion's output for the log.
3. Gatekeeper: pushes the branch, polls the SonarQube quality gate for that branch, and opens a pull request with `gh pr create` only if tests AND the quality gate pass. It never merges. If a PR for that branch already exists, it does not open a duplicate. Every skip or failure is recorded with its reason. (See "Proposed change" below.)
4. Reporter: at the end of each cycle, writes runs/morning-report-YYYY-MM-DD.md: what was updated, PR links, what failed and why, any crash/resume events with timestamps, quality gate status, and a short "Needs you" list. Honest about failures.

## Reliability (most important)
- Checkpoint to disk after every step of every job, using Omega's crash-safe workflow. If the process is killed at any moment and restarted, it resumes from the last saved step and never repeats finished jobs.
- Use a lock file so two runs can't run at once; clean up stale locks after a crash.
- Write a timestamped JSONL log of every step (agent, job, step, status, duration) to runs/.
- Long-running mode: `npm run night` repeats the cycle every CYCLE_MINUTES and keeps going for hours unattended. Also add `npm run once` for a single cycle and DRY_RUN=1 mode that does everything except push and open PRs.
- Limits: max jobs per cycle and a timeout per Tirion call, both configurable.

## Security
- Secrets only from .env (TARGET_REPO, SONAR_TOKEN, SONAR_PROJECT_KEY, GITHUB_TOKEN, CYCLE_MINUTES, MAX_JOBS_PER_CYCLE, TIRION_TIMEOUT_MS, DRY_RUN). Never print or log secret values. Add .env to .gitignore and provide .env.example.

## Quality
- Unit tests (vitest) for the job queue, checkpoint/resume, and the gatekeeper decision logic. Include a test that simulates a crash mid-job and checks it resumes without redoing finished steps.
- Keep code small, typed and readable so SonarQube Cloud passes its quality gate.

## Docs
README with: what the agents do, an architecture diagram in Mermaid, setup steps, how to run it overnight, how to read the logs and morning report, and how to do the pull-the-plug test (kill the process mid-job, restart, show it resumes).

## Proposed change: draft PRs
SonarQube Cloud's Free plan analyses only the main branch and pull requests, so polling a branch with no PR would never finish. Proposal: if tests pass, push and open a DRAFT PR, poll the gate for that PR, then mark it ready on a pass or leave it as a draft with the reason on a failure. Still never merge. Ask me to confirm this when you show the plan.

## Design notes to start from
- Job workflow: prepare -> upgrade -> test -> commit -> push -> draft PR -> gate -> finalize, checkpointed after each step with an atomic write (temp file, then rename).
- Verified with omega-core 1.5.0: after SIGKILL mid-step, AgentWorkflowRunner.resume continues from the saved checkpoint, but the interrupted step runs again. Every step must therefore be safe to repeat:
  - upgrade: stop any leftover Tirion process, reset to the base commit.
  - commit/push: check the existing commit and remote branch first.
  - draft PR: look for an existing PR on the branch first.
  - gate: read-only, with a saved deadline.
- Ledger of finished jobs keyed by package, version and base commit.
- Lock held per cycle, taken over when its owner process is dead.
- Run Tirion and the target repo's npm scripts without the Sonar and GitHub tokens in their environment.
- The Fixer runs the tests itself and does not trust Tirion's claim that they pass.
- DRY_RUN reports the gate as "not evaluated", never as passed.
- PRs share one base, so merging one may cause lockfile conflicts in others; list these under "Needs you".

## How to work
Plan first: show me the file structure, the agents and how they hand work to each other, and the checkpoint design. Wait for my approval. Then build in phases, committing after each one:
1) skeleton + checkpoint/resume + logging, 2) Scout, 3) Fixer with Tirion worker, 4) Gatekeeper with SonarQube + gh, 5) Reporter, 6) README and tests.
After each phase, run the tests and tell me what works and what doesn't. Commit locally only; ask before pushing or creating a GitHub repo.
