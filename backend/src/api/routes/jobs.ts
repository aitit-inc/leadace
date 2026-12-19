import { Hono } from 'hono'
import type { Context } from 'hono'
import { zValidator } from '../zvalidator'
import {
  startJob,
  listJobs,
  getJob,
  cancelJob,
  startJobBodySchema,
  listJobsQuerySchema,
  jobIdParamSchema,
  type JobRunner,
} from '../../services/jobs'
import { failedInstanceRead, instanceEnded, type InstanceState } from '../../domain/jobs'
import { respondWithError } from '../respond'
import type { Env, Variables } from '../types'

export const jobsRouter = new Hono<{ Bindings: Env; Variables: Variables }>()

export function jobRunner(env: Env): JobRunner {
  const instance = async (jobId: string): Promise<InstanceState> => {
    try {
      return (await (await env.JOBS.get(jobId)).status()).status
    } catch (e) {
      return failedInstanceRead(e)
    }
  }
  return {
    create: async (jobId, tenantId) => {
      await env.JOBS.create({ id: jobId, params: { jobId, tenantId } })
    },
    instance,
    terminate: async (jobId) => {
      if (instanceEnded(await instance(jobId))) return
      await (await env.JOBS.get(jobId)).terminate()
    },
  }
}

function originOf(c: Context<{ Bindings: Env; Variables: Variables }>) {
  return c.get('origin')
}

jobsRouter.post('/jobs', zValidator('json', startJobBodySchema), async (c) => {
  const result = await startJob(c.get('db'), c.get('tenantId'), jobRunner(c.env), originOf(c), c.req.valid('json'))
  if (!result.ok) return respondWithError(c, result)
  return c.json(result.value, 201)
})

jobsRouter.get('/jobs', zValidator('query', listJobsQuerySchema), async (c) => {
  const result = await listJobs(c.get('db'), c.get('tenantId'), c.req.valid('query'))
  if (!result.ok) return respondWithError(c, result)
  return c.json(result.value)
})

jobsRouter.get('/jobs/:id', zValidator('param', jobIdParamSchema), async (c) => {
  const result = await getJob(c.get('db'), c.get('tenantId'), c.req.valid('param').id)
  if (!result.ok) return respondWithError(c, result)
  return c.json(result.value)
})

jobsRouter.post('/jobs/:id/cancel', zValidator('param', jobIdParamSchema), async (c) => {
  const result = await cancelJob(c.get('db'), c.get('tenantId'), jobRunner(c.env), c.req.valid('param').id)
  if (!result.ok) return respondWithError(c, result)
  return c.json(result.value)
})
