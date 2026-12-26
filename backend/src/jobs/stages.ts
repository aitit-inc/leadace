// Runs one job kind as Workflow steps. A step is the unit that retries and
// survives hibernation, so every side effect lives inside one; what a step
// returns is what a replay sees.
import type { WorkflowStep } from 'cloudflare:workers'
import { NonRetryableError } from 'cloudflare:workflows'
import type { Env } from '../api/types'
import { withDb, type Db, type DbScope } from '../db/connection'
import { withTenantConnection } from '../db/rls'
import { judgeOrder, nextDiscoverPass, nextJudgeWave, type ReachArm } from '../domain/cycle-plan'
import type { ProjectId, TenantId } from '../domain/ids'
import { personWaitsOn, type DiscoverCandidate, type JobLogEntry, type JobParamsOf, type JobResult } from '../domain/jobs'
import type { ServiceResult } from '../services/result'
import { appendJobLog, loadJobForRun, writeJobProgress, type LoadedJob } from '../services/jobs'
import { kickAutoTopUp } from '../services/credits'
import { discoveryPausedReason, getRemainingProspectQuota } from '../services/plan-limits'
import { rewriteSearchMap, runDiscover } from '../services/pipeline/discover'
import { runEnrich } from '../services/pipeline/enrich'
import { draftLogEntry, draftOne, loadDraftBatch, refillDrawSize, summarizeDraftOutcomes, type DraftOutcome } from '../services/pipeline/draft'
import { runAnsweringReview, runEvaluate, runFrameReview } from '../services/loop/propose'
import { runJournal, type CycleDigest } from '../services/pipeline/journal'
import { sendDraft, wasSentSince } from '../services/outreach'
import { withPaidCallScope } from '../services/paid-calls'
import { editionOf, sendContextOf, type Checkpoint, type ProgressFn } from '../services/pipeline/context'

export type StageCtx = {
  env: Env
  step: WorkflowStep
  job: LoadedJob
}

// A step callback runs outside the Workflow's async context, so the paid
// call scope is entered per step.
function paidScoped<T>(ctx: StageCtx, fn: () => Promise<T>): Promise<T> {
  return withPaidCallScope({ databaseUrl: ctx.env.DATABASE_URL, tenantId: ctx.job.tenantId, projectId: ctx.job.projectId, jobId: ctx.job.id, personWaits: personWaitsOn(ctx.job.startedBy) }, fn)
}

// Above a step's real bound, the timeouts of the LLM calls inside it: the
// longest is an enrich candidate's, two nine-turn searches and five reads, 35
// minutes at worst. Workflows charges CPU, not wall clock, so a wider window
// only delays noticing a stuck step.
export const STEP_RETRY = { retries: { limit: 2, delay: '20 seconds', backoff: 'exponential' }, timeout: '40 minutes' } as const

// Upstream flakiness retries; anything the caller must fix does not.
export function unwrap<T>(r: ServiceResult<T>): T {
  if (r.ok) return r.value
  const detail = typeof r.detail === 'string' ? ` — ${r.detail}` : ''
  const message = `${r.error}${detail}`
  if (r.code === 'BAD_GATEWAY' || r.code === 'INTERNAL_ERROR') throw new Error(message)
  throw new NonRetryableError(message)
}

// An open client counts against the pooler's client limit until the job ends,
// and a cycle's steps add up to it: each step closes the client it opened.
function stepDb(ctx: StageCtx): DbScope {
  return (fn) => withDb(ctx.env.DATABASE_URL, fn)
}

// Each unit of a stage is its own step, so a restart redoes one unit.
function checkpointOf(ctx: StageCtx, prefix: string): Checkpoint {
  return (name, fn) => ctx.step.do(`${prefix}:${name}`, STEP_RETRY, () => paidScoped(ctx, async () => unwrap(await fn())))
}

// Progress is advisory: a failed write must not fail the stage it reports on.
export function progressWriter(ctx: StageCtx, db: Db, prefix?: string): ProgressFn {
  return async (step, done, total) => {
    await writeJobProgress(db, ctx.job.tenantId, ctx.job.id, { step: prefix ? `${prefix}: ${step}` : step, done, total }).catch(
      (e: unknown) => console.warn(`[jobs] progress write failed job=${ctx.job.id}`, e),
    )
  }
}

