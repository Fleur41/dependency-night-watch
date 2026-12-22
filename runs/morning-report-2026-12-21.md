# Morning report 2026-12-21

Covers the 24 hours up to 2026-12-21T10:14:35.588Z: 1 updated, 1 failed, 1 skipped.

## Needs you

- Review and merge @types/react@19.3.4: https://github.com/Fleur41/floki24-commerce/pull/3
- Look at next@16.5.3: https://github.com/Fleur41/floki24-commerce/pull/1 (no quality gate result in time: SonarQube has not analysed the pull request)
- Look at next@16.5.3: https://github.com/Fleur41/floki24-commerce/pull/1 (open pull request already exists: https://github.com/Fleur41/floki24-commerce/pull/1)
- The 2 pull requests share a base commit or lockfile, so merging one may cause lockfile conflicts in the others.
- @typescript-eslint/eslint-plugin has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- @typescript-eslint/parser has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- @typescript-eslint/type-utils has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- @typescript-eslint/typescript-estree has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- @typescript-eslint/utils has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- cross-spawn has a critical vulnerability in an indirect dependency; `npm audit fix` can update it.
- minimatch has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- semver has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- typescript-eslint has a moderate vulnerability in an indirect dependency; `npm audit fix` can update it.
- vite has a critical vulnerability in an indirect dependency; `npm audit fix` can update it.
- 9 more upgrade(s) are waiting for a later cycle.

## Updated

- **@types/react** 19.3.0 → 19.3.4 (patch); https://github.com/Fleur41/floki24-commerce/pull/3; tests: passed; quality gate: passed

## Failed

- **next** 16.4.3 → 16.5.3 (security, moderate); https://github.com/Fleur41/floki24-commerce/pull/1; tests: passed; quality gate: no result; reason: no quality gate result in time: SonarQube has not analysed the pull request

## Skipped

- **next** 16.4.3 → 16.5.3 (security, moderate); https://github.com/Fleur41/floki24-commerce/pull/1; tests: skipped; quality gate: not evaluated; reason: open pull request already exists: https://github.com/Fleur41/floki24-commerce/pull/1

## Crashes and resumes

Nothing.

## Open SonarQube issues on the main branch

- 6 open: 1 bugs, 0 vulnerabilities, 5 code smells
