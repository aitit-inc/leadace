// The chat agent turn: what arrived since the agent last read the thread (or
// one confirmation, or a schedule's instruction) → a streamed model answer
// with tool calls executed in between. Every exchange is
// persisted to the thread as it happens in its own short RLS transaction, so a
// dropped connection loses nothing, no connection is held across a model call,
// and a replay sees exactly what the model saw.
import type { FunctionTool, ResponseInputContent, ResponseInputItem } from 'openai/resources/responses/responses'
import type { Db } from '../../db/connection'
import { asProjectId, type TenantId } from '../../domain/ids'
import { utcDateKey } from '../../domain/time'
import type { ChatModelPart, ChatUserPart, ConfirmSummary, PendingCall, ToolEffect } from '../../domain/chat'
import { attachmentExpired } from '../../domain/chat-attachment'
import { LlmError, streamLlmChat, type ChatCall, type ChatRequest, type ChatStreamEvent, type LlmEnv } from '../llm'
import { takeChatRateSlot, MAIN_CHAT_TURNS_PER_TENANT_PER_DAY } from '../chat-rate-limit'
import { listProjects } from '../projects'
import { listProjectAttention, listTenantAttention } from '../attention'
import { noticeEmailRoute } from '../notifications'
import { parseEdition } from '../../domain/edition'
import {
  appendMessage,
  claimPendingCall,
  getThread,
  listMessages,
  markRead,
  setPendingCall,
  setThreadProject,
  type MessageView,
} from './threads'
import { buildSystemInstruction } from './system-prompt'

export type ToolExecutor = {
  declarations: FunctionTool[]
  // The approval card for a call that must not run unattended, or null.
  confirmSummary: (name: string, args: Record<string, unknown>, personAsked: boolean) => Promise<ConfirmSummary | null> | ConfirmSummary | null
  isReadOnly: (name: string) => boolean
  // Whether the tool can raise an approval card at all, whatever its
  // arguments. The unattended policy keys on this, never on one call's card.
  isGated: (name: string) => boolean
  execute: (name: string, args: Record<string, unknown>) => Promise<ToolResult>
}

export type ChatTurnInput =
  // Everything that arrived since the agent last read the thread: the person's
  // messages, job notices (api/thread-runner.ts decides when there is any).
  | { kind: 'unread' }
  | { kind: 'confirm'; callId: string; approve: boolean }
  // A scheduled run's instruction, already in the thread: no one can answer an
  // approval card, and the turn sees the instruction and nothing else. The
  // thread is that run's log, not its memory — day 300 must behave like day 1,
  // and what earlier runs left behind is in the database, where the tools read it.
  | { kind: 'instruction'; message: MessageView }

export type ChatEvent =
  | { type: 'message'; message: MessageView }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; callId: string; name: string; args: Record<string, unknown> }
  | { type: 'tool_result'; callId: string; name: string; ok: boolean; text: string }
  | { type: 'confirm_required'; callId: string; summary: ConfirmSummary }
  | { type: 'job_started'; jobId: string; kind: string }
  | { type: 'done' }
  | { type: 'error'; message: string }

// Each persistence call runs inside `run` — one short RLS transaction.
// `signal` is Stop: nothing further starts, a write already running is waited
// for (up to CALL_DEADLINE_MS) so what it did is recorded, a read-only call is
// let go, and the turn ends.
export type ChatTurnDeps = {
  run: <T>(fn: (db: Db) => Promise<T>) => Promise<T>
  signal: AbortSignal
  tenantId: TenantId
  userId: string
  env: LlmEnv & { APP_URL: string; LEADACE_EDITION: string }
  tools: ToolExecutor
}

const MAX_TOOL_ROUNDS = 12

type ToolResult = { ok: boolean; text: string; effect?: ToolEffect }
type Call = ChatCall
type ToolResponse = { id: string; name: string; response: Record<string, unknown> }
type ToolPart = { functionResponse: ToolResponse }

function toolResponse(call: Call, result: ToolResult): ToolResponse {
  const undo = result.effect?.kind === 'undo' ? { undo: result.effect.instruction } : {}
  return { id: call.id, name: call.name, response: result.ok ? { result: result.text, ...undo } : { error: result.text } }
}

// What the person actually answered: the action, its warning and the content
// they read (an email's text). Facts that only drift (a quota ticking down)
// are not the promise, and re-asking on those would be noise.
export function termsChanged(shown: ConfirmSummary, now: ConfirmSummary): boolean {
  return shown.confirmLabel !== now.confirmLabel || shown.warning !== now.warning || shown.body !== now.body
}

