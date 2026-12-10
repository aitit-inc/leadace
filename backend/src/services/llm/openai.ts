import OpenAI, { toFile } from 'openai'
import type { AutoParseableTextFormat } from 'openai/lib/parser'
import { zodResponsesFunction, zodTextFormat } from 'openai/helpers/zod'
import type { FunctionTool, Response, ResponseCreateParamsNonStreaming, ResponseInputItem, ResponseOutputText } from 'openai/resources/responses/responses'
import { z } from 'zod'
import type { LlmModel } from '../../domain/paid-calls'
import { personWaits } from '../paid-calls'
import { LlmError, recordUsage, type Citation, type GroundedText } from './common'

export type OpenAIRoute = {
  model: LlmModel
  timeoutMs: number
  // A flex attempt the provider cannot serve, or past this deadline, gets one
  // standard attempt with timeoutMs, so the half price costs at most this much
  // waiting. null: standard only.
  flexTimeoutMs: number | null
  // Reasoning tokens come out of this cap too.
  maxOutputTokens: number
}

export type OpenAICall = OpenAIRoute & {
  op: string
  apiKey: string
}

type Tier = 'flex' | 'default'

const FLEX_SHED_STATUS = 429

export function providerUnavailable(e: unknown): boolean {
  if (e instanceof OpenAI.APIConnectionError) return true
  return e instanceof OpenAI.APIError && e.status !== undefined && (e.status === FLEX_SHED_STATUS || e.status >= 500)
}

// The route's deadlines bound each call and the Workflow step owns retries;
// the SDK's own retries would multiply the deadline a step plans on.
function clientOf(call: OpenAICall): OpenAI {
  return new OpenAI({ apiKey: call.apiKey, maxRetries: 0 })
}

function toLlmError(e: unknown, call: OpenAICall, tier: Tier, timeoutMs: number, deadline: AbortSignal, elapsedMs: number): LlmError {
  if (deadline.aborted || e instanceof OpenAI.APIConnectionTimeoutError) {
    console.error('OpenAI request timed out', { op: call.op, tier, timeoutMs, elapsedMs })
    return new LlmError(`upstream LLM request timed out after ${timeoutMs}ms`, 504, true)
  }
  // An error event inside a stream arrives as an APIError with no status.
  if (e instanceof OpenAI.APIError) {
    if (tier === 'flex' && e.status === FLEX_SHED_STATUS) console.warn('OpenAI flex shed', { op: call.op, elapsedMs })
    // Upstream detail can carry prompt fragments — log, never surface.
    else console.error('OpenAI request non-2xx', { op: call.op, tier, status: e.status, elapsedMs, detail: e.message })
    return new LlmError('upstream LLM request failed', e.status ?? 502, providerUnavailable(e))
  }
  if (e instanceof OpenAI.APIConnectionError) {
    console.error('OpenAI request failed', { op: call.op, tier, elapsedMs, detail: e.message })
    return new LlmError('upstream LLM request failed', 502)
  }
  // With an API key the SDK rethrows a failed body read as it came from fetch.
  if (e instanceof TypeError) {
    console.error('OpenAI response body failed', { op: call.op, tier, elapsedMs, detail: e.message })
    return new LlmError('upstream LLM request failed', 502, true)
  }
  throw e
}

type Send<R> = (tier: Tier, deadline: AbortSignal) => Promise<R>

// The deadline is a signal rather than the SDK's `timeout`, which stops
// covering the call once headers arrive — an error body can stall past it.
async function attempt<R extends Response>(call: OpenAICall, tier: Tier, timeoutMs: number, send: Send<R>): Promise<R> {
  const deadline = AbortSignal.timeout(timeoutMs)
  const startedAt = Date.now()
  let response: R
  try {
    response = await send(tier, deadline)
  } catch (e) {
    throw toLlmError(e, call, tier, timeoutMs, deadline, Date.now() - startedAt)
  }
  await recordOpenAIUsage(call, response, tier, Date.now() - startedAt)
  if (response.status !== 'completed') {
    console.error('OpenAI response incomplete', { op: call.op, status: response.status, reason: response.incomplete_details?.reason })
    throw new LlmError(`upstream LLM response ${response.status ?? 'without status'}`, 502)
  }
  return response
}

// Flex is half the price and answers later, so it serves only calls nobody
// waits on; null: the call goes straight to the default tier.
export function flexTimeoutFor(call: Pick<OpenAICall, 'flexTimeoutMs'>, waited: boolean): number | null {
  return waited ? null : call.flexTimeoutMs
}

