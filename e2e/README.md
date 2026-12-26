# LeadAce local E2E harness

Run `/leadace` and other plugin skills directly with the host `claude` CLI
against a **local** LeadAce stack — local Supabase, local API/MCP Workers,
local frontend. The harness keeps its Claude state isolated under
`e2e/.claude-state/` so the developer's host-side `~/.claude` is left
alone, but everything else (Node, Python, the `claude` binary) runs on the
host.

## Strategy

- **Local stack on the host.** Supabase (Postgres + Auth) runs via the
  Supabase CLI; the API and MCP Workers run via `wrangler dev`; the
  frontend runs via `vite`.
- **Claude on the host with an isolated config dir.** `CLAUDE_CONFIG_DIR`
  points at `e2e/.claude-state/`, a gitignored directory the harness
  scripts create. Subscription login state and the LeadAce MCP refresh
  token persist there across runs, and your usual host-side Claude state
  is untouched.
- **Staged plugin with a localhost-pinned `.mcp.json`.** Every script
  rsyncs `plugin/` into `e2e/.plugin-staging/` (gitignored) and overwrites
  the staged `.mcp.json` to point at `http://localhost:8788/mcp`.
  `plugin/.mcp.json` holds the production URL as a literal (plugin loaders
  only substitute `${user_config.KEY}`, never shell env vars), so the
  harness writes its own. `LEADACE_MCP_URL=...` is a harness-only override
  read at staging-build time.
- **Real Google OAuth, real Supabase Auth.** No backdoor or mock auth
  paths in the production code. The cost is a one-time setup of a Google
  Cloud OAuth client; the win is that what the harness exercises and what
  a self-host install exercises are the same code path.

The previous Docker-based harness was abandoned because Claude Code's MCP
OAuth callback server binds to `127.0.0.1` only, which Docker's loopback
publish (`127.0.0.1:HOSTPORT:CONTAINERPORT`) cannot reach without a socat
sidecar. The host-direct flow makes the callback land where the host
browser already expects it.

## What this catches

- Skill loading (frontmatter, `allowed-tools`, reference links valid)
- Skill chain orchestration (`/leadace <URL>` correctly delegates
  onboarding → strategy → daily-cycle)
- MCP tool wiring (every tool the skill calls exists, has the expected
  schema, and the backend accepts the payload)
- The OAuth-2.1 dance between Claude Code, the MCP Worker, and Supabase
  Auth, against the same code paths a self-host install runs

## What this does NOT catch (yet — Phase 2 scope)

- Daily-cycle and reply-detection scenarios (the recipient redirect below
  is the building block; the scripts that drive those flows haven't
  landed yet)
- Headless browser side effects (`claude-in-chrome`)
- What the billing code writes once Stripe answers (subscription events,
  Checkout, plan changes, auto top-up) without a Stripe test-mode key:
  `regression-cloud-stripe-testmode.sh` covers it and skips when
  `STRIPE_SECRET_KEY` is not a test key, like the real-Gmail send leg

