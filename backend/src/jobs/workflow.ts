// The Workflow behind every jobs row. Cloudflare re-runs `run` from the top
// after each hibernation with completed steps replayed from cache, so the
// only work outside a step is reading the row and writing its final status.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers'
import type { Env } from '../api/types'
import { withDb } from '../db/connection'
import { withTenantConnection, type TenantRun } from '../db/rls'
import type { JobResult } from '../domain/jobs'
import { asTenantId } from '../domain/ids'
import { finishJob, loadJobForRun, markJobRunning, notifyJobFinished } from '../services/jobs'
import { notifyCtxOf } from '../services/notifications'
import { appendJobNotice } from '../services/chat/threads'
import { runDailyCycle } from './daily-cycle'
import { STEP_RETRY, discoverJob, draftStage, enrichStage, evaluateStage, journalStage, sendStage, type StageCtx } from './stages'

export type JobWorkflowParams = { jobId: string; tenantId: string }

const LOAD_RETRY = { retries: { limit: 5, delay: '2 seconds', backoff: 'exponential' }, timeout: '1 minute' } as const

async function runJob(ctx: StageCtx): Promise<JobResult> {
  const { params } = ctx.job
  switch (params.kind) {
    case 'daily_cycle':
      return runDailyCycle(ctx, params)
    case 'discover':
      return discoverJob(ctx, params)
    case 'enrich':
      return enrichStage(ctx, params.candidates, null)
    case 'draft':
      return draftStage(ctx, params)
    case 'send':
      return sendStage(ctx, params)
    case 'evaluate':
      return evaluateStage(ctx)
    case 'journal':
      return journalStage(ctx, null)
  }
}

export class LeadAceJobWorkflow extends WorkflowEntrypoint<Env, JobWorkflowParams> {
  override async run(event: Readonly<WorkflowEvent<JobWorkflowParams>>, step: WorkflowStep): Promise<void> {
    const { jobId, tenantId } = event.payload
    // The starter inserts the row in its request transaction and creates the
    // instance before that commits, so the first read may run ahead of the
    // row: a step retries until it is visible. Every write below is a step
    // too, so a replay after hibernation neither re-marks nor re-notifies.
    const job = await step.do('load', LOAD_RETRY, async () => {
      const row = await withDb(this.env.DATABASE_URL, (db) => loadJobForRun(db, asTenantId(tenantId), jobId))
      if (!row) throw new Error(`jobs row ${jobId} not visible yet for tenant ${tenantId}`)
      return row
    })
    if (job.status === 'cancelled') return
    await step.do('start', async () => {
      await withDb(this.env.DATABASE_URL, (db) => markJobRunning(db, job.tenantId, job.id))
      return true
    })

    let outcome: { ok: true; result: JobResult } | { ok: false; error: string }
    try {
      outcome = { ok: true, result: await runJob({ env: this.env, step, job }) }
    } catch (e) {
      outcome = { ok: false, error: (e instanceof Error ? e.message : String(e)).replace(/^NonRetryableError: /, '') }
    }
    // The notice lands before the status flips, so a poller that sees the
    // terminal status and refreshes finds the notice already there.
    if (job.threadId) {
      const threadId = job.threadId
      await step.do('notify-thread', async () => {
        await withTenantConnection(this.env.DATABASE_URL, job.tenantId, (tx) =>
          appendJobNotice(tx, job.tenantId, threadId, {
            jobId: job.id,
            kind: job.kind,
            status: outcome.ok ? 'succeeded' : 'failed',
            summary: outcome.ok ? outcome.result.summary : outcome.error,
          }),
        )
        return true
      })
    }
    await step.do('finish', async () => {
      await withDb(this.env.DATABASE_URL, (db) => finishJob(db, job.tenantId, job.id, outcome))
      return true
    })
    // A thread answers its job before the person is told, so the notice
    // carries what Ace said; without an answer it carries the job's summary.
    // The thread wakes after the status flips, so the answer reads the job as
    // finished.
    let answer = ''
    if (job.threadId) {
      const threadId = job.threadId
      try {
        answer = await step.do('settle-thread', STEP_RETRY, () => this.env.THREADS.getByName(threadId).settle({ tenantId: job.tenantId, threadId }))
      } catch (e) {
        console.warn(`[jobs] thread did not settle job=${job.id}`, e)
      }
    }
    await step.do('announce', async () => {
      const run: TenantRun = (fn) => withTenantConnection(this.env.DATABASE_URL, job.tenantId, fn)
      const r = await notifyJobFinished(run, job.tenantId, notifyCtxOf(this.env), job.id, answer)
      if (!r.ok) console.warn(`[jobs] notification failed job=${job.id}: ${r.error}`)
      return true
    })
  }
}