const DECLINED: ToolResult = { ok: false, text: 'The person declined this call.' }

const INTERRUPTED: ToolResult = { ok: false, text: 'This call was interrupted before it produced a result.' }

// A call the thread holds no answer for: its turn ended before recording one
// (Stop let the turn go, the object was reset), or it never ran. A write may
// have done what it was asked.
const NO_RESULT: ToolResult = { ok: false, text: 'No result was recorded for this call: it may or may not have run. Check before repeating it.' }

// A call that never returns would hold the turn, and Stop, for good. The
// slowest call that returns, find_competitors, takes at most 180 s.
const CALL_DEADLINE_MS = 300_000

const TIMED_OUT: ToolResult = { ok: false, text: `This call did not return within ${CALL_DEADLINE_MS / 60_000} minutes. It may still finish: check what it was doing before repeating it.` }

const outputItem = (r: ToolResponse): ResponseInputItem => ({ type: 'function_call_output', call_id: r.id, output: JSON.stringify(r.response) })

function userContent(part: ChatUserPart, now: Date): ResponseInputContent {
  if (!('file' in part)) return { type: 'input_text', text: part.text }
  const { file } = part
  if (attachmentExpired(file, now)) return { type: 'input_text', text: `[attached file ${file.name} — no longer available to read]` }
  return file.kind === 'image' ? { type: 'input_image', file_id: file.fileId, detail: 'auto' } : { type: 'input_file', file_id: file.fileId }
}

// The thread as the model must see it: every function call answered by its
// output right after it. A call left unanswered (a turn that died mid-tool, a
// job notice landing while a call awaited approval, the history window cutting
// between the two) gets a synthetic error output, so one bad exchange never
// makes the thread unusable. With `after`, only the items that follow that
// message's own.
export function toItems(messages: MessageView[], after: number | null = null, now: Date = new Date()): ResponseInputItem[] {
  const items: ResponseInputItem[] = []
  let from = 0
  let open: Call[] = []
  const deferred: ResponseInputItem[] = []
  const answerOpen = (answered: ToolPart[]) => {
    const openIds = new Set(open.map((c) => c.id))
    const matched = answered.filter((p) => openIds.has(p.functionResponse.id)).map((p) => p.functionResponse)
    const ids = new Set(matched.map((r) => r.id))
    const missing = open.filter((c) => !ids.has(c.id)).map((c) => toolResponse(c, NO_RESULT))
    items.push(...[...matched, ...missing].map(outputItem), ...deferred.splice(0))
    open = []
  }
  for (const m of messages) {
    const c = m.content
    switch (c.role) {
      case 'user':
        if (open.length > 0) answerOpen([])
        items.push({ role: 'user', content: c.parts.map((p) => userContent(p, now)) })
        break
      case 'model':
        if (open.length > 0) answerOpen([])
        for (const p of c.parts) {
          if ('functionCall' in p) {
            const { id, name, args } = p.functionCall
            items.push({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) })
            open.push({ id, name, args })
          } else if (p.text) {
            items.push({ role: 'assistant', content: p.text })
          }
        }
        if (m.id === after) from = items.length
        break
      case 'tool':
        // An output with no call to answer (window cut, a turn that raced
        // another) has no place in what the model may see.
        if (open.length > 0) answerOpen(c.parts)
        break
      case 'job': {
        const notice: ResponseInputItem = { role: 'user', content: `[system] Job ${c.kind} ${c.jobId} ${c.status}: ${c.summary}` }
        if (open.length > 0) deferred.push(notice)
        else items.push(notice)
        break
      }
    }
  }
  if (open.length > 0) answerOpen([])
  return items.slice(from)
}

// What the next response needs, from the thread in reading order: what came
// after the last model message whose stored response holds everything before
// it, or — with none — the whole thread.
export function contextOf(messages: MessageView[]): Pick<ChatRequest, 'input' | 'previousResponseId'> {
  const anchor = messages.findLast((m) => m.content.role === 'model' && m.content.responseId !== undefined)
  if (anchor?.content.role !== 'model' || anchor.content.responseId === undefined) return { previousResponseId: null, input: toItems(messages) }
  return { previousResponseId: anchor.content.responseId, input: toItems(messages, anchor.id) }
}