async function withTier<R extends Response>(call: OpenAICall, send: Send<R>): Promise<R> {
  const flexTimeoutMs = flexTimeoutFor(call, personWaits())
  if (flexTimeoutMs === null) return attempt(call, 'default', call.timeoutMs, send)
  try {
    return await attempt(call, 'flex', flexTimeoutMs, send)
  } catch (e) {
    if (!(e instanceof LlmError) || !e.unavailable) throw e
    return attempt(call, 'default', call.timeoutMs, send)
  }
}

export function recordOpenAIUsage(call: Pick<OpenAICall, 'op' | 'model'>, response: Response, tier: Tier, elapsedMs: number): Promise<void> {
  const u = response.usage
  // web_search_call items also cover page opens, which the Usage dashboard
  // does not bill — counting every item ran 42% high against it (2026-09-20).
  const searches = response.output.flatMap((o) => (o.type === 'web_search_call' && o.action?.type === 'search' ? [o.action] : []))
  const queries = searches.flatMap((a) => a.queries ?? (a.query === undefined ? [] : [a.query]))
  const reasoning = u?.output_tokens_details.reasoning_tokens ?? 0
  return recordUsage(
    { op: call.op, model: call.model, tier: response.service_tier ?? tier, elapsedMs },
    {
      input: u?.input_tokens ?? 0,
      cachedInput: u?.input_tokens_details.cached_tokens ?? 0,
      cacheWrite: u?.input_tokens_details.cache_write_tokens ?? 0,
      toolInput: 0,
      // output_tokens includes the reasoning; the log keeps them apart.
      output: (u?.output_tokens ?? 0) - reasoning,
      thoughts: reasoning,
      searchQueries: new Set(queries).size,
      searchCalls: searches.length,
    },
  )
}

type TextPart = Pick<ResponseOutputText, 'text' | 'annotations'>

function textPartsOf(response: Response): TextPart[] {
  return response.output.flatMap((o) => (o.type === 'message' ? o.content.flatMap((c) => (c.type === 'output_text' ? [c] : [])) : []))
}

// Search results carry this tag; left on, one page reads as two.
export function withoutOpenAITag(url: string): string {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return url
  }
  if (parsed.searchParams.get('utm_source') !== 'openai') return url
  parsed.searchParams.delete('utm_source')
  return parsed.toString()
}

// A `url_citation` span is the citation marker in the text, not the sentence
// it supports, so a passage names a page rather than stating a claim. Offsets
// are part-local: each slice comes from its own part's text.
export function citationsOf(parts: TextPart[]): Citation[] {
  const byPassage = new Map<string, Set<string>>()
  for (const part of parts) {
    for (const a of part.annotations) {
      if (a.type !== 'url_citation') continue
      const passage = part.text.slice(a.start_index, a.end_index).trim()
      if (passage === '') continue
      byPassage.set(passage, new Set([...(byPassage.get(passage) ?? []), withoutOpenAITag(a.url)]))
    }
  }
  return [...byPassage].map(([passage, pages]) => ({ passage, pages: [...pages] }))
}

// Stored upstream (30 days) so a follow-up call can continue from the search,
// its tool calls included, instead of re-sending them.
export async function callOpenAIGroundedText(args: OpenAICall & { prompt: string }): Promise<GroundedText> {
  const client = clientOf(args)
  const response = await withTier(args, (tier, signal) =>
    client.responses.create(
      {
        model: args.model,
        input: args.prompt,
        tools: [{ type: 'web_search' }],
        store: true,
        service_tier: tier,
        max_output_tokens: args.maxOutputTokens,
      },
      { signal },
    ),
  )
  const text = response.output_text.trim()
  if (text === '') throw new LlmError('upstream LLM returned empty output', 502)
  return { text, citations: citationsOf(textPartsOf(response)), responseId: response.id }
}

type OpenAIJsonArgs<T> = OpenAICall & { prompt: string; schema: z.ZodType<T> }
type JsonRequestExtras = Pick<ResponseCreateParamsNonStreaming, 'previous_response_id' | 'tools'>

async function parseOpenAIJson<T>(args: OpenAIJsonArgs<T>, extras: JsonRequestExtras): Promise<{ value: T; response: Response }> {
  const client = clientOf(args)
  const format = zodTextFormat(args.schema, args.op.replace(/[^a-zA-Z0-9_-]/g, '_'))
  const response = await withTier(args, (tier, signal) =>
    client.responses.create(
      {
        model: args.model,
        input: args.prompt,
        ...extras,
        store: false,
        text: { format },
        service_tier: tier,
        max_output_tokens: args.maxOutputTokens,
      },
      { signal },
    ),
  )
  return { value: parsedOutput(args, format, response), response }
}