// A failed write must not fail the step that did the work.
async function writeLog(ctx: StageCtx, db: Db, stepName: string, entries: JobLogEntry[]): Promise<void> {
  await appendJobLog(db, ctx.job.tenantId, ctx.job.id, stepName, entries).catch((e: unknown) =>
    console.warn(`[jobs] log write failed job=${ctx.job.id}`, e),
  )
}

// For entries known outside any step (the daily cycle's decisions): a step of
// their own, so a replay after hibernation does not write them twice.
export async function logStep(ctx: StageCtx, name: string, entries: JobLogEntry[]): Promise<void> {
  const stepName = `log:${name}`
  await ctx.step.do(stepName, async () => {
    await stepDb(ctx)((db) => writeLog(ctx, db, stepName, entries))
    return true
  })
}

type Ids = { tenantId: TenantId; projectId: ProjectId }

// DB-only step bodies run as one tenant transaction (the job path's request).
export function tenantTx<T>(ctx: StageCtx, fn: (tx: Db) => Promise<T>): Promise<T> {
  return withTenantConnection(ctx.env.DATABASE_URL, ctx.job.tenantId, fn)
}

// A cancel that reached the row while the instance kept running: checked
// before every step that would send, so "cancelled" means no further sends.
async function isCancelled(ctx: StageCtx, db: Db): Promise<boolean> {
  const row = await loadJobForRun(db, ctx.job.tenantId, ctx.job.id)
  return row?.status === 'cancelled'
}

type DiscoverResult = Extract<JobResult, { kind: 'discover' }>

// `wanted` is how many prospects the stage may register; null judges and
// registers every candidate the search found.
export async function discoverStage(
  ctx: StageCtx,
  params: Pick<JobParamsOf<'discover'>, 'strategySlug'>,
  wanted: number | null,
  namePrefix = 'discover',
): Promise<DiscoverResult> {
  const { tenantId, projectId }: Ids = ctx.job
  const scoped = stepDb(ctx)
  const progress: ProgressFn = (step, done, total) => scoped((db) => progressWriter(ctx, db, 'discover')(step, done, total))
  const checkpoint = checkpointOf(ctx, namePrefix)
  const discovered = unwrap(await runDiscover(scoped, tenantId, ctx.env, projectId, params, checkpoint, progress))
  const enriched = await enrichStage(ctx, discovered.candidates, wanted, `${namePrefix}:enrich`)
  await rewriteSearchMap(scoped, tenantId, ctx.env, projectId, discovered.mapNotes, checkpoint)
  return {
    ...discovered.result,
    registered: enriched.registered,
    withEmail: enriched.withEmail,
    summary: `${discovered.result.summary} ${enriched.summary}`,
  }
}

// A pass's yield varies widely (0–20 sendable on the same project, #1081), so
// a short pass is followed by another that starts from the map the last one
// left.
export async function discoverJob(ctx: StageCtx, params: JobParamsOf<'discover'>): Promise<DiscoverResult> {
  const { tenantId }: Ids = ctx.job
  let total = await discoverStage(ctx, params, params.count)
  const registeredByPass = [total.registered]
  for (let pass = 2; ; pass++) {
    const next = await ctx.step.do(`discover:next:${pass}`, STEP_RETRY, () => tenantTx(ctx, async (db) =>
      nextDiscoverPass({
        wanted: params.count,
        registeredByPass,
        paused: discoveryPausedReason(await getRemainingProspectQuota(db, tenantId, editionOf(ctx.env))) !== null,
      }),
    ))
    if (next === null) return total
    // What the earlier passes registered stands, so their result does too.
    const more = await discoverStage(ctx, params, next.count, `discover:pass${pass}`).catch((e: unknown) => {
      console.error(`[jobs] discover pass ${pass} failed job=${ctx.job.id}`, e)
      return e instanceof Error ? e.message : String(e)
    })
    if (typeof more === 'string') return { ...total, summary: `${total.summary} Next pass failed: ${more}` }
    total = {
      kind: 'discover',
      summary: `${total.summary} Next pass: ${more.summary}`,
      found: total.found + more.found,
      fresh: total.fresh + more.fresh,
      relisted: total.relisted + more.relisted,
      registered: total.registered + more.registered,
      withEmail: total.withEmail + more.withEmail,
      skipped: total.skipped + more.skipped,
      planCompliance: [...total.planCompliance, ...more.planCompliance],
    }
    registeredByPass.push(more.registered)
  }
}