// The order the model reads the thread in. Rows are stored as they land, so a
// message that arrived while a turn ran sits before that turn's answer. Each
// goes where the agent read it (after `readAfter`), and what it has not read
// yet goes last, where the model answers it.
export function inReadingOrder(messages: MessageView[]): MessageView[] {
  const at = (m: MessageView) => (m.readAfter === null ? Infinity : Math.max(m.readAfter, m.id))
  const isInput = (m: MessageView) => m.role === 'user' || m.role === 'job'
  return [...messages].sort((a, b) => at(a) - at(b) || Number(isInput(a)) - Number(isInput(b)) || a.id - b.id)
}

async function buildContext(deps: ChatTurnDeps, threadProjectId: string | null, unattended: boolean): Promise<string> {
  const edition = parseEdition(deps.env.LEADACE_EDITION)
  const [projects, attention, jobEmail] = await deps.run((db) =>
    Promise.all([
      listProjects(db, deps.tenantId),
      threadProjectId
        ? listProjectAttention(db, deps.tenantId, deps.userId, edition, asProjectId(threadProjectId))
        : listTenantAttention(db, deps.tenantId, deps.userId, edition),
      noticeEmailRoute(db, deps.tenantId, 'cron'),
    ]),
  )
  return buildSystemInstruction({
    today: utcDateKey(),
    projects: projects.ok ? projects.value.projects.map((p) => ({ id: p.id, name: p.name, setUp: p.setUp })) : [],
    threadProjectId,
    attention: attention.ok ? attention.value : null,
    jobEmail: jobEmail.state,
    appUrl: deps.env.APP_URL,
    unattended,
  })
}

function withThread(call: Call, threadId: string): Record<string, unknown> {
  return call.name === 'start_job' ? { ...call.args, threadId } : call.args
}

// A tool that throws (dispatch failure, non-JSON body) is an error result
// for the model, not the end of the turn.
async function runCall(deps: ChatTurnDeps, threadId: string, call: Call): Promise<ToolResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onStop: (() => void) | undefined
  const ends: Array<Promise<ToolResult>> = [
    deps.tools.execute(call.name, withThread(call, threadId)).catch((e: unknown): ToolResult => {
      console.error(`[chat] tool ${call.name} threw`, e)
      return { ok: false, text: `Tool failed: ${e instanceof Error ? e.message : String(e)}` }
    }),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        console.warn(`[chat] tool ${call.name} did not return in ${CALL_DEADLINE_MS / 1000}s thread=${threadId}`)
        resolve(TIMED_OUT)
      }, CALL_DEADLINE_MS)
    }),
  ]
  if (deps.tools.isReadOnly(call.name)) {
    ends.push(new Promise((resolve) => {
      onStop = () => resolve(INTERRUPTED)
      deps.signal.addEventListener('abort', onStop, { once: true })
    }))
  }
  try {
    return await Promise.race(ends)
  } finally {
    clearTimeout(timer)
    if (onStop) deps.signal.removeEventListener('abort', onStop)
  }
}

async function* reportCall(deps: ChatTurnDeps, threadId: string, call: Call, result: ToolResult): AsyncGenerator<ChatEvent, void> {
  yield { type: 'tool_result', callId: call.id, name: call.name, ok: result.ok, text: result.text }
  const effect = result.effect
  switch (effect?.kind) {
    case 'job_started':
      yield { type: 'job_started', jobId: effect.jobId, kind: effect.jobKind }
      break
    case 'project_created':
      await deps.run((db) => setThreadProject(db, deps.tenantId, threadId, asProjectId(effect.projectId)))
      break
  }
}

async function* executeCall(deps: ChatTurnDeps, threadId: string, call: Call): AsyncGenerator<ChatEvent, ToolResult> {
  yield { type: 'tool_call', callId: call.id, name: call.name, args: call.args }
  // Stop may have come while the yield waited on the client.
  if (deps.signal.aborted) return INTERRUPTED
  const result = await runCall(deps, threadId, call)
  yield* reportCall(deps, threadId, call, result)
  return result
}

// The model chooses how many calls a turn makes; each one opens its own
// connection and RLS transaction, so the fan-out is capped here, not there.
const READ_BATCH = 4

