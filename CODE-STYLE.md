# Code style

- Plain functions, no classes.
- Periodic work uses `Bun.cron`, never `setTimeout`/`setInterval`.
- Keep modules small and focused.
- Fail fast at the boundary that owns the value: boot for gateway-scope config, the deploy route for per-repo provider config (a sqlite-only gateway boots with no Postgres env).
- DB schema lives in `apps/server/src/infrastructure/db/`; migrations in `apps/server/drizzle/`.

## Comments

State the why only, and only when the code cannot say it.

- No restating code, signatures or types.
- No tickets, PRs, review feedback or people. No history ("previously", "now uses").
- No ADR numbers in comments or test names; if the deviation matters, name the deviation.
- No commented-out code. No "hack" / "for now" / emoji.
- Keep real whys: invariants, ordering/locking, observed external behaviour,
  security tradeoffs, magic constants.
- Inline comments: one claim; wrap as needed. Module/function docstrings: one invariant, no headings or bullet lists. Longer reasoning is a decision: put it in `GLOSSARY.md` or an ADR.
- A comment that contradicts the code is a bug; fix one of them.

## Enforced

Formatting and linting are enforced with Biome 2.6.12 (`biome.json` at the repo
root) and checked in CI by `.github/workflows/lint.yml`, which runs
`bun run check`.

- `bun run format` rewrites the tree; `bun run format:check` verifies it.
- `bun run lint` runs the linter; `bun run check` runs format, lint and import
  organization.
- Hide the format-only pass from blame by recording its post-merge commit hash
  in `.git-blame-ignore-revs` and running
  `git config blame.ignoreRevsFile .git-blame-ignore-revs`; branch SHAs are
  rewritten on merge and a squash merge leaves no isolated format commit.
