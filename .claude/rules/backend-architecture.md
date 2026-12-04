---
paths:
  - "backend/**"
---

# Backend Architecture (LeadAce API Worker)

Standard for `backend/src/`. Read the reference implementation before adding
an endpoint: `routes/responses.ts`, `services/responses.ts`,
`domain/{prospect-status,rejection-feedback}.ts`. The hosted agent (tools,
chat, model calls, jobs, the learning loop) has its own standard:
`.claude/rules/agent-architecture.md`.

## Layers

```
routes/    HTTP adapter: bind URL → service, validate input, map result to HTTP
services/  Orchestration, DB I/O, external APIs (loop/, pipeline/, chat/: the hosted agent)
domain/    Branded types, state machines, pure rules. No I/O.
db/        drizzle schema, the single source of truth. No repository layer.
tools/     The agent tool surface shared by the MCP worker and the chat agent
jobs/      Cloudflare Workflow entrypoint and stage runners
mcp/       Thin pass-through to the API: response formatting only
```

| Layer | May import | Must not import |
|---|---|---|
| `routes/` | `services/`, `services/result` (types), `domain/ids`, `api/respond`, `api/zvalidator`, schema types/enums, hono, `tools/` (chat routes only) | `drizzle-orm`, `db/connection`, table objects, raw zod, `@hono/zod-validator` directly |
| `services/` | `db/connection`, `db/schema`, `drizzle-orm`, `domain/`, `auth/`, other services, zod | `routes/`, `mcp/`, `api/*`, `hono`, `tools/` |
| `domain/` | schema **types only**, zod, stdlib | drizzle, I/O, `services/`, `routes/`, `mcp/` |
| `middleware/` | `db/connection`, `db/schema`, `services/` | `routes/` |
| `tools/` | `domain/`, schema enums/types, zod, MCP SDK types, `mcp/version`, `services/` **types only** | `services/` runtime (tools reach the API only through `ToolCtx.callApi`), `db/`, `routes/` |
| `jobs/` | `services/`, `db/connection`, `db/rls`, `domain/`, `api/types` (types only), `cloudflare:workers` / `cloudflare:workflows` | `routes/`, `api/*` runtime, `hono` |

Enforced by review (no lint rule yet).

- **Routes** (5–15 lines each): every input goes through
  `zValidator('param'|'query'|'json', schema)`, with schemas from the service
  or `domain/ids`; then `c.get('db'|'tenantId'|'userId')`, and the result is
  mapped with `respondWithError(c, result)` / `c.json(value, status)`. No
  business logic, no direct `c.req.param/query/json()`.
- **Services**: `db` comes first (a `TenantRun` where the service spans
  transactions), `tenantId` next. Everything else a service depends on
  (`edition`, `origin`, `caller`, `userId`) is a parameter too: a service
  reads nothing from a request object and knows nothing of HTTP. It owns the
  Zod schemas of its inputs and re-exports them for the route, returns
  `ServiceResult<T>` (the exported type is the HTTP response shape), and
  throws only for programming or infrastructure errors.
- **Domain** is the spec in types: branded IDs, discriminated unions for
  state combinations, exhaustive state machines for status columns
  (`prospect-status.ts`), schema and rule together (`rejection-feedback.ts`).
  Pure helpers take clock and randomness as arguments. Move logic here when a
  `switch` on status passes two branches, a parser of `unknown` lives in a
  service, two callers check an optional field the same way, or a rule is
  duplicated across services. No module for a helper with one call site.
- `auth/` predates the layering; new service code goes under `services/`.

## Multi-tenancy and DB access

- Auth middleware resolves `userId → tenantId` as `postgres` (no RLS). RLS
  middleware wraps the rest of the request in a transaction with
  `SET LOCAL ROLE app_rls` and the tenant pinned. `auth.users` triggers create
  and delete the tenant with the account: the middleware never creates one,
  and account deletion deletes the `auth.users` row.
- Route handlers use `c.get('db')`. Raw `createDb()` is only for callers with
  no logged-in user: auth middleware, Stripe webhook, token routes
  (unsubscribe, inquiry). There the URL token or the signature IS the auth,
  and every write keys by the row or the tenant it resolved.
- RLS is the backstop, not the filter. On the request path, the read that
  proves ownership filters on the tenant or goes through `resolveProject`;
  a write after it may key by the id that read returned. A connection that
  serves every tenant with no such proof (cron, a Workflow step, `waitUntil`,
  `withDb`) puts the tenant predicate on every statement (`services/jobs.ts`).