// Every gated call in a model turn waits for the person, one at a time; the
// ungated ones run now.
async function* settleCalls(
  deps: ChatTurnDeps,
  threadId: string,
  modelMessageId: number,
  calls: Call[],
  personAsked: boolean,
): AsyncGenerator<ChatEvent, ToolPart[] | { pending: PendingCall }> {
  // One write in the batch and the whole turn stays sequential: order is part
  // of what a write means, and a gate has to hold the turn where it sits.
  if (calls.length > 1 && !deps.signal.aborted && calls.every((c) => deps.tools.isReadOnly(c.name))) {
    for (const call of calls) yield { type: 'tool_call', callId: call.id, name: call.name, args: call.args }
    // The yields above waited on the client, who may have left during them.
    if (deps.signal.aborted) return calls.map((call) => ({ functionResponse: toolResponse(call, INTERRUPTED) }))
    const done: Array<{ call: Call; result: ToolResult }> = []
    for (let i = 0; i < calls.length; i += READ_BATCH) {
      const slice = calls.slice(i, i + READ_BATCH)
      done.push(...(await Promise.all(slice.map(async (call) => ({ call, result: deps.signal.aborted ? INTERRUPTED : await runCall(deps, threadId, call) })))))
    }
    for (const { call, result } of done) yield* reportCall(deps, threadId, call, result)
    return done.map(({ call, result }) => ({ functionResponse: toolResponse(call, result) }))
  }
  const responses: ToolResponse[] = []
  const gated: Array<Call & { summary: ConfirmSummary }> = []
  for (const call of calls) {
    if (deps.signal.aborted) {
      responses.push(toolResponse(call, INTERRUPTED))
      continue
    }
    const summary = await deps.tools.confirmSummary(call.name, call.args, personAsked)
    if (summary) {
      gated.push({ ...call, summary })
      continue
    }
    const result = yield* executeCall(deps, threadId, call)
    responses.push(toolResponse(call, result))
  }
  const [first, ...rest] = gated
  if (first && !deps.signal.aborted) {
    return {
      pending: {
        messageId: modelMessageId,
        callId: first.id,
        name: first.name,
        args: first.args,
        summary: first.summary,
        otherResponses: responses,
        remaining: rest.map((c) => ({ callId: c.id, name: c.name, args: c.args, summary: c.summary })),
        personAsked,
      },
    }
  }
  return [...responses, ...gated.map((c) => toolResponse(c, INTERRUPTED))].map((r) => ({ functionResponse: r }))
}

async function* persistTool(deps: ChatTurnDeps, threadId: string, parts: ToolPart[]): AsyncGenerator<ChatEvent, MessageView> {
  const msg = await deps.run((db) => appendMessage(db, deps.tenantId, threadId, { role: 'tool', parts }))
  yield { type: 'message', message: msg }
  return msg
}

// A stored response is kept 30 days; past that, or gone for any other reason,
// the thread replays from the database, which is the record.
async function* streamRound(deps: ChatTurnDeps, instructions: string, messages: MessageView[]): AsyncGenerator<ChatStreamEvent> {
  const request = { instructions, tools: deps.tools.declarations, signal: deps.signal }
  const context = contextOf(messages)
  try {
    yield* streamLlmChat(deps.env, { ...request, ...context })
  } catch (e) {
    if (context.previousResponseId === null || !(e instanceof LlmError) || (e.status !== 400 && e.status !== 404)) throw e
    console.warn('[chat] stored response unavailable, replaying the thread', { status: e.status })
    yield* streamLlmChat(deps.env, { ...request, previousResponseId: null, input: toItems(messages) })
  }
}

async function* holdPending(deps: ChatTurnDeps, threadId: string, pending: PendingCall): AsyncGenerator<ChatEvent, void> {
  await deps.run((db) => setPendingCall(db, deps.tenantId, threadId, pending))
  yield { type: 'confirm_required', callId: pending.callId, summary: pending.summary }
  yield { type: 'done' }
}

export function modelFailure(e: unknown): ChatEvent {
  if (!(e instanceof LlmError)) throw e
  return { type: 'error', message: `The model is unavailable right now (${e.message}). Try again in a moment.` }
}