export async function enrichStage(
  ctx: StageCtx,
  candidates: DiscoverCandidate[],
  wanted: number | null,
  namePrefix = 'enrich',
): Promise<Extract<JobResult, { kind: 'enrich' }>> {
  const { tenantId, projectId }: Ids = ctx.job
  const queue = judgeOrder(candidates)
  const totals = { registered: 0, skipped: 0, withEmail: 0 }
  const scoped = stepDb(ctx)
  let judged = 0
  for (;;) {
    const size = nextJudgeWave({ wanted, registered: totals.registered, pending: queue.length - judged })
    if (size === 0) break
    const at = judged
    const stepName = `${namePrefix}:${at}`
    const progress: ProgressFn = (step, done) => scoped((db) => progressWriter(ctx, db, 'enrich')(step, at + done, queue.length))
    const room = wanted === null ? null : wanted - totals.registered
    const { log, withEmail } = unwrap(await runEnrich(scoped, tenantId, ctx.env, projectId, queue.slice(at, at + size), room, checkpointOf(ctx, stepName), progress))
    await logStep(ctx, stepName, log)
    const registered = log.filter((l) => l.kind === 'prospect' && l.outcome === 'registered').length
    totals.registered += registered
    totals.skipped += log.length - registered
    totals.withEmail += withEmail
    judged += size
  }
  const unjudged = queue.length - judged
  const stopped = unjudged === 0 ? '' : ` ${unjudged} not judged: the ${wanted} asked for were registered.`
  return {
    kind: 'enrich',
    summary: candidates.length === 0 ? 'Nothing to enrich.' : `Registered ${totals.registered} of ${candidates.length} (${totals.withEmail} with email); ${totals.skipped} skipped.${stopped}`,
    ...totals,
  }
}

export async function draftStage(
  ctx: StageCtx,
  params: JobParamsOf<'draft'>,
  namePrefix = 'draft',
  arm?: ReachArm,
  // Shared across calls that must not draw the same prospect twice; each call
  // appends the prospects it tries.
  attempted: number[] = [],
): Promise<Extract<JobResult, { kind: 'draft' }>> {
  const { tenantId, projectId }: Ids = ctx.job
  const wanted = params.prospectIds?.length ?? params.count ?? 30
  const triedBefore = attempted.length
  const load = (round: number, limit: number) =>
    ctx.step.do(`${namePrefix}:load:${round}`, STEP_RETRY, () =>
      tenantTx(ctx, async (tx) => unwrap(await loadDraftBatch(tx, tenantId, ctx.env, projectId, params, { limit, excludeProspectIds: attempted, arm }))),
    )
  let batch = await load(1, wanted)
  if (batch.targets.length === 0) return summarizeDraftOutcomes([], batch.needsHands, batch.quotaMessage)
  const outcomes: DraftOutcome[] = []
  const needsHands = batch.needsHands
  let quotaMessage = batch.quotaMessage
  let produced = 0
  let consecutiveFailures = 0
  rounds: for (let round = 2; ; round++) {
    for (const p of batch.targets) {
      const stepName = `${namePrefix}:${p.prospectId}`
      const done = produced
      attempted.push(p.prospectId)
      const outcome = await ctx.step.do(stepName, STEP_RETRY, () => paidScoped(ctx, () => stepDb(ctx)(async (db): Promise<DraftOutcome | null> => {
        if (await isCancelled(ctx, db)) return null
        await progressWriter(ctx, db, 'draft')(p.name, done, wanted)
        const drafted = unwrap(await draftOne(db, tenantId, ctx.env, projectId, p.prospectId, new Date(ctx.job.createdAt)))
        await writeLog(ctx, db, stepName, [draftLogEntry(p.name, drafted)])
        return drafted
      })))
      if (outcome === null) break rounds
      outcomes.push(outcome)
      if (outcome.kind === 'sent' || outcome.kind === 'drafted') produced++
      if (outcome.kind === 'sent') await ctx.step.sleep(`${namePrefix}:space:${p.prospectId}`, '30 seconds')
      // A mailbox or quota problem fails every remaining prospect the same way;
      // three in a row is that, not three different recipients.
      consecutiveFailures = outcome.kind === 'failed' && outcome.at === 'send' ? consecutiveFailures + 1 : 0
      if (consecutiveFailures >= 3) break rounds
    }
    // An explicit list is the batch itself; a count is refilled until that
    // many messages are out.
    const limit = params.prospectIds ? 0 : refillDrawSize(wanted, produced, attempted.length - triedBefore)
    if (limit === 0) break
    batch = await load(round, limit)
    quotaMessage = batch.quotaMessage ?? quotaMessage
    if (batch.targets.length === 0) break
  }
  return summarizeDraftOutcomes(outcomes, needsHands, quotaMessage)
}

