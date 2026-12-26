---
paths:
  - "backend/src/tools/**"
  - "backend/src/mcp/**"
  - "backend/src/jobs/**"
  - "backend/src/services/chat/**"
  - "backend/src/services/llm/**"
  - "backend/src/services/pipeline/**"
  - "backend/src/services/loop/**"
  - "backend/src/domain/loop/**"
  - "backend/src/domain/attention.ts"
  - "backend/src/api/thread-runner.ts"
  - "backend/src/api/tool-executor.ts"
---

# Agent Architecture (tools, chat, model calls, jobs, the loop)

Standard for the hosted agent inside the API Worker. Layers and imports:
`backend-architecture.md`. It builds on the Design Principles in `CLAUDE.md`
(LLM vs deterministic split, One API every surface, where a rule ends and
judgment begins) and on `send-gate.md`.

## Approval

The loop and the API enforce the gate: a gated call is parked and runs only
through `claimPendingCall` (`services/chat/threads.ts`). A sentence in a
prompt enforces nothing.

- A gate is decided by what the call would do, not by the tool's name: a tool
  whose call can have an effect on the list in `CLAUDE.md` (One API, every
  surface) carries `confirm`.
- The card names the project or prospect, not a raw id, and is compared with
  a fresh one when approved.
- When the read behind a card fails, the card loses facts and the gate stays
  closed (`readApi`, `tools/registry.ts`).
- A tool that skips the card for the person's own request reads the prior
  state first, refuses to write if that read fails, and returns an undo.
- An unattended run refuses a tool because it can be gated, never because of
  the arguments of this call: a gate that opens for some arguments would let
  exactly those through. A tool it does not know counts as gated. The one
  thing it may start is a job on its own project, other than the `send` kind
  (`services/chat/unattended.ts`).

## Tools

A tool is a typed way to call the API.

- A tool holds no business rule: checks on its own arguments are fine, a rule
  about the data belongs in the API.
- `readOnly: true` is a promise that the tool writes nothing: the flag puts
  it on the read-only connection and lets calls run in parallel.
- Every string placed in a path is `encodeURIComponent`'d. An error answer
  carries the API's `detail`.

## Model calls

Model output never writes on its own: code stands between what the model said
and what is stored or sent.

- A stage in `services/pipeline/` (and `services/loop/propose.ts`) is a
  service: `(db, tenantId, env, projectId, …)` → `ServiceResult`. It never
  knows whether a Workflow step or a chat turn invoked it.
- Every LLM call goes through `services/llm` by op name, with a zod schema
  as the response constraint (`callLlmJson`, `callLlmPagesJson`;
  `callLlmToolLoop` when the model pursues a goal with tools and the schema
  is its final answer; search grounding answers text through
  `callLlmGroundedText`, and `callLlmFollowUpJson` continues from it). The
  op's model, tier, timeout and token budget live in `services/llm/routes.ts`,
  never at the call site.
- The response schema is loose; a pure, tested function narrows it to the
  domain type. Whatever the prompt told the model to respect, code checks
  after the call. A fact the model states about a page counts only when that
  page is in the retrieval record: an empty `retrievedUrls` means nothing was
  read.
- Untrusted text (a page, a reply, anything a recipient wrote) is fenced,
  declared data, and has the delimiter defanged (`services/llm/pages.ts`).
- An entry point that can make a paid call opens `withPaidCallScope`
  (`services/paid-calls.ts`); the rate or quota slot is taken before the call.
- A catch takes `LlmError` only and rethrows the rest: a bug must not read as
  a model failure.
- A tuning constant carries its measurement: the issue, the date, the figures.

## Jobs

Workflows reruns any step from its start (engine restart, timeout) and may
not stop the old run first. Every step is safe to rerun, and a rerun redoes
at most one unit: one paid call or one prospect.

- `jobs/` wraps stages in `step.do`: all side effects inside a step, step
  results serializable, one step per prospect where sends happen
  (`step.sleep` spaces them). A stage declares its units through `Checkpoint`
  (`services/pipeline/context.ts`), and `jobs/` makes each one a step.
  Code between steps reruns on every replay, so progress writes go inside
  the step.
- A write is made idempotent by a DB guard, never by turning retries off. An
  outreach row a job writes (send reservation, skip, draft) is claimed with
  `claimForJob` in the transaction of the write, and a rerun reports the row
  found by `lastTouchSince`; other writes rely on their own guard
  (`batchRegister`'s dedup, `sendDraft`'s status-conditioned update).
- A step result holds ids, counts, decisions and paid model output, never a
  copy of a record: results are capped at 1 MiB and replayed as they were, so
  the step that needs a record reads it.
- The job path has no request transaction. A DB-only step body runs inside
  `tenantTx`; a stage that interleaves model calls with writes wraps each
  mutating service call in its own `runWithRls`, never the model call.
  `strategy-draft.ts` is request-served and must not: its caller's
  transaction is already open.
- A send step checks for cancel inside the step. Step names are built from
  ids and round numbers, so a rerun asks for the same step.

## The loop

- The policy has one writer, `services/loop/change.ts`: every change lands
  with its `policy_changes` log row. A change written against a state it read
  applies only if that state still holds under the lock (`lockTarget`).
- What Ace would loosen, widen or reframe becomes a proposal
  (`services/loop/proposals.ts`); an agent never applies or stops one.

## Callers and the chat runtime

- `Variables.caller` is `'browser' | 'agent'`. An MCP token, or the chat's
  in-process dispatch (marked with the per-isolate token in
  `api/internal-dispatch.ts`, which no outside client can present), is an
  agent and only ever loses privileges: approved playbooks only, workspace
  identity refused.
- `Variables.origin` (`ui | mcp | chat | cron`) is the jobs ledger's
  `started_by`. It also gates the guarded project settings
  (`domain/project-settings.ts`): the chat sets them behind its approval
  card, MCP and unattended runs are refused.
- Chat turns run in `api/thread-runner.ts`, one Durable Object per thread: it
  takes a turn whenever the thread holds something unanswered, an approval
  comes in or a schedule runs, one at a time. Its routes run outside `rlsMiddleware` so a
  message commits before the runner is woken; the agent's tool calls re-enter
  the app through the injected dispatch and the normal auth and RLS stack.