export async function* runChatTurn(deps: ChatTurnDeps, threadId: string, input: ChatTurnInput): AsyncGenerator<ChatEvent> {
  const thread = await deps.run((db) => getThread(db, deps.tenantId, threadId))
  if (!thread.ok) {
    yield { type: 'error', message: thread.error }
    return
  }

  // Whether the turn answers the person's own message: one of theirs it reads
  // unread, or, for an approval, what the card's turn answered. A scheduled
  // run's instruction is no one's request.
  let personAsked = false

  if (input.kind === 'confirm') {
    // The claim is the only path to execution: a concurrent or repeated
    // confirmation finds nothing to run.
    const claimed = await deps.run((db) => claimPendingCall(db, deps.tenantId, threadId, input.callId))
    if (!claimed) {
      yield { type: 'error', message: 'No call is awaiting confirmation.' }
      return
    }
    const call: Call = { id: claimed.callId, name: claimed.name, args: claimed.args }
    personAsked = claimed.personAsked === true
    // The card was a promise made when it was shown; if the world moved under
    // it, the new terms go back to the person instead of running.
    if (input.approve) {
      const fresh = await deps.tools.confirmSummary(call.name, call.args, personAsked)
      if (fresh && termsChanged(claimed.summary, fresh) && !deps.signal.aborted) {
        yield* holdPending(deps, threadId, { ...claimed, summary: fresh })
        return
      }
    }
    const result = input.approve ? yield* executeCall(deps, threadId, call) : DECLINED
    const answered = [...claimed.otherResponses, toolResponse(call, result)]
    const [next, ...rest] = claimed.remaining
    if (next && !deps.signal.aborted) {
      yield* holdPending(deps, threadId, {
        messageId: claimed.messageId,
        callId: next.callId,
        name: next.name,
        args: next.args,
        // Read as it comes up: the call just answered can change its terms.
        summary: (await deps.tools.confirmSummary(next.name, next.args, personAsked)) ?? next.summary,
        otherResponses: answered,
        remaining: rest,
        personAsked,
      })
      return
    }
    const undone = claimed.remaining.map((c) => toolResponse({ id: c.callId, name: c.name, args: c.args }, INTERRUPTED))
    yield* persistTool(deps, threadId, [...answered, ...undone].map((r) => ({ functionResponse: r })))
  }

  if (deps.signal.aborted) return
  let messages: MessageView[]
  if (input.kind === 'instruction') {
    messages = [input.message]
  } else {
    const history = await deps.run((db) => listMessages(db, deps.tenantId, threadId))
    if (!history.ok) {
      yield { type: 'error', message: history.error }
      return
    }
    // A message sent after Stop is not the stopped turn's to read.
    if (deps.signal.aborted) return
    // A person's message lands unread; a scheduled instruction and a job's notice are not theirs.
    if (input.kind === 'unread') personAsked = history.value.messages.some((m) => m.readAfter === null && m.role === 'user')
    // Read once: a turn that fails from here on is not retried until something new arrives.
    await deps.run((db) => markRead(db, deps.tenantId, threadId, history.value.messages))
    messages = inReadingOrder(history.value.messages)
  }
  if (input.kind !== 'confirm') {
    const slot = await deps.run((db) => takeChatRateSlot(db, deps.tenantId, 'main_chat', deps.tenantId))
    if (!slot) {
      yield { type: 'error', message: `Daily chat limit reached (${MAIN_CHAT_TURNS_PER_TENANT_PER_DAY} turns) — resets at midnight UTC.` }
      return
    }
  }
  const instructions = await buildContext(deps, thread.value.projectId, input.kind === 'instruction')

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    let text = ''
    let completed: { responseId: string; calls: Call[] } | null = null
    try {
      for await (const event of streamRound(deps, instructions, messages)) {
        if (event.type === 'text') {
          text += event.text
          yield { type: 'text_delta', text: event.text }
        } else {
          completed = event
        }
      }
    } catch (e) {
      yield modelFailure(e)
      return
    }

    const calls = completed?.calls ?? []
    const parts: ChatModelPart[] = [...(text ? [{ text }] : []), ...calls.map((c) => ({ functionCall: c }))]
    if (parts.length === 0) break
    const content = { role: 'model' as const, parts, ...(completed && { responseId: completed.responseId }) }
    // A scheduled run's response holds only its instruction, so a later turn
    // reading the whole thread must not continue from it.
    const modelMsg = await deps.run((db) =>
      appendMessage(db, deps.tenantId, threadId, input.kind === 'instruction' ? { role: 'model', parts } : content),
    )
    yield { type: 'message', message: modelMsg }
    messages.push({ ...modelMsg, content })
    if (calls.length === 0) break

    const settled = yield* settleCalls(deps, threadId, modelMsg.id, calls, personAsked)
    if ('pending' in settled) {
      yield* holdPending(deps, threadId, settled.pending)
      return
    }
    messages.push(yield* persistTool(deps, threadId, settled))
    if (deps.signal.aborted) return
  }
  yield { type: 'done' }
}