// Parsed only once the call's usage is recorded: an answer that does not
// parse was still billed.
function parsedOutput<T>(call: OpenAICall, format: AutoParseableTextFormat<T>, response: Response): T {
  // Empty when the model refused instead of answering.
  if (response.output_text.trim() === '') {
    console.error('OpenAI structured output missing', { op: call.op, id: response.id })
    throw new LlmError('upstream LLM returned no structured output', 502)
  }
  try {
    return format.$parseRaw(response.output_text)
  } catch (e) {
    if (!(e instanceof SyntaxError || e instanceof z.ZodError)) throw e
    console.error('OpenAI structured output did not parse', { op: call.op, id: response.id, detail: e.message.slice(0, 300) })
    throw new LlmError('upstream LLM output did not match the schema', 502)
  }
}

export async function callOpenAIJson<T>(args: OpenAIJsonArgs<T>): Promise<T> {
  return (await parseOpenAIJson(args, {})).value
}

export async function callOpenAIFollowUpJson<T>(args: OpenAIJsonArgs<T> & { after: GroundedText }): Promise<T> {
  return (await parseOpenAIJson(args, { previous_response_id: args.after.responseId })).value
}

// A search result the model was only shown, never opened or cited, is not a
// page it read.
export function searchedPagesOf(response: Response, domains: string[]): string[] {
  const urls = response.output.flatMap((o) => {
    if (o.type === 'web_search_call') {
      if (o.status !== 'completed') return []
      if (o.action?.type === 'open_page') return o.action.url ? [o.action.url] : []
      return []
    }
    if (o.type === 'message') return o.content.flatMap((c) => (c.type === 'output_text' ? c.annotations.flatMap((a) => (a.type === 'url_citation' ? [a.url] : [])) : []))
    return []
  })
  const onDomain = (u: string) => {
    try {
      const host = new URL(u).hostname
      return domains.some((d) => host === d || host.endsWith(`.${d}`))
    } catch {
      return false
    }
  }
  return [...new Set(urls.map(withoutOpenAITag).filter(onDomain))]
}

export async function callOpenAISearchJson<T>(args: OpenAIJsonArgs<T> & { domains: string[] }): Promise<{ value: T; searchedUrls: string[] }> {
  const { value, response } = await parseOpenAIJson(args, {
    tools: [{ type: 'web_search', filters: { allowed_domains: args.domains } }],
  })
  return { value, searchedUrls: searchedPagesOf(response, args.domains) }
}

// A tool the loop runs itself; what `run` answers goes back to the model as
// text, so it reports a failure in words rather than throwing.
export type LoopTool = { name: string; description: string; parameters: z.ZodType; run: (args: unknown) => Promise<string> }

// The loop parses a call's arguments with `parameters` before it runs the tool.
export function loopTool<A>(tool: { name: string; description: string; parameters: z.ZodType<A>; run: (args: A) => Promise<string> }): LoopTool {
  return { ...tool, run: (args) => tool.run(args as A) }
}

export type ToolLoopRequest<T> = {
  prompt: string
  tools: LoopTool[]
  answer: { name: string; description: string; schema: z.ZodType<T> }
  // Searches and tool runs together; the answer is not one.
  maxToolCalls: number
  // 'cap': a ceiling the model answers within. 'spend': meant to be used up —
  // a pause is told to go on, and an answer with over a quarter of the budget
  // left is sent back once (#1081).
  budget: 'cap' | 'spend'
}

// A response that searched without end ran past its turn's timeout (#1081).
const SEARCHES_PER_TURN = 8
// A search that spends its budget answers by then, so its step (30 minutes,
// jobs/stages.ts STEP_RETRY) never times out and buys the search again.
const SPEND_MS = 20 * 60_000

