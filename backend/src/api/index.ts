import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { bodyLimit } from 'hono/body-limit'
import { except } from 'hono/combine'
import * as Sentry from '@sentry/cloudflare'
import { sentryOptions } from '../sentry'
import { authMiddleware } from './middleware/auth'
import { rlsMiddleware } from './middleware/rls'
import { editionMiddleware } from './middleware/edition'
import { projectsRouter } from './routes/projects'
import { projectSettingsRouter } from './routes/project-settings'
import { tenantSettingsRouter } from './routes/tenant-settings'
import { messageVariantsRouter } from './routes/message-variants'
import { discoveryStrategiesRouter } from './routes/discovery-strategies'
import { leversRouter } from './routes/levers'
import { dashboardRouter } from './routes/dashboard'
import { prospectsRouter } from './routes/prospects'
import { organizationsRouter } from './routes/organizations'
import { outreachRouter, outreachSendRouter } from './routes/outreach'
import { responsesRouter } from './routes/responses'
import { evaluationsRouter } from './routes/evaluations'
import { proposalsRouter } from './routes/proposals'
import { documentsRouter } from './routes/documents'
import { masterDocumentsRouter } from './routes/master-documents'
import { countryCodesRouter } from './routes/country-codes'
import { billingRouter } from './routes/billing'
import { mailboxRouter } from './routes/mailbox'
import { sendingIdentitiesRouter } from './routes/sending-identities'
import { attentionRouter } from './routes/attention'
import { authRouter } from './routes/auth'
import { notificationsRouter } from './routes/notifications'
import { accountRouter } from './routes/account'
import { bugReportsRouter } from './routes/bug-reports'
import { jobsRouter, jobRunner } from './routes/jobs'
import { strategyDraftRouter } from './routes/strategy-draft'
import { chatRouter, chatRunnerRouter } from './routes/chat'
import { schedulesRouter } from './routes/schedules'
import { stripeWebhookRouter } from './routes/stripe-webhook'
import { unsubscribeRouter } from './routes/unsubscribe'
import { inquiryRouter } from './routes/inquiry'
import { liveRouter } from './routes/live'
import { createDb } from '../db/connection'
import { runAccountActivityAlert } from '../services/account-activity'
import { runDailyBetaStats } from '../services/beta-stats'
import { runReplyIngest } from '../services/reply-ingest'
import { parseInboxTestSeeds, scheduleInboxTests } from '../services/inbox-test'
import { watchVerifierBalance } from '../services/email-verify'
import { runDueSchedules } from './schedule-runner'
import { announceReleased, releaseEndedJobs } from './job-release'
import { threadRunner } from './thread-runner'
import type { InternalDispatch } from './tool-executor'
import type { Env, Variables } from './types'

const app = new Hono<{ Bindings: Env; Variables: Variables }>()

// Wide-open CORS is intentional: every endpoint authenticates per-request
// (Supabase JWT for /api/*, HMAC token for /unsubscribe/*, short_id for
// /inquiry/*, Stripe signature for /webhook). The browser origin is not
// part of any auth decision — gating it would just block legitimate
// CLI/local-dev/self-host traffic without raising the security bar.
app.use('*', cors())
// A parsed body costs several times its size of the isolate's 128 MB. 1 MiB
// matches the MCP worker, whose tool calls are the largest bodies; attachments
// are read under MAX_ATTACHMENT_BYTES.
const MAX_REQUEST_BODY_BYTES = 1024 * 1024
app.use(
  '*',
  except(
    '/api/chat/threads/:id/attachments',
    bodyLimit({
      maxSize: MAX_REQUEST_BODY_BYTES,
      onError: (c) => c.json({ error: `Request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes` }, 413),
    }),
  ),
)
// Must run before any route that gates on edition (Stripe webhook, billing, /me/plan, …).
app.use('*', editionMiddleware)

app.get('/health', (c) => c.json({ ok: true }))

// Stripe webhook — no auth middleware (uses Stripe signature verification)
app.route('/api', stripeWebhookRouter)