Plan-tier quota enforcement and the data-driven half of Stripe webhook
handling **are** covered now — by the cloud-edition cluster, which runs
against a second worker booted with `LEADACE_EDITION=cloud` (see "Cloud-edition
regression cluster" below). On the default self-hosted worker every tenant
resolves to `unlimited`, so those caps never bind there.

Several curl-only regressions cover the server contracts the plugin depends
on, need no Claude session, and run fast:

- `regression-outbound.sh` — `send-and-record`: compliance gate, draft mode,
  country guardrail, and the real-Gmail send happy path (redirected to
  `E2E_RECIPIENT_OVERRIDE`).
- `regression-build-list-dedup.sh` — the 0.5.91 dedup flow.
- `regression-skip-reachable.sh` — `skip_prospect` ('skipped' audit row) and
  the `listReachable` candidate-stage country filter.
- `regression-unsubscribe.sh` — the public unsubscribe-token route family
  (GET info / POST one-click DNC / idempotent re-POST / with-reason). Tokens
  minted by `sign-unsubscribe-token.sh` (HMAC mirror of the backend).
- `regression-import-dnc.sh` — the CSV import one-way do-not-contact ratchet
  (existing-DNC re-import is skipped; overwrite never clears an opt-out).
- `regression-record-outreach.sh` — the `POST /api/outreach` record path (REST-only, e2e fixture): status
  `sent` re-runs the compliance/DNC/country gates + contacted flip;
  `pending_review`/`failed` branches.
- `regression-update-outreach-status.sh` — `update_outreach_status` confirm step:
  `pre_send`→`sent` (contacts) / →`failed` (defers); non-`pre_send` → 404; one-shot
  guard; zValidator 400s.
- `regression-record-with-inquiry.sh` — `record_outreach_with_inquiry` footer
  persistence by mode (draft bakes the `/q/<shortId>` footer into the row; send
  keeps `body==input` verbatim) + send-mode DNC/country gates.
- `regression-funnel-drilldown.sh` — dashboard funnel KPIs pinned to the
  `/outreach/recent?stage=&period=` drill-down filter: per-stage distinct
  prospects agree across both endpoints, period window, log-vs-prospect unit,
  `inquiryOutcome` on list rows, 400 on invalid stage/period.
- `regression-draft-send.sh` — `sendDraft`/`markDraftSent` preconditions +
  re-applied compliance/country at send time; `markDraftSent` happy path (no
  Gmail); `sendDraft` Gmail leg gated on `sending_identities` + override.
- `regression-answers.sh` — the answer Ace drafts to a waiting reply: saving
  sends nothing and keeps Ace's draft as written; a `{placeholder}`, an
  answered reply or a do-not-contact prospect is not sent to; the send leg is
  gated on Gmail + override like `sendDraft`, and a sent answer keeps what
  went out and marks its reply answered.
- `regression-draft-reviews.sh` — `draft_reviews`: an edit keeps the agent's
  text once; a wrong-message discard returns the prospect, a wrong-prospect
  discard sets it `inactive`; a sent draft gets no discard record.
- `regression-inflight-reachable.sh` — `get_outbound_targets` in-flight exclusion
  (open `pending_review` / in-TTL `pre_send` dropped; aged-out `pre_send`
  re-included) — the daily-cycle double-send guard.
- `regression-prospect-update-channel.sh` — `PATCH /prospects/:id` post-merge
  contact-channel invariant (can't strip the last channel → 422) and the
  taken-channel conflict (another prospect's email → 409).
- `regression-targeting-attributes.sh` — closed-loop Phase A surface:
  `employee_band` INSERT-only bootstrap + explicit PATCH, row-level industry
  vocabulary enforcement on both write paths, and the three observation axes
  (coarse fold / band / country precedence, mature sends only).
- `regression-targeting-score.sh` — closed-loop Phase B surface: lever tick
  computes targeting lifts and materializes `ordering_score`; measured-first
  `get_outbound_targets` ordering (score x priority multiplier; a recycle
  re-approach loses the tie to a first touch of equal fit) and the
  exploration share (random slots, no duplicates).
- `regression-proposals.sh` — what Ace hands the person to decide: reach-setting
  changes logged with what changed; one pending loosening per project; stop and
  apply are Web UI only; the tick applies a loosening on its day, outdated once
  its setting changed; a means is proposed once and applied by its playbook; a
  widened Target rewrites the Target section on its day, outdated once the
  sales strategy changed.
- `regression-prospect-delete.sh` — data-maintenance delete surface:
  `delete-batch` skips DNC / outreach-history / multi-project rows with reasons
  and reports prospect-less orgs; org `delete-batch` refuses populated orgs;
  status→`new` rejected (409) on sent history, allowed on audit-only rows.
- `regression-rejection-cycle.sh` — rejection-cycle cap scoped per
  `(prospect,project)`; bounce / cap-reached `do_not_contact` flip.
- `regression-bounce-stats.sh` — bounce-rate signals: eval stats exclude
  bounces from `responses`, and both `discoveryStrategyResponseRate.bounceRate`
  and mailbox-health's trailing-30d rate use the threadable denominator
  (`message_id IS NOT NULL`).
- `regression-inquiry-unsubscribe.sh` — inquiry landing unsubscribe ratchet
  (chip-less first-tap + with-chip follow-up both set DNC on the same session).
- `regression-decision-maker-pointer.sh` — `decision_maker_pointer` derivation
  (no-create-when-DNC, email dedup fill-missing-only, self-ref skip, cross-tenant
  isolation + create-new).
- `regression-tenant-isolation.sh` — cross-tenant RLS isolation with a real second
  tenant (read + write + pooled reset + WITH CHECK backstop + account-deletion
  blast radius). Provisions tenant B via the GoTrue Admin API.
- `regression-caller-gates.sh` — the agent's authority envelope: MCP-token
  (aud=mcp) writes to tenant settings and to the UI-only project settings
  (outbound mode, sender identity, footer override, landing CTA/media) → 403;
  playbook approval gate (MCP save pending → MCP read 412 → browser approve →
  MCP read 200; browser save approved on write; slug allowlist; add-means
  proposal applied on approval).
- `regression-read-only.sh` — the read-only MCP connection: a token granted for
  `/mcp/read` (or `scope=read`) reads the API and is refused every write (403),
  is listed the read tools only, and stays read-only across a refresh; the
  `/mcp/read` endpoint lists the read tools whatever the token.
- `regression-db-disconnect.sh` — a DB connection cut in the middle of a query:
  the request answers with an error instead of waiting forever, and writes
  nothing.

Run all of them in sequence with `./e2e/regression-all.sh`. See the sections
below for what each asserts.

## Recipient redirect for real Gmail sends

Setting `E2E_RECIPIENT_OVERRIDE=<test-mailbox@example.com>` in
`backend/.dev.vars` makes every Gmail-send call rewrite `To:` / `Cc:` /
`Bcc:` to that single mailbox and stash the originals in an
`X-E2E-Original-To` header. With this set, harness scenarios that send
real Gmail (outbound, lead notifications, etc.) drive the production
send path end-to-end without ever touching real prospects. Unset is the
production default — a no-op, same code path the live worker takes.

Restart `wrangler dev` after editing `.dev.vars` so the new env propagates.

## Pre-requisites

- Claude Code CLI on `PATH` (`claude --version` works)
- An Anthropic subscription account (Claude Pro / Max / Team) for the
  Claude Code login
- Node.js 22.19+, the Supabase CLI, and the local stack running on the
  host (see [docs/self-host.md](../docs/self-host.md) → Local development)
- A Google Cloud OAuth client wired into local Supabase (one-time, see
  below). Same client you'd configure for any other self-host install
  — the harness adds no extra requirement.

## One-time setup

1. **Bring up the local stack** on the host (one terminal each, or use
   tmux / multiple panes):

   ```bash
   npx supabase start                      # Auth + Postgres
   cd backend && npm run dev:api           # → http://localhost:8787
   cd backend && npm run dev:mcp           # → http://localhost:8788
   cd frontend && npm run dev              # → http://localhost:5273
   ```

   Refer to [docs/self-host.md](../docs/self-host.md) for the full env
   setup (`.dev.vars`, `frontend/.env`, the seed SQL for
   `master_documents`).

2. **Configure the Google OAuth provider** for local Supabase Auth.
   This is the same setup any self-hoster needs and is documented in
   [docs/self-host.md → Local development](../docs/self-host.md#local-development);
   follow the Google OAuth subsection there. Persist the
   `SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID/SECRET` env vars (e.g. via
   `direnv` — `.envrc.example` at the repo root is the template) so
   future `npx supabase start` invocations pick them up without manual
   re-export.

3. **Initialize the harness** (subscription login + LeadAce MCP OAuth in
   one interactive Claude session, state persisted to the gitignored
   `e2e/.claude-state/`):

   ```bash
   ./e2e/setup.sh
   # Inside the resulting interactive Claude session:
   #   /login              # if not logged in yet — sign in via browser
   #   /leadace overview     # triggers the LeadAce MCP OAuth flow
   #     ★ Verify the printed URL is http://localhost:8788/authorize?...
   #       NOT https://mcp.leadace.ai/authorize?... — staging pins to local;
   #       seeing the production host means staging is broken.
   #     ... sign in with Google, click Allow ...
   #     ... browser → http://localhost:47291/callback?... → success ...
   #     /leadace overview continues and lists local projects (empty on a fresh DB).
   #   /exit
   ```

   After this, the subscription session and MCP refresh token are stored
   in the state dir; later `./e2e/run.sh` and `./e2e/smoke.sh` invocations
   skip the auth dance. Re-run `setup.sh` after a `wrangler dev` restart
   (in-memory KV is lost so MCP refresh tokens become invalid) — `/login`
   will be a no-op and only the MCP OAuth dance redoes.

## Running

### Preflight

Before running smoke, verify the local stack is up:

```bash
./e2e/preflight.sh
```

The script checks Supabase Auth, the API Worker, the MCP Worker, the
frontend, and that the `claude` CLI is on `PATH`. It exits non-zero on
any failure.

### Standard onboarding-chain smoke

```bash
./e2e/smoke.sh                       # default URL: https://example.com
./e2e/smoke.sh https://leadace.ai    # custom URL
SKIP_CLEANUP=1 ./e2e/smoke.sh        # keep the project for manual inspection
```

`smoke.sh` runs `/leadace <url>` headless with a prompt that pre-resolves
every interactive Q&A (`env_check` defaults to `unsure`, sender values are
placeholders, no outreach is sent). It parses the project id printed on
the last line of the result and runs `/delete-project <id>` to leave the
local tenant clean. JSON outputs go to `e2e/output/smoke-leadace-*.json`
and `smoke-cleanup-*.json`. Exit codes: `0` all good, `1` `/leadace`
failed, `2` couldn't parse project id, `3` cleanup failed.

### Build-list dedup regression (curl-only, no Claude)

```bash
./e2e/regression-build-list-dedup.sh
SKIP_CLEANUP=1 ./e2e/regression-build-list-dedup.sh
```

Curl-driven regression for the 0.5.91 dedup flow. Mints its own JWT via
`mint-jwt.sh` (HS256 against the local `SUPABASE_JWT_SECRET`), creates a
throwaway project, exercises:

- `POST /prospects/check-dedup` (the build-list Phase 1.5 pre-flight)
- `normalizeDomain` parity on both `prospectInputSchema` and
  `dedupCandidateSchema`
- All `DedupSkipReason` variants: `do_not_contact`, `email_duplicate`,
  `form_url_duplicate`, `already_in_project`, `duplicate_in_batch`
- `/prospects/check-dedup` ↔ `/prospects/batch` parity (the read-only
  pre-flight must agree with the actual write path on what's fresh)
- The 100-candidate cap (101 → 400)

Cleans up by deleting the test projects and dropping any tenant-scoped
prospects/organizations whose domain matches the run tag (`e2e-dedup-<ts>-`)
via direct psql against the local DB. Doesn't burn Anthropic budget — no
Claude session involved.

### Outbound regression (curl-only, no Claude)

```bash
./e2e/regression-outbound.sh
SKIP_CLEANUP=1 ./e2e/regression-outbound.sh
```

Curl-driven regression for `POST /api/outreach/send-and-record` — the
endpoint every outbound channel funnels through. Snapshots the tenant's
current compliance settings, mints a JWT, creates a throwaway project,
and exercises:

- **Compliance gate** — clears `legal_name` / `physical_address` /
  `default_sender_country`, asserts the call returns 412 with all three
  field names in the `missing[]` extra.
- **Draft happy path** — sets `outboundMode='draft'`, posts a send, asserts
  201 with `mode='drafted'`, the `outreach_logs` row lands as
  `pending_review`, and `/api/projects/:id/drafts` surfaces it.
- **Country guardrail** — flips to send mode, posts for a `country='GB'`
  prospect, asserts 422 `Recipient country GB is not supported` *before*
  any optimistic INSERT (no `outreach_logs` row allocated).
- **Gmail-dependent branch (one of two, depending on local state):**
  - When `sending_identities` has no Gmail row for the test tenant: posts a US
    prospect in send mode, asserts 412 `Gmail not connected` and that
    the rolled-back path leaves no `status='sent'` row behind.
  - When the tenant has Gmail connected AND `E2E_RECIPIENT_OVERRIDE` is
    set in `backend/.dev.vars`: real-send happy path. Asserts the
    response shape (`mode='sent'`, message/thread ids), the
    `outreach_logs` row stamped `status='sent'`, and the
    `project_prospects` row flipped to `contacted`. The recipient
    override forces the wire-level `To:` to the test mailbox so this
    never reaches a real prospect.

The script never deletes `sending_identities` — your Gmail connection
survives every run, and the no-Gmail branch only fires when the row was
already absent. To cover both branches, run once before connecting
Gmail and again after.

Tenant compliance fields are restored from the snapshot on exit (`trap
EXIT`); the local stack returns to whatever state it was in before the
run. `SKIP_CLEANUP=1` skips both the project delete and the tenant
restore — useful when an assertion fails and you want to inspect the
DB.

The real-send branch only asserts the API + DB stamps; it does not
verify the test mailbox actually received the email. Check that
manually if you want end-to-end confirmation. See "Recipient redirect
for real Gmail sends" above for how the override works.

### Skip / reachable regression (curl-only, no Claude)

```bash
./e2e/regression-skip-reachable.sh
SKIP_CLEANUP=1 ./e2e/regression-skip-reachable.sh
```

Curl-driven regression for the two server behaviors the single-source plugin
refactor leans on. Mints a JWT, creates a throwaway project, seeds US/CA/JP/GB
plus a country-less prospect, and exercises:

- **Candidate-stage country filter** — `GET /projects/:id/prospects/reachable`
  admits US/CA/JP and the NULL-country prospect (warn-and-allow) and excludes
  GB. Mirrors `isAllowedSendCountry` at the candidate stage, so the skill never
  pre-filters by country or fabricates a skip for an unsupported one.
- **skip_prospect** — `POST /outreach/skip` writes a `status='skipped'` audit
  row with the structured `skip_reason`, `error_message` NULL, consumes no
  quota, leaves the prospect un-`contacted`, and defers re-eligibility so it
  drops out of the candidate pool. All three reasons (`bad_timing`,
  `no_fresh_material`, `other`) are asserted.

Cleans up the test project and its tenant-scoped rows on exit; never touches
tenant settings or `sending_identities`.

### Run all curl regressions at once

```bash
./e2e/regression-all.sh
SKIP_CLEANUP=1 ./e2e/regression-all.sh
```

Sequences the self-hosted curl-only suites above and prints an aggregate
pass/fail, exiting non-zero if any suite fails. The cloud-edition cluster
(below) is NOT included — it needs the separate `LEADACE_EDITION=cloud` worker.
The onboarding-chain smoke (`smoke.sh`) is not included either — it needs the
Claude CLI and a live MCP grant; run it separately.

### Adding or changing a suite

CI runs no e2e suite, so a stale one stays unnoticed until someone runs it.

- A new suite is registered in `regression-all.sh` or
  `regression-cloud-all.sh` and described here, in the same PR.
- It follows the shared skeleton: a header with what it covers,
  `set -uo pipefail` without `-e`, a health check first, a `RUN_TAG`, cleanup
  in a trap that honours `SKIP_CLEANUP`, PASS and FAIL counts, exit 0, 1 for
  failed setup, 2 for a failed assertion.
- It asserts the HTTP status and the rows that resulted, including that a
  refused write wrote nothing.
- It leaves the developer's tenant as it found it: its rows are tagged and
  any tenant setting it changes is put back.
- Fixtures are made up: `example.*` domains, no real recipient.
- A PR that changes a constant or an error string updates every suite that
  asserts it (search `e2e/` for the value); one that changes a token or
  signature format updates the signer that mirrors it (`e2e/sign-*.sh`,
  `e2e/mint-jwt.sh`).

### Cloud-edition regression cluster (quota / plan limits / Stripe webhook)

The suites above run against the default dev worker (`:8787`), which is the
`self-hosted` edition — `getTenantPlan` short-circuits every tenant to
`unlimited`, so plan-tier caps and the Stripe webhook never fire there. The
cloud-edition cluster covers exactly those paths by running against a **second**
API Worker booted with `LEADACE_EDITION=cloud`:

```bash
# Terminal 1 — leave running (foreground, like npm run dev:api):
./e2e/cloud-edition-up.sh            # API Worker on :8789, edition=cloud + Stripe test secrets

# Terminal 2:
./e2e/regression-cloud-all.sh        # runs the cloud suites
SKIP_CLEANUP=1 ./e2e/regression-cloud-all.sh
```

For `regression-cloud-stripe-testmode.sh`, export a Stripe **test-mode** key
in both terminals before starting the worker and the suites (it is never
printed; any other key is refused):

```bash
export STRIPE_SECRET_KEY="$(grep '^STRIPE_SECRET_KEY=' backend/.dev.vars | cut -d= -f2- | tr -d '"')"
```

`cloud-edition-up.sh` reuses the same local Postgres/Supabase from
`backend/.dev.vars`; only the edition flag and Stripe **test** secrets are
injected (via `wrangler dev --var`): a dummy key unless `STRIPE_SECRET_KEY` is
set. It does not disturb the `:8787` dev worker. The quota suite's "Stripe
cannot be read → 502" check needs the dummy key and is skipped otherwise.

Each suite provisions its **own throwaway tenant** (a fresh GoTrue user via the
Admin API → a fresh tenant with every counter at 0), seeds its plan and counters
(`tenant_plans` / `outreach_logs` / `prospects` / `inquiry_*` via psql), asserts,
then deletes the tenant (`DELETE FROM tenants` cascades all its rows) — so the
suites are deterministic, don't interfere, and leave no residue in your real
tenant. Shared helpers live in `e2e/lib-cloud.sh`.

- `regression-cloud-quota.sh` — prospect quota binding end-to-end: the free
  lifetime allowance (50 prospects: a first touch → 403 with the lifetime
  message and NO `pre_send` row allocated, `POST /api/outreach` (status=sent)
  → 403, a follow-up to a contacted prospect → 200, `reachable` narrows to
  contacted prospects with the message), the project's attention naming the
  spent allowance (the found one only once no first touch is left), a
  follow-up never counting, an
  in-flight `pre_send` row counting as a first touch, the starter period
  allowance (100) anchored at `current_period_start`, and prepaid credits
  (`credit_ledger`) lifting the refusal: each first touch past the allowance
  debits $0.40 once per prospect, a balance below the unit price refuses again
  (auto top-up on or not — the balance never goes negative), enabling auto
  top-up needs a Stripe customer, and `/me/credits/*` is 403 on free.
- `regression-cloud-limits.sh` — `maxProjects` (free=1, pro=5 → 403 at the cap,
  N+1 allowed after delete) and the `maxProspects` 500 budget (mid-batch
  truncation to remaining budget with `plan_limit` skips; full 403 at budget 0;
  count is over the `prospects` table, so a no-`projectId` batch still counts).
- `regression-cloud-stripe-webhook.sh` — signature verification (missing → 400,
  bad → 401, stale ts → 401, valid-but-unknown-customer → 200 no-op);
  `customer.subscription.updated` / `.deleted` re-read the subscription from
  Stripe, so with the harness's dummy key they answer 500 (Stripe redelivers)
  and leave the row untouched; the `unlimited`-tier protection refuses both; a
  credit-pack Checkout (`checkout.session.completed` mode=payment /
  `async_payment_succeeded`) credits `credit_ledger` once per session; and an
  auto top-up invoice (`invoice.paid` / `invoice.payment_failed` with LeadAce
  metadata) credits the ledger / switches auto top-up off only for the invoice
  in flight. Events are HMAC-signed locally by `sign-stripe-event.sh`. What the
  subscription events and the subscription `checkout.session.completed` write,
  and the top-up's invoice creation, need a real Stripe answer: the next suite.
- `regression-cloud-stripe-testmode.sh` — Stripe test mode. It makes real
  test-mode objects through the Stripe API, then posts a signed event that only
  names the customer (the webhook reads Stripe back, so no `stripe listen`).
  Checkout: unknown and non-plan prices → 400, the first Checkout stores the
  customer and uses it, a second one expires the first, a live or incomplete
  subscription → 409, a stored customer Stripe lacks → 502. The mirror: an
  active subscription's plan, id and period; an incomplete one → free with the
  id held (`subscription_unpaid`, portal offered, auto top-up untouched); a
  cancel → free, id cleared, auto top-up off; two live ones (the newer active,
  an active over a newer incomplete); a stale event for a canceled one; a
  subscription `checkout.session.completed` linking a tenant with no customer;
  a price without plan metadata → 500, row untouched; the tenant's lock held
  elsewhere → 500 after `lock_timeout`, then the redelivery writes. Plan
  changes: an upgrade starts a new period now; a declined card changes nothing;
  a downgrade schedules the switch at the period end; an upgrade while it is
  scheduled → 409 until it is dropped; a half-made schedule is released by the
  upgrade; a stale confirmation or the same plan → 409. Auto top-up: a debit
  past the threshold pays and credits an invoice; a declined card switches it
  off; a wanted fresh draft is left, an unwanted one deleted; an unwanted open
  invoice voided; a missing invoice id cleared; a paid one credited once; an
  ended subscription voids an open top-up invoice. It deletes the customer it
  made and archives its throwaway price. About two minutes.
- `regression-cloud-inquiry-quota.sh` — the free-tier inquiry-chat lifetime cap
  (25 turns) returning 403 before the OpenAI call (so no LLM round-trip / cost),
  plus the per-session hard-cap (5) precedence and the revoked-token 404 gate.
- `regression-cloud-chat-quota.sh` — the hosted chat's free lifetime allowance
  (60 person messages, counted in `chat_rate_windows`): message 60 → 201,
  message 61 → 403 with the limit sentence and nothing written (the thread's
  waiting approval card stays), approving that card still runs the call and
  spends nothing, and `/me/plan` reports the count. On Starter past 150,
  prepaid credits pay $0.20 for a message and a balance below that refuses
  it. The accepted messages and the approval each take a short real model
  turn.

The `:8789` worker's `STRIPE_WEBHOOK_SECRET` must match what
`regression-cloud-stripe-webhook.sh` signs with (both default to
`whsec_e2e_test_secret`). If `wrangler dev`'s in-memory state is reset, just
restart `cloud-edition-up.sh` — the suites re-provision their own tenants each
run.

### Triggering Cloudflare cron jobs

`wrangler dev` does not fire scheduled triggers automatically. `npm run
dev:api` starts the API Worker with `--test-scheduled`, which exposes a
`/__scheduled` endpoint that fires the `scheduled` handler on demand:

```bash
./e2e/trigger-cron.sh                  # fires the daily verifier balance watch (0 3 * * *)
./e2e/trigger-cron.sh "0 * * * *"      # hourly server-side reply poll (reply-ingest)
./e2e/trigger-cron.sh "*/5 * * * *"    # custom cron spec
curl 'http://localhost:8787/__scheduled?cron=0+3+*+*+*'   # raw equivalent
```

Watch the API Worker terminal for the matching `[scheduled] …` log line
(`verifier balance` for `0 3 * * *`, `reply-ingest …` for `0 * * * *`). The
handler runs against the local DB only.

Only reply-ingest's `gmail_oauth` arm works locally — the `smtp_imap` arm (IMAP
over `connect()`) fails in `wrangler dev` with `cannot connect to the specified
address`, so verify IMAP reply polling in a deployed env.

### Arbitrary scenarios

```bash
./e2e/run.sh "<claude prompt>"
```

`MAX_BUDGET_USD` overrides the `--max-budget-usd` cap (default `1.50`).

The wrapper passes:

- `--plugin-dir $REPO_ROOT/e2e/.plugin-staging` — load the LeadAce plugin
  from the staged copy (refreshed on every run via rsync, with
  `.mcp.json` rewritten to point at the local MCP Worker). Coexists fine
  with a marketplace-installed copy in your normal `~/.claude/`.
- `--add-dir $REPO_ROOT` — allow tool access to the repo
- `--settings $REPO_ROOT/e2e/settings.json` — minimal allowlist for
  `mcp__plugin_leadace_leadace__*` and shell utilities
- `--setting-sources user` — ignore the project-level `.claude/settings.json`
  so the harness is isolated
- `--permission-mode dontAsk` — respect the allowlist; deny everything
  else without prompting
- `--max-budget-usd $MAX_BUDGET_USD` — cap per run (this is an
  API-equivalent figure, not a real charge when logged in via subscription)
- `--output-format json` — structured output for assertions
- `--no-session-persistence` — clean run, no session pollution

Output JSON is emitted to stdout. Capture it with
`> e2e/output/run-$(date +%s).json` to inspect later.

### A note on cost

`total_cost_usd` in the JSON output is the API-equivalent value calculated
from token usage, *not* a charge. When logged in via a Claude subscription
(Pro/Max/Team), running `claude` consumes the subscription's rate quota
and is not billed per token. The harness explicitly relies on subscription
auth (no `ANTHROPIC_API_KEY` is exported) so `total_cost_usd` reads as
informational only.

## UI scenarios (screens that need a particular account state)

Some screens never show up in a developer's own local workspace: the
sign-in page (you are already signed in), the first chat of a workspace
with no project, a tool call waiting for approval, a dashboard with a
month of outreach behind it, the billing screens (self-host hides them),
account deletion, and the `/q` page a recipient sees.
`frontend/scripts/ui-scenarios.mjs` seeds that state and opens it. A scenario
asserts text its screen shows (`expect`), so a change to that text, seeded or
the app's own, updates the script.

```bash
cd frontend
npm run ui -- list                            # what exists
npm run ui -- open approval                   # headed Chrome, signed in; stays open
npm run ui -- shot                            # every scenario, light + dark
npm run ui -- shot plans-credits --theme dark --keep
```

Screenshots land in `e2e/output/ui/<scenario>--<page>--<theme>.png` — the
attachments a UI pull request needs.

Each scenario provisions its own GoTrue user and tenant, seeds only that
tenant (the API for anything the app itself can do, psql for state the app
cannot reach — a pending approval, a credit balance), and deletes both on
exit. `--keep` leaves them in place to poke at.

Sign-in is Google-only and email logins are disabled, so there is no
password to type: an admin-minted magic link is verified into a real
session and `@supabase/ssr` writes it into the browser as the cookie the
app reads. The app keeps no mock auth path.

`shot` is also an assertion: the page must answer with a status below 400
and carry the text (or selector) the scenario seeded it with, so a fixture
that drifts from the app fails loudly. Exit status: `0` all good, `1` a
setup or stack failure, `2` a page did not render its state. Console
errors are printed but do not fail the run.

Prerequisites: the local stack (`make dev`), a `psql` client on `PATH` (the
scenarios seed state the app itself cannot reach, and `make dev` runs
Postgres in Docker without installing a client), and Google Chrome —
Playwright drives the installed browser, so there is no separate download.
`inquiry` also needs `E2E_RECIPIENT_OVERRIDE` set in `backend/.dev.vars`:
an inquiry link is an opt-out link, and the send path refuses to build one
from a host that is not public https, which `localhost` never is. The
`plans-*` scenarios boot their own cloud-edition API worker (`:8789`) and
frontend (`:5274`), because billing UI only exists in the cloud edition,
and stop them again on exit. That second dev server shares the project's
`.svelte-kit` directory with the everyday one; what it generates there is
identical, but the running server may reload once while it starts.

When reading a screenshot: the cookie notice is dismissed up front (it
covers the bottom of every page and belongs to no screen in particular),
and `/q` pins its own light/dark from project settings, so both of its
shots are meant to look the same.

Not covered: Stripe Checkout, the customer portal and the plan-change
cards. All three need a live Stripe test-mode subscription (their API side
is `regression-cloud-stripe-testmode.sh`). That is also the
one way `plans-credits` differs from a real Starter workspace: its fixture
carries no subscription id, so `/me/subscription` answers 404 and the
plan-change cards are absent from the screenshot rather than merely
unexercised.

### Recording a flow

```bash
npm run ui -- record approval /abs/path/edit-a-draft.mjs   # → e2e/output/recordings/edit-a-draft.mp4
```

The scenario seeds the account; a steps file written for that one recording
drives it in the real UI, against the real model and jobs:

```js
// Optional: seed more, or open another of the scenario's pages. Runs before
// the browser opens; returns the path to open (default: the first page).
// s: { persona, api, psql, q, pages } — api('POST', '/api/...', body)
// calls as the account; pages maps page names to paths.
export async function start(s) {
  return s.pages['send-drafts'];
}

export default async function (r) {
  await r.say('Caption at the top of the screen');
  await r.type('Typed into the chat and sent');
  // Waits for Ace; approves each card (unless the function says no) and saves
  // the sender identity form, until the thread goes quiet.
  await r.drive((title) => !/without review/i.test(title));
  // A click the viewer can follow: the pointer goes there first, and a ripple
  // marks the click. Anything Playwright does with its mouse is drawn too.
  await r.click(r.page.getByRole('button', { name: 'Save' }));
  // What the screen cannot show: green or red, from a value read just now.
  const rows = r.psql(`SELECT count(*) FROM ...`);
  await r.verdict(`Rows: ${rows}`, rows === '1');
  // Also: r.setFast(on) (play a wait fast), r.settle(maxMs) (the next card, form or
  // quiet, or 'timeout' after maxMs: an hour unless given), r.page (Playwright),
  // r.persona, r.api, r.psql, r.q, r.appUrl, r.apiUrl.
}
```

Stretches where only a job runs play fast in the mp4 and are marked ⏩.
`--headed` shows the browser. It also needs `ffmpeg` on `PATH` to encode,
and Playwright's own to capture (`npx playwright-core install ffmpeg` in
`frontend/`, once). Before deleting the account, every mode stops its jobs
and chat turns; one that will not stop keeps the account, and the run says
so.

## Claude Code cloud sessions (claude.ai/code)

The harness also runs inside a Claude Code cloud session, where the whole
stack lives on one Ubuntu VM (4 vCPU / 16 GB / 30 GB). Everything that needs
only curl, psql and the local stack works there, and so do headless
screenshots; everything that needs a person at a browser does not. This is
unrelated to the "cloud-edition" cluster above — that one is
`LEADACE_EDITION=cloud`, a property of the API Worker, not of where the session
runs.

| Runs in a cloud session | Doesn't |
| --- | --- |
| `npm run typecheck` / `npm test` (backend), `npm run check` / `npm test` (frontend) | `./e2e/setup.sh`, `./e2e/smoke.sh` — the MCP OAuth dance needs Google sign-in in a browser |
| `make dev` — Supabase, both Workers, the frontend | the real-Gmail leg of `regression-outbound.sh` — no connected `sending_identities` row |
| `./e2e/regression-all.sh` | attaching an image to a PR — GitHub's upload has no API, only its signed-in web page, and the session's GitHub proxy refuses to create a release |
| `./e2e/cloud-edition-up.sh` + `./e2e/regression-cloud-all.sh` | anything driving a real Google / Gmail / Stripe account |
| `npm run ui -- shot <scenario>` (frontend; `record` is untried), and a private artifact page that shows the shots | |
| skill `eval-gate`, when its dataset repository is attached to the session and network access is `Full` | |

### Configure the environment once

At [claude.ai/code](https://claude.ai/code), open the environment selector →
**Add cloud environment** (or the settings icon on an existing one):

- **Setup script**: the contents of [scripts/cloud-setup.sh](../scripts/cloud-setup.sh).
  It installs node 24 (the image ships 20/21/22) and the Supabase CLI, and
  pulls the Supabase images into the environment snapshot so later sessions
  boot without a multi-GB pull.
- **Network access**: `Custom`, with the default package-manager list included,
  plus `dns.google` — the deliverability check resolves MX records over
  DNS-over-HTTPS and nothing in the default list covers it. Gmail is already
  covered by `*.googleapis.com`. The send gate check needs `Full` instead: a
  replay fetches the pages its snapshot lacks from the sites themselves, and
  one the proxy refuses is recorded as unreadable.
- **Network secrets** (optional): the OpenAI key, for `api.openai.com`. A
  proxy outside the VM adds it to requests that leave through `HTTPS_PROXY`, so
  the key never enters the VM. `curl` leaves that way, and Node does with
  `NODE_USE_ENV_PROXY=1`.
- **Environment variables** (`.env` format, optional): `OPENAI_API_KEY`,
  `EMAILABLE_API_KEY`. The curl suites need neither; the hosted pipeline stages
  on the local stack need OpenAI from here, since the Workers do not get the
  network secret. Anyone who uses the environment can read these, so keep
  production keys out.

### Per session

The snapshot restores files, never processes, so each session starts with
nothing running and without `backend/.dev.vars` or `frontend/.env` — both are
gitignored, so they are never in the clone:

```bash
./scripts/cloud-bootstrap.sh                    # dockerd → Supabase → .dev.vars + frontend/.env → migrations → seed → dev tenant
nohup make dev >/tmp/leadace-dev.log 2>&1 &     # API :8787, MCP :8788, frontend :5273
for _ in $(seq 60); do curl -sf http://localhost:8787/health >/dev/null && break; sleep 2; done
./e2e/regression-all.sh
```

The wait matters: `make dev` migrates and seeds before it launches the Workers,
and the suites health-check once and give up. If the loop runs out, read
`/tmp/leadace-dev.log`.

`cloud-bootstrap.sh` refuses to run outside a cloud session — it writes
`backend/.dev.vars` and `frontend/.env`, which on a developer machine are
yours. It also sets `E2E_RECIPIENT_OVERRIDE` to a sink address, because
`APP_URL` is localhost in the VM and the send path refuses a non-public
opt-out link host without an override. The VM has no Gmail identity, so
nothing leaves it either way.

The dev user it provisions (`dev@leadace.test`, through the GoTrue Admin API)
exists so `mint-jwt.sh` has an `auth.users` row to sign for: the suites need a
tenant, and real sign-in is browser-only.

## Cleanup

```bash
# Wipe the harness state (forces re-running setup.sh on next run).
rm -rf e2e/.claude-state

# Wipe the staged plugin too (auto-rebuilt on next script invocation).
rm -rf e2e/.plugin-staging
```

For per-test cleanup, the smoke script already does it. For arbitrary
runs, delete the project that the run created via
`/delete-project <id>`. To reset the entire local DB (e.g. after a
schema change), run `npx supabase db reset` on the host.

## Known gaps

- **MCP OAuth refresh in dev mode.** The local MCP Worker uses the same
  30-day sliding refresh-token TTL as production, so the harness should
  rarely need re-authorizing. If `wrangler dev`'s in-memory KV is reset
  (Worker restart), refresh tokens are lost and you'll need to re-run
  `./e2e/setup.sh` (only the `/leadace overview` MCP OAuth step needs redoing —
  `/login` is a no-op once the subscription session is cached). This is
  a `wrangler dev` limitation, not a LeadAce limitation.
- **`MCP_OAUTH_CALLBACK_PORT` collision.** The harness pins the OAuth
  callback to `127.0.0.1:47291` so it's documentable. If something else
  on your host already binds that port, override it via
  `MCP_OAUTH_CALLBACK_PORT=<port> ./e2e/setup.sh`.