// Every turn is one billed call, stored so the next sends only what came after it.
export async function callOpenAIToolLoop<T>(args: OpenAICall & ToolLoopRequest<T>): Promise<{ value: T; toolCalls: number }> {
  const client = clientOf(args)
  const tools = [
    { type: 'web_search' as const },
    ...args.tools.map((t) => zodResponsesFunction({ name: t.name, description: t.description, parameters: t.parameters })),
    zodResponsesFunction({ name: args.answer.name, description: args.answer.description, parameters: args.answer.schema }),
  ]
  const parsed = (raw: string): unknown => {
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }
  let toolCalls = 0
  let input: string | ResponseInputItem[] = args.prompt
  let previous: string | null = null
  let value: T | null = null
  // The answer sent back once, kept in case no later one parses.
  let early: T | null = null

  // Returns how many calls the turn made that still await the model.
  const turn = async (forceAnswer: boolean): Promise<number> => {
    // max_tool_calls bounds the searches of one response; the SDK's request type does not carry it yet.
    const body = {
      model: args.model,
      input,
      previous_response_id: previous,
      tools,
      store: true,
      max_output_tokens: args.maxOutputTokens,
      max_tool_calls: Math.max(1, Math.min(SEARCHES_PER_TURN, args.maxToolCalls - toolCalls)),
      ...(forceAnswer ? { tool_choice: { type: 'function' as const, name: args.answer.name } } : {}),
    }
    const response = await attempt(args, 'default', args.timeoutMs, (_tier, signal) => client.responses.create(body as ResponseCreateParamsNonStreaming, { signal }))
    // The provider's own page opens count too, or they would be free of the budget.
    toolCalls += response.output.filter((o) => o.type === 'web_search_call').length
    const outputs: ResponseInputItem[] = []
    for (const call of response.output.flatMap((o) => (o.type === 'function_call' ? [o] : []))) {
      if (call.name === args.answer.name) {
        const answer = args.answer.schema.safeParse(parsed(call.arguments))
        const left = args.maxToolCalls - toolCalls
        if (answer.success && args.budget === 'spend' && early === null && !forceAnswer && left > args.maxToolCalls / 4) {
          early = answer.data
          outputs.push({ type: 'function_call_output', call_id: call.call_id, output: `Not recorded: ${left} tool calls left. Keep finding new ones, then call ${args.answer.name} with everything.` })
          continue
        }
        if (answer.success) value = answer.data
        outputs.push({ type: 'function_call_output', call_id: call.call_id, output: answer.success ? 'recorded' : 'not recorded: the arguments did not match' })
        continue
      }
      const tool = args.tools.find((t) => t.name === call.name)
      const toolArgs = tool?.parameters.safeParse(parsed(call.arguments))
      toolCalls += 1
      const left = args.maxToolCalls - toolCalls
      const output =
        left < 0 ? `Tool budget spent: call ${args.answer.name} now.`
        : tool === undefined || !toolArgs?.success ? 'Unknown tool or malformed arguments.'
        : await tool.run(toolArgs.data)
      outputs.push({ type: 'function_call_output', call_id: call.call_id, output: `${output}\n\n(${Math.max(0, left)} tool calls left)` })
    }
    input = outputs
    previous = response.id
    return outputs.length
  }

  const started = Date.now()
  try {
    // A turn that spends no budget (an answer that did not parse or was sent
    // back, a pause told to go on) is bounded by the count.
    for (let turns = 0; turns <= args.maxToolCalls; turns++) {
      const pending = await turn(false)
      if (value !== null) break
      const left = args.maxToolCalls - toolCalls
      const spending = args.budget === 'spend' && Date.now() - started < SPEND_MS
      const last = turns === args.maxToolCalls
      if (pending === 0 && spending && left > 0 && !last) {
        input = [{ role: 'user', content: `${left} tool calls left: go on, and call ${args.answer.name} with everything when about 3 are left.` }]
        continue
      }
      // It answered in text, spent the budget, or ran out of time or turns: one turn that can only answer.
      if (pending === 0 || left <= 0 || (args.budget === 'spend' && !spending) || last) {
        if (pending === 0) input = [{ role: 'user', content: `Call ${args.answer.name} now with what you found.` }]
        await turn(true)
        break
      }
    }
  } catch (e) {
    // A report sent back stands when a later turn fails upstream.
    if (!(e instanceof LlmError) || early === null) throw e
  }
  // TS cannot see the assignment inside `turn`.
  const answered = (value ?? early) as T | null
  if (answered === null) throw new LlmError('upstream LLM gave no answer', 502)
  return { value: answered, toolCalls }
}

export type ChatCall = { id: string; name: string; args: Record<string, unknown> }

// A chat response's text as it arrives, then — unless stopped or cut off — the stored
// response a next call continues from and the calls it asks for.
export type ChatStreamEvent = { type: 'text'; text: string } | { type: 'completed'; responseId: string; calls: ChatCall[] }