// Unsubscribe endpoints — no auth middleware. The HMAC token in the URL is
// the auth and authorizes flipping prospects.do_not_contact for one prospect.
app.route('/api', unsubscribeRouter)

// Mounted before the global auth block — public sub-routes use the
// short_id as auth; `/inquiry/preview` re-attaches auth+rls inline.
app.route('/api', inquiryRouter)

// Public scoreboard — no auth; serves only the SHOWCASE_PROJECT_ID project and
// only while that project opted in (publicScoreboardEnabled).
app.route('/api', liveRouter)

// Every agent tool call re-enters this app in-process: the thread runner's
// turns and the cron's scheduled runs both go through here.
const dispatch: InternalDispatch = (request, env, ctx) => Promise.resolve(app.fetch(request, env, ctx))

// The chat's thread runner: auth, then a tenant transaction per call — a
// message commits before the runner is woken to read it.
app.use('/api/chat/threads/:id/messages', authMiddleware)
app.use('/api/chat/threads/:id/attachments', authMiddleware)
app.use('/api/chat/threads/:id/attachments/:attachmentId', authMiddleware)
app.use('/api/chat/threads/:id/confirm', authMiddleware)
app.use('/api/chat/threads/:id/stop', authMiddleware)
app.use('/api/chat/threads/:id/live', authMiddleware)
app.route('/api', chatRunnerRouter)

// Email sends: auth, then a tenant transaction per step so the reservation
// commits before the provider call.
app.use('/api/outreach/send-and-record', authMiddleware)
app.use('/api/outreach/drafts/:id/send', authMiddleware)
app.use('/api/responses/:id/answer/send', authMiddleware)
app.route('/api', outreachSendRouter)

// All routes below require authentication + tenant-scoped RLS
app.use('/api/*', authMiddleware)
app.use('/api/*', rlsMiddleware)

app.route('/api/projects', projectsRouter)
app.route('/api', projectSettingsRouter)
app.route('/api', tenantSettingsRouter)
app.route('/api', messageVariantsRouter)
app.route('/api', discoveryStrategiesRouter)
app.route('/api', leversRouter)
app.route('/api', dashboardRouter)
app.route('/api', prospectsRouter)
app.route('/api', organizationsRouter)
app.route('/api', outreachRouter)
app.route('/api', responsesRouter)
app.route('/api', evaluationsRouter)
app.route('/api', proposalsRouter)
app.route('/api', documentsRouter)
app.route('/api', masterDocumentsRouter)
app.route('/api', countryCodesRouter)
app.route('/api', billingRouter)
app.route('/api', mailboxRouter)
app.route('/api', sendingIdentitiesRouter)
app.route('/api', attentionRouter)
app.route('/api', authRouter)
app.route('/api', notificationsRouter)
app.route('/api', accountRouter)
app.route('/api', bugReportsRouter)
app.route('/api', jobsRouter)
app.route('/api', schedulesRouter)
app.route('/api', strategyDraftRouter)
app.route('/api', chatRouter)

app.onError((err, c) => {
  console.error(err)
  // onError returns a clean 500 without rethrowing, so withSentry alone would
  // never see these — capture here. No-op when SENTRY_DSN is unset.
  Sentry.captureException(err)
  return c.json({ error: 'Internal server error' }, 500)
})

// The verifier balance watch is pinned to this schedule; keep in sync with the
// `crons` arrays in wrangler.api.jsonc. Every other scheduled trigger (the
// 0 4 beta digest, or a temporary test cron) falls through to the digest, so
// its schedule can change in wrangler without touching this dispatch.
const VERIFIER_BALANCE_CRON = '0 3 * * *'
// Hourly server-side reply poll; keep in sync with the wrangler.api.jsonc crons.
const REPLY_INGEST_CRON = '0 * * * *'
// WINDOW_MS in services/account-activity.ts assumes this schedule.
const ACCOUNT_ACTIVITY_CRON = '*/15 * * * *'