- What an agent may not do (`caller`, `origin`) is refused inside the
  service, so every client that reaches the API meets it. A check that lives
  only in a tool's `surface` is not enough; one only in a route holds only
  where that route is the single way in (the chat's confirm).
- Secrets and recipients stay out of logs. A query that passes the
  encryption key or a plaintext secret goes through `secretQuery`
  (`db/errors.ts`): a failed query otherwise logs its parameters. A log line
  on a send path carries ids only, no recipient address and no message body.
- **Never call `db.transaction(...)` inside a request-served service**: the
  request is already one transaction, and postgres-js turns a nested one into
  a SAVEPOINT. The sanctioned form is `runWithRls` (`db/rls.ts`) on a raw
  connection. A caller that outlives its request (the thread runner, the job
  path) takes a connection per call and closes it (`withTenantConnection`),
  never holding one across a model or tool call. An email send commits its
  `pre_send` reservation before the provider call, so `sendAndRecord` /
  `sendDraft` take a `TenantRun` and their routes sit outside `rlsMiddleware`.
- A query or a count of a project's targets goes through
  `projectTargetExpr`: the hosted discovery registers every candidate it
  judged, and that predicate keeps out the ones the project does not work on
  (not qualified, or no contact channel).
- Raw `db.execute` bypasses drizzle's mappers: over the pooler numbers and
  timestamps can come back as strings. Use the typed builder; for SQL it
  cannot express, convert at the boundary and type the row honestly
  (`string | Date`).

## Validation and IDs

- Strict everywhere: a malformed query string is a 400 like a body. "Default
  when absent, 400 when malformed" is
  `z.coerce.number().int().min(1).max(500).default(100)`. A partial-update
  body is `.strict()`: an unknown key is a 400, not a silent no-op. Zod is
  v4: top-level `z.email()` / `z.url()` / `z.uuid()`.
- String-shaped opaque IDs are branded (`TenantId`, `ProjectId`, `ShortId` in
  `domain/ids.ts`), built through the id schema or `as<Id>()` at a boundary;
  a DB read re-asserts the brand only when the value leaves the function as
  an identifier. Number-shaped row PKs are deliberately not branded
  (composite `(entity_id, tenant_id)` FKs and RLS already keep tenants
  apart), but their input validation stays strict positive-int.
- A project-scoped endpoint accepts a project name or id: input parses to
  `ProjectRef`, and the service's first step is
  `resolveProject(db, tenantId, ref)`, which doubles as the existence guard.
  A `ProjectId` is a valid `ProjectRef`, never the reverse, so forgetting to
  resolve is a compile error.

## Service results

`ServiceResult<T>` is `{ ok: true, value }` or
`{ ok: false, code, error, detail?, extra? }`, built with `ok()` / `err()`
(`services/result.ts`) and mapped to HTTP only in `api/respond.ts`:
`INVALID_INPUT` 400, `FORBIDDEN` 403 (quota, policy), `NOT_FOUND` 404,
`CONFLICT` 409 (state mismatch on write), `PRECONDITION_FAILED` 412 (Gmail
not connected), `UNPROCESSABLE` 422 (semantically invalid: DNC, missing
channel), `INTERNAL_ERROR` 500, `BAD_GATEWAY` 502 (upstream rejected after we
reached it). A guard-only service returns `ServiceResult<undefined>`, so
callers write `if (!guard.ok) return guard`.

## State, effects and money

Two requests, a retry and a rerun step can all reach the same row at once.
These rules keep a state from breaking and an effect from happening twice.

### Check and write together

"If it is still X, write Y" is one statement, or happens under one lock. A
read followed by a write by id lets another request change the row in between.

- A status change is one `UPDATE … WHERE` the expected current status; zero
  rows back is CONFLICT or NOT_FOUND (`sendDraft`). The same conditional
  write picks the one winner among concurrent callers (`claimScheduleRun`).
- A cap checked by count-then-insert locks first: `FOR UPDATE` on the parent
  (`createSchedule`) or the tenant's advisory lock (`services/plan-limits.ts`).
- A read-modify-write reads with `SELECT … FOR UPDATE` in the caller's
  transaction (`markProspectContacted`). A partial update needs no read: set
  only the columns the caller sent (conditional spread, `updateSchedule`).
  When the write is an upsert, that spread is `onConflictDoUpdate.set` and
  the insert takes `patch ?? defaults`.
- Paths that lock both write `project_prospects` before `prospects`: one
  order, no deadlock.
- A batch delete repeats every guard inside the DELETE's WHERE and reports
  the rows that lost as skipped (`deleteProspects`).
- An invariant across fields that two concurrent partial updates could break
  is a DB CHECK (`chk_policy_changes_*`); the service's own check only words
  the error.

### An outside effect is claimed first, settled after

A send, a charge, any call that cannot be taken back runs in three steps:
commit a claim, call out, settle conditioned on that claim (`sendAndRecord`:
`reserveEmailSend`, then `deliverEmail`). A crash between steps leaves the
claim, so a retry finds it and does not act twice.

- An idempotent insert is `onConflictDoNothing` / `onConflictDoUpdate` on a
  unique key, branching on the returned row. Nothing catches a unique
  violation inside the request's transaction: Postgres has already aborted it.
- Work that must follow the request's commit goes through `afterCommit`
  (`api/middleware/rls.ts`), not a bare `waitUntil`, which also runs when the
  transaction rolls back.
- Best-effort work after the main action (a notification, a stat) is wrapped
  in try/catch with a log and never fails that action.
- An outside service that answered with an error maps to BAD_GATEWAY. Its
  payload is read with checks (`typeof`, `Array.isArray`), never a bare `as`.

### One effect, one gate

Every path that turns a row into a send runs the same guards: compliance,
do-not-contact, target, quota, mailbox cap, country, content, deliverability.
A path that skips one sends what the others refuse.

- Refusals that cost nothing run before a guard that costs money; the paid
  address check is the last guard before the reservation.
- What spends quota is the shared predicate (`livePreSend`,
  `services/plan-limits.ts`), never a new condition written beside it.

### Money

Amounts are integer cents. Every ledger write lives in `services/credits.ts`.
An entry is inserted through `creditLedgerEntry` with its unique reference, in
the transaction of the row that causes it: the reference makes a retry land
once, the shared transaction keeps a charge and its cause from parting. A
refund removes the entry under the tenant's lock (`refundContacted`).

## Measurement

Never measure an axis on the sends the ordering produced from that same axis:
the arm the ordering prefers is then compared against its own leftovers, and no
amount of data exposes the bias (#478). Measure such an axis on the lever's
random exploration slots only, or do not compute the metric at all.

## DB schema changes

Migrations are generated from `backend/src/db/schema.ts`
(`npm run db:generate`, then `npm run db:migrate`), and `schema.ts` and
`drizzle/` are committed together.

- A nullable column says what NULL means. Timestamps carry a time zone;
  jsonb carries `$type`. A new enum is one `as const` list, its type, and
  `pgEnum` built from that list; a list the domain also reads lives in
  `domain/`.
- A tenant-scoped table has `tenant_id NOT NULL` referencing tenants with
  ON DELETE CASCADE, and composite `(id, tenant_id)` foreign keys to its
  tenant-scoped parents. Its migration appends by hand
  `ENABLE ROW LEVEL SECURITY`, `CREATE POLICY tenant_isolation` and
  `GRANT SELECT, INSERT, UPDATE, DELETE ON <table> TO app_rls`
  (`drizzle/0126_answers.sql`): drizzle generates none of them.
- Hand-written SQL is those lines, a data fix the schema change needs, and a
  table rename `db:generate` crashes on (`db:generate -- --custom`, write the
  `RENAME`, fix the snapshot JSON, confirm `db:generate` shows no diff;
  precedent: 0062). Nothing else.
- **Never edit a migration file after it has been applied anywhere** (local
  included): generate a new one. An edited file drifts from the DB and breaks
  the drizzle hash ledger; recovery is manual SQL on prod.

## Testing

Vitest, co-located `src/**/<name>.test.ts`. What is tested is set in
`CLAUDE.md` § Testing; a unit test earns its place where a mistake has real
consequences (mis-send, quota bypass, dedup miss, wrong status, billing error,
token forgery), security predicates included. Each suite stays small:
representative, boundary, a failure case or two.

- Not tested either: service orchestration, trivial passthroughs, prompt
  assembly. No `vi.mock`: a test that needs one is testing I/O.
- Logic trapped in a DB-coupled service function: extract the pure core, to
  `domain/` when its types live there, otherwise as an exported helper in the
  same file (`selectOutreachQuota` in `services/plan-limits.ts`), and test
  that.
- A fix to pure logic, or to what the API or the database does, comes with a
  check that fails before the fix: a unit test or an `e2e/regression-*.sh`
  case.
- What a model decides is outside both suites: a change that shifts an LLM
  stage's decisions is run against the real model on a seeded local project
  before merge.
