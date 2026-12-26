// One Durable Object per chat thread, named by its id. It takes a turn whenever
// the thread holds something the agent should answer (services/chat/threads.ts
// hasUnanswered), an approval comes in or a schedule runs, one turn at a time,
// and streams every turn to everyone viewing the thread. What is owed an
// answer lives in the database, so a restart loses only the turn in flight and
// the scheduled runs queued behind it; each fails back to its cron call.
import * as Sentry from '@sentry/cloudflare'
import { DurableObject } from 'cloudflare:workers'
import type { ExecutionContext } from 'hono'
import { withTenantConnection } from '../db/rls'
import { parseEdition } from '../domain/edition'
import type { ProjectId, TenantId } from '../domain/ids'
import { answerSince, nextInput, recordSaid, scheduledOutcome, type NextInput, type ScheduledOutcome } from '../domain/thread-turns'
import { runChatTurn, type ChatEvent, type ChatTurnDeps, type ChatTurnInput } from '../services/chat/agent'
import { hasUnanswered, listMessages, markRead, postInstruction } from '../services/chat/threads'
import { unattendedTools } from '../services/chat/unattended'
import { takeMainChatMessage } from '../services/chat-rate-limit'
import { withPaidCallScope } from '../services/paid-calls'
import { ok } from '../services/result'
import { getTenantOwnerUserId } from '../services/tenants'
import { sentryOptions } from '../sentry'
import { buildToolExecutor, type InternalDispatch } from './tool-executor'
import type { Env } from './types'

type ThreadRef = { tenantId: TenantId; threadId: string }

// A schedule's run: it acts as the person who registered the schedule, on that
// schedule's project, with no one to answer an approval card.
type ScheduledRun = { userId: string; projectId: ProjectId; prompt: string }
type Queued = ScheduledRun & { settle: (outcome: ScheduledOutcome) => void; fail: (e: unknown) => void }
type RunnerInput = Exclude<ChatTurnInput, { kind: 'instruction' }> | (Extract<ChatTurnInput, { kind: 'instruction' }> & { by: ScheduledRun })

// `state` tells a viewer whether a turn is running and, to one who opens the
// thread mid-turn, what the model has written so far.
type RunnerEvent = ChatEvent | { type: 'state'; running: boolean; text: string }

// An awaited fetch() does not keep a Durable Object from eviction (70-140 s
// with no incoming event), and a turn waits on the model longer than that. An
// alarm is an incoming event.
const HEARTBEAT_MS = 30_000

