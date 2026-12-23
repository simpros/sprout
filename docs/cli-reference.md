# CLI reference

`sprout` talks to the gateway API. Auth: `SPROUT_URL` and `SPROUT_TOKEN`
(except `health`). Install a release binary (glibc: `sprout-linux-x64`;
Alpine: `sprout-linux-x64-musl`) or run from this monorepo via
`bun run --cwd apps/cli`. Full flags per command: `sprout <command>
--help`. Identity (repo + PR id) is inferred from CI env or git remote;
override with `--repo` where supported.

## Commands

| Command | Purpose |
|---|---|
| `sprout deploy -i <image> [-s <seed>]` | Create or synchronize a preview (DB + app; optional seed / services). |
| `sprout teardown` | Remove the current PR's preview (idempotent). |
| `sprout drop <pr_id> [--yes]` | Operator drop of a specific PR preview (confirmation unless `--yes`). |
| `sprout list` | List registered previews (JSON). |
| `sprout health` | Hit gateway `/healthz` (no token). |
| `sprout doctor` | Gateway self-check (networks, Postgres, forge, drift). |
| `sprout logs <pr_id>` | Fetch preview container logs for debugging. |
| `sprout access <pr_id> [--expires 7d] [--revoke]` | Print the basic credential, mint a shareable link (`link`), or revoke outstanding links (no redeploy). See [Previews](previews.md#preview-access). |
| `sprout admin token …` | Create / list / revoke deploy tokens (admin token required). |
| `sprout ci <preview\|teardown\|reseed\|reset\|logs>` | CI helper: build/push/deploy, teardown, reseed (data kept) or reset (data wiped), or logs from CI env. |
| `sprout worktree-db <provision\|drop>` | Local per-worktree Postgres DB (no gateway). |
| `sprout db <create\|drop\|list\|gc>` | Ephemeral local Postgres DB with TTL (no gateway). |

## `ci` commands

`usage: sprout ci <preview|teardown|reseed|reset|logs> …` — repo, MR id, and
pipeline source are inferred from CI env (`CI_PROJECT_URL` /
`CI_MERGE_REQUEST_IID` / `CI_PIPELINE_SOURCE` on GitLab;
`GITHUB_REPOSITORY` + event payload on GitHub). Identity resolves before
auth so outside-pipeline errors win over missing-token.

| Command | Flags | Purpose |
|---|---|---|
| `sprout ci preview` | `--app-env KEY=VALUE` (repeat) | One-off app env (highest precedence). |
| | `--app-env-file PATH` (repeat) | Explicit dotenv file(s) for the app, on top of `SPROUT_APP_ENV`. |
| | `--seed-env KEY=VALUE` (repeat) | One-off seed env. |
| | `--seed-env-file PATH` (repeat) | Explicit dotenv file(s) for the seed, on top of `SPROUT_SEED_ENV`. |
| | `--seed-arg ARG` (repeat) | Extra seed container args (appended after yaml `seed.args`; values may start with `-`). |
| | `--service name=image` (repeat) | Create/refresh companion services (image accepts `{hostname}` / `{pr_id}` / `{commit_sha}`, resolved at deploy time; see [Previews](previews.md#multi-image-previews-app--services)). |
| | `--clear-services` | Remove all companions (`services: []` on the API). Cannot combine with `--service`. |
| | `--tail N` | Gateway log lines printed when the deploy fails (default `200`; must be a positive integer, checked before building). |
| | `--dotenv-file PATH` | Dotenv artifact the CLI writes `PREVIEW_URL=` to (default `sprout-preview.env`, relative to the workspace root). Emitted only once the preview is healthy. |
| | `--reseed` | Force the gateway to re-run the seed against the existing database (requires a `seed` block) — re-seeds even when the seed image is unchanged. A changed seed image already re-seeds automatically; without seed changes, omit it — a reused image still seeds every fresh PR (`seeded_at` unset). |
| `sprout ci teardown` | *(no flags — extra args are rejected)* | Tear down this MR's preview. Idempotent; rewrites the MR note in place ("preview was removed"). After the preview is gone, deletes the commit's app + commit-scoped seed image tags through the forge registry API (best effort: a missing tag or missing delete permission warns; the exit code stays 0). Note failures only warn so gateway success owns the exit code. |
| `sprout ci reseed` | `-s <seed-image>` (required) | Re-run the seed job against the existing database (data kept; no image build; app tag from `CI_REGISTRY_IMAGE` + SHA). Body is a reseed request, so companions stay as last deployed by construction. |
| | `--seed-env`, `--seed-env-file`, `--seed-arg`, `--app-env`, `--app-env-file` | Same env layering as `preview` (yaml + blob + files + flags). |
| `sprout ci reset` | `--tail N`, `--dotenv-file PATH`, `--app-env[-file]`, `--seed-env[-file]`, `--seed-arg`, `--service`, `--clear-services` (same deploy flags as `preview`, no `--reseed`) | Wipe the preview database and any `preview.volumes` data volumes, then redeploy + seed from scratch (data wiped; no rebuild — reuses the already pushed images for the commit). The note gains a `Reset: <actor> at <utc>` line. The component's `sprout-reset` manual job funnels here. |
| `sprout ci logs` | `--tail N` | Preview container logs through the gateway (app, then seed when available). |

On success `sprout ci preview` prints `preview_url=` to stdout (and writes
the dotenv file); on failure it prints the gateway log tail first, then the
deploy error exits non-zero. The MR note is best-effort in both directions
(forge failures warn with the forge's error body, never the token).

Low-level equivalents (`sprout deploy -i … -s …`, `sprout teardown`,
`sprout logs`) still work for GitHub Actions and laptops — see
[CI integration](ci-integration.md#github-actions). Their env/seed/service
flags mirror the `ci` surface (`-i`, `-s`, `--reseed`, `--service`,
`--clear-services`, `--app-env[-file]`, `--seed-env[-file]`, `--seed-arg`).

## Debugging

When a preview is red, pull container logs through the gateway (no Docker
socket on the CI runner or laptop):

```bash
export SPROUT_URL=https://sprout.example.com
export SPROUT_TOKEN=<deploy-token>   # or admin token locally
sprout logs <pr_id> --tail 200
# optional when not in CI / not at a git remote:
# sprout logs <pr_id> --tail 200 --repo "https://github.com/org/repo"
```

Repo resolution: `--repo`, else `GITHUB_REPOSITORY` / `CI_PROJECT_URL`,
else `git remote get-url origin`. The deploy token is scoped to one
canonical repo — it cannot read another repo's previews.

Output: live app container logs, then seed logs when available. While the
seed container is still running, `sprout logs` reads it live; after a
failed seed the gateway has already captured stdout/stderr into `seed_log`
(before remove) so the seed section still shows why seeding died. Status
polling keeps a short `last_error_detail` (`exit=7`, `timeout`) — not the
log blob. Successful seeds do not keep seed output. Fixes for what the
logs show live in [Troubleshooting](troubleshooting.md).

## Deploy token setup

One-time per adopting repo (operator or lead dev with admin token).
Canonical recipe: [Adopting a repo](adopting-a-repo.md#deploy-token-setup).

```bash
export SPROUT_URL=https://sprout.example.com
export SPROUT_TOKEN=<admin-token>
sprout admin token create \
  --scope deploy \
  --repo "https://github.com/org/repo"
```

Add the returned token to the repo's `SPROUT_TOKEN` secret. Never invent,
echo, or commit a token value.

## `db` (ephemeral local databases)

Create short-lived Postgres databases on the shared local server for tests or
experiments **without** talking to the gateway:

```bash
sprout db create [--name <key>] [--ttl <duration>] [--env-file <path>] [--rename LOGICAL=NAME]
sprout db drop <name>
sprout db list
sprout db gc [--dry-run]
```

Admin DSN resolution (every subcommand accepts `--admin-url`): `--admin-url`
flag → `SPROUT_DB_ADMIN_URL` → `SPROUT_WORKTREE_ADMIN_URL`. When none is set the
command fails naming all three.

The admin role needs `CREATEDB` and `CREATEROLE` for `worktree-db` and `db`
commands. `db create` also sets a database parameter (`sprout.expires_at`), so a
non-superuser admin also needs `GRANT SET ON PARAMETER sprout.expires_at TO <admin>`
(Postgres 17+) or must be a superuser; otherwise `db create` fails with
`permission denied to set parameter "sprout.expires_at"`.

| Command / flag | Purpose |
|---|---|
| `create` | Provision a DB + LOGIN role named `sprout_tmp_<key>` (same key grammar as worktree keys; hyphens → underscores). Names that would collide with a preview database (`sprout_<slug>_pr<id>`, e.g. `fix-pr12`) are rejected with the library's reason. `--name` omitted → generates `tmp-<hex>`. Re-creating an existing name keeps the database. Prints JSON: `name`, `object_name`, `database_url`, `host`, `port`, `password`, `expires_at`, and `env` (`DATABASE_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`). |
| `--ttl <duration>` | `create` expiry: `<n>m`, `<n>h`, or `<n>d` (default `24h`, max `365d`). Stored on the database via `ALTER DATABASE … SET sprout.expires_at = '<epoch seconds>'` and read from `pg_db_role_setting`; no extra table or service. |
| `--env-file <path>` | Merge connection vars into a file atomically (same behavior as `worktree-db`: creates if missing, preserves other keys, reuses an existing `PGPASSWORD` so re-create does not rotate live credentials). `--rename` renames logical env keys. |
| `drop <name>` | Drop the `sprout_tmp_*` or `sprout_wt_*` database `WITH (FORCE)` and its role. Cleans up a leftover role when the database is already gone; fails as unknown only when both are absent. Refuses names outside those prefixes; unknown names fail non-zero. Plain `<name>` resolves to `sprout_tmp_<key>`; worktree databases must be passed as their `object_name` (`sprout_wt_*`). |
| `list` | JSON list of `sprout_tmp_*` and `sprout_wt_*` databases: `name`, `object_name`, `expires_at` when set, `expired`. `name` is a display key and does not round-trip for worktree databases; use `object_name` with `drop`. |
| `gc [--dry-run]` | Drop expired `sprout_tmp_*` databases and their roles. Never selects `sprout_wt_*`, preview (`sprout_<slug>_pr<id>`) or system databases. Handles failures per database, continues, and exits non-zero with both dropped (`databases`) and `failed` entries. `--dry-run` prints the selection as JSON without dropping. |

## Worktree DB (local provisioner)

Provision an isolated DB + LOGIN role per worktree **without** talking to
the gateway (`sprout db` is the general temporary-database command; worktree
databases keep the `sprout_wt_*` prefix and are never garbage-collected).
Operator detail: [Operator deploy](operator-deploy.md#worktree-db-local-provisioner).

```bash
sprout worktree-db provision --slug <name> --env-file <path> --admin-url "$ADMIN_DSN"
sprout worktree-db drop --slug <name> --admin-url "$ADMIN_DSN"
```

| Flag | Purpose |
|---|---|
| `--slug <name>` | Worktree key: lowercase, `[^a-z0-9-]` → `-`, collapse runs, max 40 chars. Distinct from adopting-repo **slug**. Objects are named `sprout_wt_<key>` (hyphens → underscores). `drop` refuses any name outside the `sprout_wt_` prefix. |
| `--env-file <path>` | Connection vars file (created if missing; atomic temp+rename). When `PGPASSWORD` is already present, that password is reused so live connections are not rotated. Writes `DATABASE_URL` plus canonical `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` unless renamed. |
| `--admin-url <dsn>` | Admin DSN with `CREATEROLE` (or superuser). |
| `--rename LOGICAL=NAME` | Rename a logical key (`DATABASE_URL`, `PGHOST`, …). Repeatable. |

## Test coverage (maintainers)

Repo-relative paths for the contract above:

- Manifest parsing (all `.sprout.yaml` keys, including `preview.env`
  remap, `app_env` / `seed.env` grammar, services, health, `build`/`seed`
  blocks): `apps/cli/src/yaml.test.ts`
- Env value grammar (placeholders, `generate`, `required`):
  `apps/cli/src/app-env.test.ts`, `apps/cli/src/app-env-values.test.ts`
- CLI env layering (yaml + blob + files + flags):
  `apps/cli/src/commands/deploy-env.test.ts` (CLI side),
  `apps/server/src/http/deploy-env.test.ts` (gateway side)
- `sprout ci preview` (builds, seed content-hash + reuse gate, `--reseed`,
  service flags, seed env/args, tail, dotenv, health gate):
  `apps/cli/src/commands/ci-preview.test.ts`,
  `apps/cli/src/commands/seed-image.test.ts`
- `sprout ci` identity (both forges, detached/non-MR refusal):
  `apps/cli/src/commands/ci.test.ts`,
  `apps/cli/src/commands/ci-identity.test.ts`
- `teardown` / `reseed` / `logs`:
  `apps/cli/src/commands/ci-teardown-reseed-logs.test.ts`
- MR note wiring (best-effort, forge error body, no token leak):
  `apps/cli/src/commands/ci-note-wiring.test.ts`,
  `apps/cli/src/commands/forge-note.test.ts`
- Low-level `deploy` / services leave-clear-replace:
  `apps/cli/src/commands/deploy.test.ts`,
  `apps/cli/src/commands/deploy-service-images.test.ts` (service image placeholders),
  `apps/cli/src/services.test.ts` (CLI shape),
  `apps/server/src/app-deployment/services.test.ts` (gateway shape)
- Gateway connection env (remap replaces names, colliding adopter keys
  stripped): `apps/server/src/app-deployment/pg-env.test.ts`
- Preview mail (manifest `mail:` / `mail.from` parse):
  `apps/cli/src/yaml-mail.test.ts`, `packages/preview-env/src/mail.test.ts`
- Mail env assembly (canonical keys, remap, reservation, `mail: none`,
  `mail_not_configured`): `apps/server/src/app-deployment/mail-env.test.ts`,
  `apps/server/src/preview/runtime.mail.test.ts`,
  `apps/server/src/http/deploy-mail.test.ts`
- Mailbox / From presentation (MR note lines, settled deploy output):
  `apps/cli/src/commands/forge-note.test.ts`
- Send-and-read-back through Mailpit's API: `e2e/mail.test.ts`
- Substituted hostname on a live deploy: `e2e/lifecycle.test.ts`
- Component inputs / dotenv / `on_stop` wiring: `templates/preview.test.ts`

## See also

- [Getting started](getting-started.md) — first preview
- [Adopting a repo](adopting-a-repo.md) — manifest reference
- [CI integration](ci-integration.md) — both forges
- [Previews](previews.md) — lifecycle
- [Operator deploy](operator-deploy.md) — gateway stack
- [Troubleshooting](troubleshooting.md) — error catalogue
