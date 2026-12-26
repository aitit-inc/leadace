// The hourly cron's schedule half: run every schedule due this local hour as
// one unattended agent turn.
//
// The turn is short — it reads, it starts jobs, it reports — and the work it
// starts is durable on its own (a job is a Workflow instance), so the cron
// waits on the turn instead of the run needing durability of its own.
// That holds while the schedules due in one hour stay in the dozens; past
// that the turn moves onto the Workflow the jobs already use.
import * as Sentry from '@sentry/cloudflare'
import type { Db } from '../db/connection'
import { withTenantConnection, type TenantRun } from '../db/rls'
import { runKey } from '../domain/schedules'
import type { ScheduledOutcome } from '../domain/thread-turns'
import { kickAutoTopUp } from '../services/credits'
import { createThread, titleFromMessage } from '../services/chat/threads'
import { notify, notifyCtxOf } from '../services/notifications'
import { projectLink } from '../domain/notifications'
import {
  attachScheduleThread,
  claimScheduleRun,
  listDueSchedules,
  recordScheduleOutcome,
  type DueSchedule,
} from '../services/schedules'
import type { Env } from './types'

// Turns are network-bound and the cron invocation is not unlimited; a few at a
// time keeps a slow model call from starving the rest of the hour's schedules.
const CONCURRENCY = 5

type ScheduleRunSummary = { due: number; ran: number; failed: number; skipped: number }

// The turn itself runs in the thread's runner, so it never overlaps another
// turn on that thread and the person can watch it and stop it there.
async function runOne(env: Env, ctx: ExecutionContext, schedule: DueSchedule): Promise<ScheduledOutcome> {
  // One thread per schedule: the person reads every run of it in one place,
  // and the job notices come back there.
  const threadId =
    schedule.threadId ??
    (await withTenantConnection(env.DATABASE_URL, schedule.tenantId, async (db) => {
      const created = await createThread(db, schedule.tenantId, {
        projectId: schedule.projectId,
        title: `Scheduled: ${titleFromMessage(schedule.prompt)}`,
      })
      if (!created.ok) throw new Error(`thread create failed: ${created.error}`)
      await attachScheduleThread(db, schedule.tenantId, schedule.id, created.value.id)
      return created.value.id
    }))
  try {
    return await env.THREADS.getByName(threadId).runScheduled(
      { tenantId: schedule.tenantId, threadId },
      { userId: schedule.userId, projectId: schedule.projectId, prompt: schedule.prompt },
    )
  } finally {
    // A run that threw after the turn began has already paid for its message.
    ctx.waitUntil(kickAutoTopUp(env, schedule.tenantId))
  }
}

async function recordOutcome(env: Env, schedule: DueSchedule, failure: string | null): Promise<void> {
  const run: TenantRun = (fn) => withTenantConnection(env.DATABASE_URL, schedule.tenantId, fn)
  // Committed on its own: a failed notification must not undo the failure count.
  const stopped = await run((db) => recordScheduleOutcome(db, schedule.tenantId, schedule.id, failure))
  if (failure === null) return
  try {
    const r = await notify(run, schedule.tenantId, notifyCtxOf(env), {
      category: 'cron',
      reference: `schedule:${schedule.id}:${schedule.lastRunKey}`,
      subject: stopped ? 'A LeadAce schedule failed and is now off' : 'A LeadAce scheduled run failed',
      body: `Scheduled run: "${schedule.prompt}"\n\nError: ${failure}${stopped ? '\n\nIt failed three times in a row, so it is off. Turn it back on from the project settings page once the cause is fixed.' : ''}`,
      link: projectLink(schedule.projectId, '/project-settings'),
    })
    if (!r.ok) console.warn(`[schedules] notification failed schedule=${schedule.id}: ${r.error}`)
  } catch (e) {
    console.warn(`[schedules] notification failed schedule=${schedule.id}`, e)
  }
}

export async function runDueSchedules(
  db: Db,
  env: Env,
  ctx: ExecutionContext,
  now: Date,
): Promise<ScheduleRunSummary> {
  const due = await listDueSchedules(db, now)
  const summary: ScheduleRunSummary = { due: due.length, ran: 0, failed: 0, skipped: 0 }
  const worker = async (): Promise<void> => {
    for (let schedule = due.shift(); schedule; schedule = due.shift()) {
      // The claim decides who runs this hour, and what it hands back is what
      // runs: an instruction edited since the scan is the person's latest word,
      // while a schedule moved to another hour is left to the scan that finds
      // it there.
      const claimed = await claimScheduleRun(db, schedule, runKey(schedule.timezone, now), now)
      if (!claimed) {
        summary.skipped++
        continue
      }
      let failure: string | null
      try {
        const outcome = await runOne(env, ctx, claimed)
        summary.ran++
        // A run the person stopped leaves the failure count and the last error as they were.
        if (outcome.kind === 'stopped') continue
        failure = outcome.kind === 'failed' ? outcome.reason : null
      } catch (e) {
        summary.failed++
        console.error(`[schedules] run failed schedule=${schedule.id}`, e)
        Sentry.captureException(e)
        failure = e instanceof Error ? e.message : String(e)
      }
      await recordOutcome(env, claimed, failure).catch((err: unknown) =>
        console.error(`[schedules] outcome write failed schedule=${schedule.id}`, err),
      )
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, summary.due) }, worker))
  return summary
}