// A factory because a turn's tool calls re-enter the app through `dispatch`,
// which lives with the app in api/index.ts.
export function threadRunner(dispatch: InternalDispatch) {
  class ThreadRunner extends DurableObject<Env> {
    private running = false
    // A turn has run since the loop started: what viewers are told. A wake
    // that finds nothing to answer shows them nothing.
    private busy = false
    // An input came in since the loop last looked for one.
    private dirty = false
    private text = ''
    // What Ace last wrote in a turn that read the thread, and which turn, for
    // the notice of a finished job (settle).
    private turns = 0
    private said = { turn: 0, text: '' }
    private confirms: Array<{ callId: string; approve: boolean }> = []
    private scheduled: Queued[] = []
    private stop = new AbortController()
    private drained = Promise.resolve()

    async wake(ref: ThreadRef): Promise<void> {
      this.dirty = true
      if (this.running) return
      await this.ctx.storage.put('thread', ref)
      await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS)
      // Marked only once the writes hold, so a failed one never leaves the
      // loop marked up with none running.
      if (this.running) return
      this.running = true
      this.stop = new AbortController()
      this.drained = this.drain(ref)
      // Holds the Sentry client of an alarm that started the loop open until
      // the loop ends.
      this.ctx.waitUntil(this.drained)
    }

    // Answers what the thread holds, a finished job's notice included, and
    // resolves once it has stopped, with what Ace wrote in the turns that began
    // after the call: a turn already under way has not read the notice.
    async settle(ref: ThreadRef): Promise<string> {
      const before = this.turns
      await this.wake(ref)
      while (this.running) await this.drained
      return answerSince(this.said, before)
    }

    // Rejects when the run threw, so the cron reports it as it reports its own.
    async runScheduled(ref: ThreadRef, run: ScheduledRun): Promise<ScheduledOutcome> {
      const { promise, resolve, reject } = Promise.withResolvers<ScheduledOutcome>()
      const queued: Queued = { ...run, settle: resolve, fail: reject }
      this.scheduled.push(queued)
      try {
        await this.wake(ref)
      } catch (e) {
        // The cron records this run as failed: it must not run on a later wake.
        this.scheduled = this.scheduled.filter((q) => q !== queued)
        throw e
      }
      return promise
    }

    async confirm(ref: ThreadRef, callId: string, approve: boolean): Promise<void> {
      this.confirms.push({ callId, approve })
      await this.wake(ref)
    }

    // Resolves once the turn in flight has recorded what ran. What was waiting
    // for an answer stops with it, read and not answered, unless an input came
    // in after Stop and set the loop going again.
    async halt(ref: ThreadRef): Promise<void> {
      this.dirty = false
      this.confirms = []
      for (const s of this.scheduled.splice(0)) s.settle({ kind: 'stopped' })
      this.stop.abort()
      await this.drained
      if (this.running) return
      await withTenantConnection(this.env.DATABASE_URL, ref.tenantId, async (db) => {
        const history = await listMessages(db, ref.tenantId, ref.threadId)
        if (history.ok) await markRead(db, ref.tenantId, ref.threadId, history.value.messages)
      })
    }

    // A viewer's socket; the route has checked the thread is theirs. It
    // hibernates with the object, so an open thread costs nothing between turns.
    override fetch(request: Request): Response {
      const pair = new WebSocketPair()
      this.ctx.acceptWebSocket(pair[1])
      pair[1].send(JSON.stringify({ type: 'state', running: this.busy, text: this.text } satisfies RunnerEvent))
      // A browser drops a socket whose server picks none of the subprotocols it offered.
      const protocol = request.headers.get('Sec-WebSocket-Protocol')?.split(',')[0]?.trim()
      return new Response(null, { status: 101, webSocket: pair[0], headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : {} })
    }

    // The heartbeat, and the way back after a reset mid-turn: the alarm
    // outlives the object, which then answers whatever is still unread.
    override async alarm(): Promise<void> {
      if (this.running) {
        await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT_MS)
        return
      }
      const ref = await this.ctx.storage.get<ThreadRef>('thread')
      if (ref) await this.wake(ref)
    }

    override webSocketClose(ws: WebSocket): void {
      ws.close()
    }

    private async drain(ref: ThreadRef): Promise<void> {
      const run: ChatTurnDeps['run'] = (fn) => withTenantConnection(this.env.DATABASE_URL, ref.tenantId, fn)
      let input: NextInput<unknown, unknown>['kind'] = 'unread'
      try {
        while (!this.stop.signal.aborted) {
          this.dirty = false
          const next = nextInput(this.confirms, this.scheduled)
          input = next.kind
          if (next.kind === 'confirm') {
            this.confirms.shift()
            await this.turn(ref, run, { kind: 'confirm', ...next.item })
          } else if (next.kind === 'scheduled') {
            this.scheduled.shift()
            await this.scheduledTurn(ref, run, next.item)
          } else if (await run((db) => hasUnanswered(db, ref.tenantId, ref.threadId))) await this.turn(ref, run, { kind: 'unread' })
          else if (!this.dirty) break
        }
      } catch (e) {
        console.error(`[thread-runner] thread=${ref.threadId} failed`, e)
        // A scheduled run's failure goes back to its cron call, which reports it.
        if (input !== 'scheduled') Sentry.captureException(e)
        this.broadcast({ type: 'error', message: 'The turn failed part-way. Reload the thread to see what was saved.' })
      } finally {
        this.running = false
        this.text = ''
        await this.ctx.storage.deleteAlarm()
        if (this.busy) {
          this.busy = false
          this.broadcast({ type: 'state', running: false, text: '' })
        }
      }
      // Stop ends what came before it, not an input that arrived after. A
      // failed turn leaves the scheduled runs behind it waiting on the loop.
      if (this.dirty || this.scheduled.length > 0) await this.wake(ref)
    }

    // The run spends one of the plan's chat messages, as a person's message
    // does, in the transaction that posts it: a run that fails to post pays
    // nothing.
    private async scheduledTurn(ref: ThreadRef, run: ChatTurnDeps['run'], s: Queued): Promise<void> {
      try {
        const posted = await run(async (db) => {
          const allowance = await takeMainChatMessage(db, ref.tenantId, parseEdition(this.env.LEADACE_EDITION))
          if (!allowance.ok) return allowance
          return ok(await postInstruction(db, ref.tenantId, ref.threadId, s.prompt))
        })
        if (!posted.ok) {
          s.settle({ kind: 'failed', reason: `${posted.error}${typeof posted.detail === 'string' ? ` — ${posted.detail}` : ''}` })
          return
        }
        this.broadcast({ type: 'message', message: posted.value })
        const failure = await this.turn(ref, run, { kind: 'instruction', message: posted.value, by: s })
        s.settle(scheduledOutcome(this.stop.signal.aborted, failure))
      } catch (e) {
        s.fail(e)
        throw e
      }
    }

    private async turn(ref: ThreadRef, run: ChatTurnDeps['run'], input: RunnerInput): Promise<string | null> {
      const scheduled = input.kind === 'instruction' ? input.by : null
      this.busy = true
      this.text = ''
      const turn = ++this.turns
      this.broadcast({ type: 'state', running: true, text: '' })
      // No person's request carries any other turn, so it acts as the workspace owner.
      const userId = scheduled?.userId ?? (await run((db) => getTenantOwnerUserId(db, ref.tenantId)))
      if (!userId) throw new Error(`tenant ${ref.tenantId} has no owner`)
      // waitUntil does nothing in a Durable Object, so what a tool call leaves
      // running in the background (a credit top-up) holds the turn open instead.
      const background: Array<Promise<unknown>> = []
      const executionCtx: ExecutionContext = { waitUntil: (p) => void background.push(p), passThroughOnException: () => {}, props: {} }
      const tools = scheduled
        ? unattendedTools(buildToolExecutor(this.env, executionCtx, dispatch, { origin: 'cron', userId }), scheduled.projectId)
        : buildToolExecutor(this.env, executionCtx, dispatch, { origin: 'chat', userId })
      const deps = { run, signal: this.stop.signal, tenantId: ref.tenantId, userId, env: this.env, tools }
      let failure: string | null = null
      await withPaidCallScope({ databaseUrl: this.env.DATABASE_URL, tenantId: ref.tenantId, threadId: ref.threadId, personWaits: !scheduled }, async () => {
        for await (const event of runChatTurn(deps, ref.threadId, input)) {
          if (event.type === 'text_delta') this.text += event.text
          else if (event.type === 'message') {
            this.said = recordSaid(this.said, turn, !scheduled, this.text)
            this.text = ''
          } else if (event.type === 'error') failure = event.message
          this.broadcast(event)
        }
      })
      await Promise.allSettled(background)
      return failure
    }

    private broadcast(event: RunnerEvent): void {
      const data = JSON.stringify(event)
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.send(data)
        } catch {
          // A viewer leaving as the event goes out.
        }
      }
    }
  }

  // `drain` runs detached from the call that starts it, so it is wrapped for a
  // Sentry client of its own.
  return Sentry.instrumentDurableObjectWithSentry(
    (env: Env) => ({ ...sentryOptions(env.SENTRY_DSN, env.ENVIRONMENT), instrumentPrototypeMethods: ['drain'] }),
    ThreadRunner,
  )
}

export type ThreadRunner = InstanceType<ReturnType<typeof threadRunner>>