export type ChatRequest = {
  instructions: string
  input: ResponseInputItem[]
  // The stored response the input continues; null sends the whole context.
  previousResponseId: string | null
  tools: FunctionTool[]
  // Stopping is not a failure: the stream ends where the answer stands.
  signal: AbortSignal
}

function callsOf(call: OpenAICall, response: Response): ChatCall[] {
  return response.output.flatMap((o) => {
    if (o.type !== 'function_call') return []
    try {
      return [{ id: o.call_id, name: o.name, args: JSON.parse(o.arguments) as Record<string, unknown> }]
    } catch {
      console.error('OpenAI tool call arguments did not parse', { op: call.op, name: o.name, head: o.arguments.slice(0, 300) })
      throw new LlmError('upstream LLM returned a malformed tool call', 502)
    }
  })
}

// Stored (30 days) so the next call, within the turn or the next one, sends
// only what came after it.
export async function* streamOpenAIChat(args: OpenAICall & ChatRequest): AsyncGenerator<ChatStreamEvent> {
  if (args.signal.aborted) return
  const client = clientOf(args)
  const deadline = AbortSignal.timeout(args.timeoutMs)
  const startedAt = Date.now()
  try {
    const stream = await client.responses.create(
      {
        model: args.model,
        instructions: args.instructions,
        input: args.input,
        previous_response_id: args.previousResponseId,
        tools: args.tools,
        store: true,
        stream: true,
        // A long thread drops its oldest items rather than failing.
        truncation: 'auto',
        // A person waits on every answer.
        reasoning: { effort: 'low' },
        max_output_tokens: args.maxOutputTokens,
      },
      { signal: AbortSignal.any([deadline, args.signal]) },
    )
    for await (const event of stream) {
      switch (event.type) {
        case 'response.output_text.delta':
          yield { type: 'text', text: event.delta }
          break
        case 'response.completed':
          await recordOpenAIUsage(args, event.response, 'default', Date.now() - startedAt)
          yield { type: 'completed', responseId: event.response.id, calls: callsOf(args, event.response) }
          return
        // Cut off (the output cap): the person has read the text, so it stands
        // like a stopped answer; the response is not continued.
        case 'response.incomplete':
          await recordOpenAIUsage(args, event.response, 'default', Date.now() - startedAt)
          console.warn('OpenAI response incomplete', { op: args.op, reason: event.response.incomplete_details?.reason })
          return
        case 'response.failed':
          await recordOpenAIUsage(args, event.response, 'default', Date.now() - startedAt)
          console.error('OpenAI response failed', { op: args.op, code: event.response.error?.code, detail: event.response.error?.message })
          throw new LlmError('upstream LLM response failed', 502)
      }
    }
    if (!args.signal.aborted) {
      console.error('OpenAI stream ended without a final event', { op: args.op })
      throw new LlmError('upstream LLM stream ended early', 502)
    }
  } catch (e) {
    if (args.signal.aborted) return
    if (e instanceof LlmError) throw e
    throw toLlmError(e, args, 'default', args.timeoutMs, deadline, Date.now() - startedAt)
  }
}

export type FileUpload = {
  apiKey: string
  filename: string
  mimeType: string
  bytes: Uint8Array
  expiresInSeconds: number
}

// The provider's copy and the moment it drops it.
export type UploadedFile = { fileId: string; expiresAt: Date }

const FILE_UPLOAD_TIMEOUT_MS = 60_000

export async function uploadOpenAIFile(args: FileUpload): Promise<UploadedFile> {
  const client = new OpenAI({ apiKey: args.apiKey, maxRetries: 0 })
  try {
    const file = await client.files.create(
      {
        file: await toFile(args.bytes, args.filename, { type: args.mimeType }),
        purpose: 'user_data',
        expires_after: { anchor: 'created_at', seconds: args.expiresInSeconds },
      },
      { signal: AbortSignal.timeout(FILE_UPLOAD_TIMEOUT_MS) },
    )
    const expiresAt = file.expires_at === undefined ? Date.now() + args.expiresInSeconds * 1000 : file.expires_at * 1000
    return { fileId: file.id, expiresAt: new Date(expiresAt) }
  } catch (e) {
    const status = e instanceof OpenAI.APIError ? (e.status ?? 502) : 502
    console.error('OpenAI file upload failed', { status, detail: e instanceof Error ? e.message : String(e) })
    throw new LlmError('upstream LLM file upload failed', status)
  }
}
