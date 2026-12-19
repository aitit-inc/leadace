// The hourly cron's job half: release every row whose Workflow instance ended
// without reporting back, then tell its thread and the person as the
// instance's own finish would have.
import type { Db } from '../db/connection'
import { withTenantConnection, type TenantRun } from '../db/rls'
import { releasesJob } from '../domain/jobs'
import type { TenantId } from '../domain/ids'
import { listJobsInFlight, notifyJobFinished, releaseJob, type JobRunner } from '../services/jobs'
import { notifyCtxOf } from '../services/notifications'
import type { Env } from './types'

type Released = { id: string; tenantId: TenantId; threadId: string | null }

export async function releaseEndedJobs(db: Db, env: Env, runner: JobRunner, now: Date): Promise<{ inFlight: number; released: Released[] }> {
  const rows = await listJobsInFlight(db, now)
  const released: Released[] = []
  for (const job of rows) {
    try {
      if (!releasesJob(job.createdAt, await runner.instance(job.id), now)) continue
      if (await withTenantConnection(env.DATABASE_URL, job.tenantId, (tx) => releaseJob(tx, job.tenantId, job, now))) released.push(job)
    } catch (e) {
      console.error(`[jobs] release failed job=${job.id}`, e)
    }
  }
  return { inFlight: rows.length, released }
}

export async function announceReleased(env: Env, released: Released[]): Promise<void> {
  await Promise.all(released.map(async (job) => {
    try {
      const run: TenantRun = (fn) => withTenantConnection(env.DATABASE_URL, job.tenantId, fn)
      let answer = ''
      if (job.threadId) {
        try {
          answer = await env.THREADS.getByName(job.threadId).settle({ tenantId: job.tenantId, threadId: job.threadId })
        } catch (e) {
          console.warn(`[jobs] thread did not settle job=${job.id}`, e)
        }
      }
      const r = await notifyJobFinished(run, job.tenantId, notifyCtxOf(env), job.id, answer)
      if (!r.ok) console.warn(`[jobs] notification failed job=${job.id}: ${r.error}`)
    } catch (e) {
      console.warn(`[jobs] notification failed job=${job.id}`, e)
    }
  }))
}