export async function sendStage(ctx: StageCtx, params: JobParamsOf<'send'>): Promise<Extract<JobResult, { kind: 'send' }>> {
  const { tenantId }: Ids = ctx.job
  let sent = 0
  let failed = 0
  const errors: string[] = []
  for (const [i, id] of params.draftIds.entries()) {
    const outcome = await ctx.step.do(`send:${id}`, STEP_RETRY, () => paidScoped(ctx, () => stepDb(ctx)(async (db) => {
      if (await isCancelled(ctx, db)) return { ok: false as const, cancelled: true as const, error: 'job cancelled' }
      await progressWriter(ctx, db, 'send')(`draft ${id}`, i, params.draftIds.length)
      const r = await sendDraft((fn) => tenantTx(ctx, fn), tenantId, editionOf(ctx.env), sendContextOf(ctx.env), id)
      // A rerun finds the draft this job already sent.
      if (!r.ok && r.code === 'CONFLICT' && (await tenantTx(ctx, (tx) => wasSentSince(tx, tenantId, id, new Date(ctx.job.createdAt))))) {
        return { ok: true as const }
      }
      if (r.ok) await kickAutoTopUp(ctx.env, tenantId)
      return r.ok ? { ok: true as const } : { ok: false as const, cancelled: false as const, error: r.error }
    })))
    if (!outcome.ok && outcome.cancelled) break
    if (outcome.ok) {
      sent++
      await ctx.step.sleep(`send:space:${id}`, '30 seconds')
    } else {
      failed++
      errors.push(`#${id}: ${outcome.error}`)
    }
  }
  return {
    kind: 'send',
    summary: `${sent} sent, ${failed} failed.${errors.length > 0 ? ` ${errors.slice(0, 3).join('; ')}` : ''}`,
    sent,
    failed,
  }
}

export async function evaluateStage(ctx: StageCtx): Promise<Extract<JobResult, { kind: 'evaluate' }>> {
  const { tenantId, projectId }: Ids = ctx.job
  return ctx.step.do('evaluate', STEP_RETRY, () => paidScoped(ctx, () => stepDb(ctx)(async (db) =>
    unwrap(await runEvaluate(db, tenantId, ctx.env, projectId, progressWriter(ctx, db, 'evaluate'))))))
}

export async function frameReviewStage(ctx: StageCtx): Promise<{ summary: string }> {
  const { tenantId, projectId }: Ids = ctx.job
  return ctx.step.do('frame-review', STEP_RETRY, () => paidScoped(ctx, () => stepDb(ctx)(async (db) =>
    unwrap(await runFrameReview(db, tenantId, ctx.env, projectId)))))
}

export async function answeringReviewStage(ctx: StageCtx): Promise<{ summary: string }> {
  const { tenantId, projectId }: Ids = ctx.job
  return ctx.step.do('answering-review', STEP_RETRY, () => paidScoped(ctx, () => stepDb(ctx)(async (db) =>
    unwrap(await runAnsweringReview(db, tenantId, ctx.env, projectId)))))
}

export async function journalStage(ctx: StageCtx, digest: CycleDigest | null): Promise<Extract<JobResult, { kind: 'journal' }>> {
  const { tenantId, projectId }: Ids = ctx.job
  return ctx.step.do('journal', STEP_RETRY, () => paidScoped(ctx, () => stepDb(ctx)(async (db) =>
    unwrap(await runJournal(db, tenantId, ctx.env, projectId, digest, progressWriter(ctx, db, 'journal'))))))
}