const handler = {
  fetch: app.fetch,

  // Cron runs on a raw createDb connection that BYPASSES RLS, and reply-ingest
  // performs tenant-scoped writes here — so every query on this path MUST filter
  // by tenant_id explicitly; there is no RLS backstop.
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    const db = createDb(env.DATABASE_URL)

    if (controller.cron === VERIFIER_BALANCE_CRON) {
      ctx.waitUntil(
        watchVerifierBalance(env.EMAILABLE_API_KEY ?? null).catch((e: unknown) => {
          console.error('[scheduled] verifier balance watch failed', e)
          // Scheduled failures never hit Hono onError — report them directly.
          Sentry.captureException(e)
        }),
      )
      return
    }

    if (controller.cron === REPLY_INGEST_CRON) {
      ctx.waitUntil(
        runDueSchedules(db, env, ctx, dispatch, new Date(controller.scheduledTime))
          .then((s) => {
            console.log(`[scheduled] schedules due=${s.due} ran=${s.ran} skipped=${s.skipped} failed=${s.failed}`)
          })
          .catch((e: unknown) => {
            console.error('[scheduled] schedules failed', e)
            Sentry.captureException(e)
          }),
      )
      ctx.waitUntil(
        releaseEndedJobs(db, env, jobRunner(env), new Date(controller.scheduledTime))
          .then(async (s) => {
            console.log(`[scheduled] job-release inFlight=${s.inFlight} released=${s.released.length}`)
            await announceReleased(env, s.released)
          })
          .catch((e: unknown) => {
            console.error('[scheduled] job-release failed', e)
            Sentry.captureException(e)
          }),
      )
      ctx.waitUntil(
        scheduleInboxTests(db, env.INBOX_TESTS, parseInboxTestSeeds(env.INBOX_TEST_SEEDS), new Date(controller.scheduledTime))
          .then((started) => {
            console.log(`[scheduled] inbox-test started=${started}`)
          })
          .catch((e: unknown) => {
            console.error('[scheduled] inbox-test failed', e)
            Sentry.captureException(e)
          }),
      )
      ctx.waitUntil(
        runReplyIngest(db, env)
          .then((s) => {
            console.log(
              `[scheduled] reply-ingest polled=${s.identitiesPolled} skipped=${s.identitiesSkipped} errors=${s.pollErrors} authRevoked=${s.identitiesAuthRevoked} recorded=${s.recorded} deduped=${s.deduped} unattributed=${s.unattributed} sameDomainJudged=${s.sameDomainJudged} sameDomainMatched=${s.sameDomainMatched} recordErrors=${s.recordErrors}`,
            )
          })
          .catch((e: unknown) => {
            console.error('[scheduled] reply-ingest failed', e)
            Sentry.captureException(e)
          }),
      )
      return
    }

    if (controller.cron === ACCOUNT_ACTIVITY_CRON) {
      ctx.waitUntil(
        runAccountActivityAlert(db, env, new Date(controller.scheduledTime)).catch((e: unknown) => {
          console.error('[scheduled] account-activity alert failed', e)
          Sentry.captureException(e)
        }),
      )
      return
    }

    // Log the dispatch so a test/temporary cron is visible in Workers Logs
    // even on a successful or no-op run.
    console.log(`[scheduled] beta-stats digest cron=${controller.cron}`)
    ctx.waitUntil(
      runDailyBetaStats(db, env).catch((e: unknown) => {
        console.error(`[scheduled] beta-stats failed cron=${controller.cron}`, e)
        Sentry.captureException(e)
      }),
    )
  },
}

export default Sentry.withSentry(
  (env: Env) => sentryOptions(env.SENTRY_DSN, env.ENVIRONMENT),
  handler,
)

// Workflow class the `JOBS` binding in wrangler.api.jsonc points at.
export { LeadAceJobWorkflow } from '../jobs/workflow'
export { InboxTestWorkflow } from '../jobs/inbox-test'

// Durable Object class the `THREADS` binding in wrangler.api.jsonc points at.
export const ThreadRunner = threadRunner(dispatch)
