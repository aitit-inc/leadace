---
paths:
  - "plugin/.claude-plugin/plugin.json"
  - "backend/src/tools/**"
  - "backend/drizzle/**"
  - "backend/scripts/backfill-*.ts"
---

# Releasing

## Version bump

The version lives in `plugin/.claude-plugin/plugin.json` and is raised by the
`release PR` workflow (Actions → release PR → Run workflow), never by a
feature PR. Input `version` is optional: blank is a z+1 patch bump (each part
can be two digits: 0.3.9 → 0.3.10); give one (`0.6.0`) for minor or major.

The workflow commits `chore: :bookmark: bump version to X.Y.Z` to `develop`
and opens the `develop → main` PR with a changelog since the last `v*` tag.
The bump commit triggers `check.yml`: verify its status on the PR head, then
merge with **Create a merge commit**, never squash or fast-forward: squashing
re-compresses commits already on `main`, and the next release sees them as
phantom conflicts. The Deploy Key the workflow pushes with: `docs/deploy.md`
§ Shipping.

## Branch flow

- Feature branches → `develop` are **squash** merges.
- After a `main` push, `merge-back.yml` merges `main` back into `develop`; if
  it reports a conflict, resolve and push `develop` by hand.
- `deploy.yml` (Workers, Pages, plugin marketplace, migrations) runs only on
  a `main` push. Pushes and PRs to `develop` run `check.yml` only.

## Deploy

- CI runs schema migrations only, never data backfills. A release that ships
  a one-time backfill script (`backend/scripts/backfill-*.ts`) names it and
  its command in the release PR body; run it (dry-run first) right after the
  deploy. Until then existing tenants sit on the migration's empty default.
- A backend change that breaks the running plugin (a dropped or renamed
  column, a removed MCP tool, a changed required argument) also breaks users
  who have not run `/plugin update`. Keep the old shape for one release
  cycle, then remove it.
- The running Worker needs the same care: `deploy.yml` applies migrations
  before it deploys the Workers, so the old Worker runs against the new
  schema for about 30 seconds, and a column it still reads being dropped
  returns 500 (0095 did). Split it across two releases: first the code that
  stops using the column, then the migration that drops it.

## OSS public mirror

`sync-public.yml` overwrites the public repo on every `main` push. It is
one-way: never edit public directly; an external PR is brought into this repo
first. When the user says they are about to release, remind them in one line
that what is on the allowlist becomes public.

## MIN_PLUGIN_VERSION

`backend/src/tools/registry.ts` defines `MIN_PLUGIN_VERSION`; the `/leadace`
skill compares it with `plugin.json` and aborts with a `/plugin update`
message when the plugin is older.

- Raise it to the just-released plugin version only when the backend now
  needs plugin behaviour the old plugin lacks: a removed MCP tool the plugin
  still calls, a renamed or removed required field, a changed response shape
  the plugin parses, a dropped compatibility shim. Not for additive changes.
  A PR that raises it says why and to which version.
- `develop` may carry a MIN above `plugin.json` until the release bump
  catches up. `main` never may: `/plugin update` would fetch a plugin that
  still fails the gate. The `plugin version >= MIN_PLUGIN_VERSION` job in
  `check.yml` enforces this on `main`; running `release PR` with a blank
  version satisfies it.
