import { and, eq, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import type { Db } from '../db/connection'
import { isUniqueViolation, secretQuery } from '../db/errors'
import { outreachLogs, projects, prospects, responses, sendingIdentities } from '../db/schema'
import { asSendingIdentityId, asTenantId, type TenantId } from '../domain/ids'
import { hasReplyReadScope, parseSendingIdentitySecret } from '../domain/sending-identity'
import {
  AWAITING_ANSWER,
  attributeReply,
  awaitsAnswer,
  normalizeEmailForMatch,
  sameDomainCandidates,
  toInboundReply,
  type Attribution,
  type AwaitingAnswer,
  type CapturedReply,
  type InboundReply,
  type OutreachCandidate,
} from '../domain/reply'
import { classifyDeterministically, leadingUnquotedText, type ReplyClassification } from '../domain/reply-classify'
import { REAPPROACH_REASONS } from '../domain/rejection-feedback'
import { getGmailAccessToken } from '../auth/google'
import { gmailAnsweredAt, pollGmailInbox } from './gmail-poll'
import { pollImapInbox } from './imap-poll'
import { classifyReply, matchSameDomainReply } from './reply-classify'
import type { LlmEnv } from './llm'
import { notify, notifyCtxOf, type NotifyEnv } from './notifications'
import { projectLink } from '../domain/notifications'
import { withPaidCallScope } from './paid-calls'
import { recordResponse, type RecordResponseInput } from './responses'
import { draftAnswer, recordAnswer } from './answers'

type ReplyIngestEnv = LlmEnv & NotifyEnv & { DATABASE_URL: string }

// A fixed lookback re-polled every run + dedup by source_message_id, NOT a
// last_polled_at cursor: provider SEARCH is only date-granular, so a cursor would
// drop a reply still unattributed or whose record failed once the UTC day rolled.
const POLL_LOOKBACK_DAYS = 7
const ATTRIBUTION_WINDOW_DAYS = 30
// Bounds the prompt when many recipients share one domain.
const MAX_SAME_DOMAIN_CANDIDATES = 5
const MAX_MESSAGES_PER_POLL = 50
const DAY_MS = 24 * 60 * 60 * 1000
// Cap stored content: a reply's meaningful text is short and top-posted, but a
// parsed body (quoted history, signatures, or a raw multipart fallback) can be
// huge. 4k matches the slice fed to the classifier.
const MAX_CONTENT_CHARS = 4_000
// The bell shows a notification's whole body.
const MAX_NOTICE_EXCERPT_CHARS = 300

export type ReplyIngestSummary = {
  identitiesPolled: number
  identitiesSkipped: number
  pollErrors: number
  recorded: number
  deduped: number
  unattributed: number
  recordErrors: number
  // Per-poll snapshots like `unattributed`.
  sameDomainJudged: number
  sameDomainMatched: number
  identitiesAuthRevoked: number
}

type IdentityRow = {
  tenant_id: string
  identity_id: string
  provider: 'gmail_oauth' | 'smtp_imap'
  from_email: string
  scope: string | null
  last_polled_at: string | null
}

// Clamp into record_response's accepted [now-7d, now] so a forged/skewed Date
// can't shift next_outreach_after; `now` is injected so this stays pure, and an
// invalid Date falls back to `now` rather than throwing.
export function clampReceivedAt(d: Date, now: number): string {
  const ms = d.getTime()
  const t = Number.isNaN(ms) ? now : Math.min(now, Math.max(now - 7 * DAY_MS, ms))
  return new Date(t).toISOString()
}

export function pollCapCutsSinceLastPoll(receivedAts: Date[], cap: number, lastPolledAt: Date): boolean {
  return receivedAts.length >= cap && receivedAts.every((d) => d > lastPolledAt)
}

export function recordFieldsForReply(
  classified: ReplyClassification,
  submittedAtIso: string,
  trusted: boolean,
): Pick<RecordResponseInput, 'responseType' | 'markDoNotContact' | 'rejectionFeedback'> {
  if (classified.responseType === 'unsubscribe') {
    // Only a threaded reply (echoes our Message-ID, unforgeable) may ratchet
    // cross-project do_not_contact — same spoof gate as the bounce path.
    if (!trusted) return { responseType: 'rejection', markDoNotContact: false }
    return {
      responseType: 'rejection',
      markDoNotContact: true,
      rejectionFeedback: {
        version: 1,
        primary_reason: 'unsubscribe_request',
        submitted_at: submittedAtIso,
      },
    }
  }
  // No trust gate: no reason a reply carries forces do_not_contact; the
  // rejection-cycle DNC ratchet applies to trusted and untrusted mail alike.
  if (classified.responseType === 'rejection') {
    const { reason, quote } = classified.rejection
    return {
      responseType: 'rejection',
      markDoNotContact: false,
      rejectionFeedback: {
        version: 1,
        primary_reason: reason,
        ...(quote ? { free_text: quote } : {}),
        // A no over timing or budget is a "later" with no date: the project's default window applies.
        ...(REAPPROACH_REASONS.includes(reason) ? { preferred_recontact_window: 'unspecified' as const } : {}),
        submitted_at: submittedAtIso,
      },
    }
  }
  return { responseType: classified.responseType, markDoNotContact: false }
}

// Replies to a Send-As alias land in the parent's inbox, so the parent's poll
// owns the alias's sends too.
function sentFromMailbox(db: Db, tenantId: TenantId, identityId: string) {
  return or(
    eq(outreachLogs.sendingIdentityId, identityId),
    inArray(
      outreachLogs.sendingIdentityId,
      db
        .select({ identityId: sendingIdentities.identityId })
        .from(sendingIdentities)
        .where(and(eq(sendingIdentities.tenantId, tenantId), eq(sendingIdentities.parentIdentityId, identityId))),
    ),
  )
}

async function loadCandidates(
  db: Db,
  tenantId: TenantId,
  identityId: string,
): Promise<OutreachCandidate[]> {
  const cutoff = new Date(Date.now() - ATTRIBUTION_WINDOW_DAYS * DAY_MS)
  const rows = await db
    .select({
      outreachLogId: outreachLogs.id,
      prospectEmail: prospects.email,
      sentAt: outreachLogs.sentAt,
      messageId: outreachLogs.messageId,
    })
    .from(outreachLogs)
    .innerJoin(prospects, eq(prospects.id, outreachLogs.prospectId))
    .where(
      and(
        eq(outreachLogs.tenantId, tenantId),
        sentFromMailbox(db, tenantId, identityId),
        eq(outreachLogs.channel, 'email'),
        eq(outreachLogs.status, 'sent'),
        gte(outreachLogs.sentAt, cutoff),
        isNotNull(prospects.email),
      ),
    )
  return rows.flatMap((r) =>
    r.prospectEmail
      ? [{ outreachLogId: r.outreachLogId, prospectEmail: r.prospectEmail, sentAt: r.sentAt, messageId: r.messageId }]
      : [],
  )
}

// A person wrote and nothing answers them: a bounce, auto-reply, opt-out or
// decline is settled by its record. Best-effort — the reply is recorded either way.
async function notifyReplyToAnswer(
  db: Db,
  env: ReplyIngestEnv,
  tenantId: TenantId,
  inbox: string,
  outreachLogId: number,
  reply: InboundReply,
  responseType: AwaitingAnswer,
  draft: string | null,
): Promise<void> {
  try {
    const [row] = await db
      .select({ prospect: prospects.name, prospectId: prospects.id, project: projects.name, projectId: projects.id })
      .from(outreachLogs)
      .innerJoin(prospects, eq(prospects.id, outreachLogs.prospectId))
      .innerJoin(projects, eq(projects.id, outreachLogs.projectId))
      .where(and(eq(outreachLogs.tenantId, tenantId), eq(outreachLogs.id, outreachLogId)))
      .limit(1)
    if (!row) return
    const text = leadingUnquotedText(reply.bodyText) || reply.subject || '(no text)'
    const result = await notify((fn) => fn(db), tenantId, notifyCtxOf(env), {
      category: 'lead',
      reference: `reply:${reply.messageId}`,
      subject: `${responseType === 'meeting_request' ? 'Meeting request' : 'Reply'} from ${row.prospect}`,
      body: [
        `${row.prospect} (project ${row.project}) wrote back to ${inbox}.`,
        '',
        `From: ${reply.fromEmail}`,
        '',
        text.length > MAX_NOTICE_EXCERPT_CHARS ? text.slice(0, MAX_NOTICE_EXCERPT_CHARS) + ' …' : text,
        '',
        ...(draft
          ? ['Ace drafted an answer. Edit it if you like and send it from LeadAce:', '', draft]
          : ['Answer it from LeadAce or from that inbox.']),
      ].join('\n'),
      link: projectLink(row.projectId, `/prospects/${row.prospectId}`),
    })
    if (!result.ok) console.warn(`[reply-ingest] reply notification failed msg=${reply.messageId}: ${result.error}`)
  } catch (e) {
    console.warn(`[reply-ingest] reply notification threw msg=${reply.messageId}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// The tenant answering a prospect's thread from another of its mailboxes is
// not the prospect's response.
async function ownAddresses(db: Db, tenantId: TenantId): Promise<Set<string>> {
  const rows = await db
    .select({ email: sendingIdentities.fromEmail })
    .from(sendingIdentities)
    .where(eq(sendingIdentities.tenantId, tenantId))
  return new Set(rows.map((r) => normalizeEmailForMatch(r.email)))
}

async function alreadyRecorded(
  db: Db,
  tenantId: TenantId,
  messageIds: string[],
): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set()
  const rows = await db
    .select({ id: responses.sourceMessageId })
    .from(responses)
    .where(and(eq(responses.tenantId, tenantId), inArray(responses.sourceMessageId, messageIds)))
  return new Set(rows.flatMap((r) => (r.id ? [r.id] : [])))
}

// We mail info@ and a colleague answers from their own address: neither the
// thread nor the From matches.
async function matchBySameDomain(
  db: Db,
  env: ReplyIngestEnv,
  tenantId: TenantId,
  identityId: string,
  reply: InboundReply,
  candidates: OutreachCandidate[],
  now: Date,
  summary: ReplyIngestSummary,
): Promise<Attribution | null> {
  const pool = sameDomainCandidates(reply.fromEmail, candidates, ATTRIBUTION_WINDOW_DAYS, now, MAX_SAME_DOMAIN_CANDIDATES)
  if (pool.length === 0) return null
  summary.sameDomainJudged++

  const rows = await db
    .select({ outreachLogId: outreachLogs.id, subject: outreachLogs.subject, body: outreachLogs.body })
    .from(outreachLogs)
    .where(and(eq(outreachLogs.tenantId, tenantId), inArray(outreachLogs.id, pool.map((c) => c.outreachLogId))))
  const byId = new Map(rows.map((r) => [r.outreachLogId, r]))
  const sent = pool.flatMap((c) => {
    const row = byId.get(c.outreachLogId)
    return row ? [{ outreachLogId: c.outreachLogId, recipient: c.prospectEmail, sentAt: c.sentAt, subject: row.subject, body: row.body }] : []
  })

  const verdict = await matchSameDomainReply(env, { fromEmail: reply.fromEmail, subject: reply.subject, bodyText: leadingUnquotedText(reply.bodyText) }, sent)
  if (verdict === null) return null
  summary.sameDomainMatched++
  console.log(`[reply-ingest] same-domain match identity=${identityId} msg=${reply.messageId} outreach=${verdict.outreachLogId}: ${verdict.reason}`)
  return { outreachLogId: verdict.outreachLogId, binding: 'domain' }
}

// The Gmail token also serves the answer check that follows the poll.
type CaptureResult =
  | { ok: true; replies: CapturedReply[]; gmailAccessToken: string | null }
  | { ok: false; detail: string; authRevoked: boolean }

async function capture(
  db: Db,
  tenantId: TenantId,
  identity: IdentityRow,
  env: ReplyIngestEnv,
  since: Date,
  secretText: string,
): Promise<CaptureResult> {
  const secret = parseSendingIdentitySecret(identity.provider, secretText)
  if (secret.provider === 'smtp_imap') {
    const polled = await pollImapInbox(
      { host: secret.imapHost, port: secret.imapPort, username: secret.username, appPassword: secret.appPassword },
      since,
      MAX_MESSAGES_PER_POLL,
    )
    return polled.ok ? { ...polled, gmailAccessToken: null } : { ...polled, authRevoked: false }
  }
  const token = await getGmailAccessToken(db, {
    tenantId,
    credentialIdentityId: asSendingIdentityId(identity.identity_id),
    refreshToken: secret.refreshToken,
    encryptionKey: env.GMAIL_TOKEN_ENCRYPTION_KEY,
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
  })
  if (!token.ok) {
    return token.rejection === 'revoked'
      ? { ok: false, detail: token.detail, authRevoked: true }
      : { ok: false, detail: `Blocked by the Google Workspace admin: ${token.detail}`, authRevoked: false }
  }
  const polled = await pollGmailInbox(token.accessToken, since, MAX_MESSAGES_PER_POLL)
  return polled.ok ? { ...polled, gmailAccessToken: token.accessToken } : { ...polled, authRevoked: false }
}

// A failure string can embed a full server response.
const MAX_POLL_ERROR_CHARS = 500

// COALESCE keeps the streak start.
async function markPollFailed(
  db: Db,
  tenantId: TenantId,
  identityId: string,
  detail: string,
): Promise<void> {
  await db
    .update(sendingIdentities)
    .set({
      pollFailingSince: sql`COALESCE(${sendingIdentities.pollFailingSince}, now())`,
      lastPollError: detail.slice(0, MAX_POLL_ERROR_CHARS),
    })
    .where(and(eq(sendingIdentities.tenantId, tenantId), eq(sendingIdentities.identityId, identityId)))
}

// Two Gmail calls per reply checked; past the cap a random sample, so every
// waiting reply comes up within a few polls.
const MAX_ANSWER_CHECKS = 25

// A reply in this mailbox waits until the mailbox sends a later message in its
// thread. Best-effort: an unchecked or failed one is checked again next poll.
async function settleAnswered(db: Db, tenantId: TenantId, identityId: string, accessToken: string): Promise<void> {
  const waiting = await db
    .select({ id: responses.id, messageId: responses.sourceMessageId, receivedAt: responses.receivedAt })
    .from(responses)
    .innerJoin(outreachLogs, eq(outreachLogs.id, responses.outreachLogId))
    .where(
      and(
        eq(responses.tenantId, tenantId),
        inArray(responses.responseType, [...AWAITING_ANSWER]),
        isNull(responses.answeredAt),
        isNotNull(responses.sourceMessageId),
        sentFromMailbox(db, tenantId, identityId),
      ),
    )
    .orderBy(sql`random()`)
    .limit(MAX_ANSWER_CHECKS)
  for (const reply of waiting) {
    if (!reply.messageId) continue
    try {
      const answeredAt = await gmailAnsweredAt(accessToken, reply.messageId, reply.receivedAt)
      if (!answeredAt) continue
      await db
        .update(responses)
        .set({ answeredAt })
        .where(and(eq(responses.tenantId, tenantId), eq(responses.id, reply.id), isNull(responses.answeredAt)))
    } catch (e) {
      console.warn(`[reply-ingest] answer check failed identity=${identityId} response=${reply.id}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

async function markPollSucceeded(db: Db, tenantId: TenantId, identityId: string): Promise<void> {
  await db
    .update(sendingIdentities)
    .set({ lastPolledAt: new Date(), pollFailingSince: null, lastPollError: null })
    .where(and(eq(sendingIdentities.tenantId, tenantId), eq(sendingIdentities.identityId, identityId)))
}

async function ingestIdentity(
  db: Db,
  env: ReplyIngestEnv,
  identity: IdentityRow,
  summary: ReplyIngestSummary,
): Promise<void> {
  const tenantId = asTenantId(identity.tenant_id)
  if (identity.provider === 'gmail_oauth' && !hasReplyReadScope(identity.scope)) {
    summary.identitiesSkipped++
    return
  }

  const since = new Date(Date.now() - POLL_LOOKBACK_DAYS * DAY_MS)

  // Decrypt per-identity (inside this scope, under the caller's per-identity
  // catch) so one undecryptable secret fails only this identity, not the run.
  const [secretRow] = await secretQuery(db.execute<{ secret: string | null }>(sql`
    SELECT pgp_sym_decrypt(secret, ${env.GMAIL_TOKEN_ENCRYPTION_KEY})::text AS secret
    FROM sending_identities
    WHERE tenant_id = ${identity.tenant_id} AND identity_id = ${identity.identity_id}
  `))
  if (!secretRow?.secret) {
    summary.pollErrors++
    await markPollFailed(db, tenantId, identity.identity_id, 'stored secret could not be decrypted')
    console.error(`[reply-ingest] secret unavailable identity=${identity.identity_id}`)
    return
  }

  const polled = await capture(db, tenantId, identity, env, since, secretRow.secret)
  if (!polled.ok) {
    summary.pollErrors++
    if (polled.authRevoked) summary.identitiesAuthRevoked++
    await markPollFailed(db, tenantId, identity.identity_id, polled.detail)
    console.error(`[reply-ingest] poll failed identity=${identity.identity_id} provider=${identity.provider} authRevoked=${polled.authRevoked}: ${polled.detail}`)
    return
  }
  summary.identitiesPolled++
  if (polled.gmailAccessToken) await settleAnswered(db, tenantId, identity.identity_id, polled.gmailAccessToken)
  const lastPolledAt = identity.last_polled_at ? new Date(identity.last_polled_at) : null
  if (
    lastPolledAt &&
    pollCapCutsSinceLastPoll(polled.replies.map((r) => r.receivedAt), MAX_MESSAGES_PER_POLL, lastPolledAt)
  ) {
    console.warn(
      `[reply-ingest] ${MAX_MESSAGES_PER_POLL}-message cap cut into the window since the last poll (${lastPolledAt.toISOString()}) identity=${identity.identity_id}; messages in between were not fetched`,
    )
  }

  const own = await ownAddresses(db, tenantId)
  const inbound = polled.replies.flatMap((captured) => {
    const reply = toInboundReply(captured)
    return reply && !own.has(normalizeEmailForMatch(reply.fromEmail)) ? [{ captured, reply }] : []
  })
  if (inbound.length === 0) {
    await markPollSucceeded(db, tenantId, identity.identity_id)
    return
  }

  const seen = await alreadyRecorded(db, tenantId, inbound.map((x) => x.reply.messageId))
  const candidates = await loadCandidates(db, tenantId, identity.identity_id)
  const now = new Date()

  for (const { captured, reply } of inbound) {
    const det = classifyDeterministically(captured.email)
    const attribution = attributeReply(reply, candidates, ATTRIBUTION_WINDOW_DAYS, now)

    if (seen.has(reply.messageId)) {
      summary.deduped++
      continue
    }

    // A bounce forces DNC, so it records only when bound to a Message-ID we
    // generated; a sender-only match is forgeable and would hand anyone a
    // spoofed-DNC vector.
    if (det?.responseType === 'bounce' && attribution?.binding !== 'threaded') {
      summary.unattributed++
      continue
    }
    // Only a person's own words are judged: a bounce, auto-reply or reply token
    // carries nothing that says which send it answers.
    const bound =
      attribution ??
      (det === null ? await matchBySameDomain(db, env, tenantId, identity.identity_id, reply, candidates, now, summary) : null)
    if (bound === null) {
      summary.unattributed++
      continue
    }
    const outreachLogId = bound.outreachLogId

    const classified: ReplyClassification =
      det ??
      (await classifyReply(env, { subject: reply.subject, bodyText: leadingUnquotedText(reply.bodyText) })) ??
      { responseType: 'reply', sentiment: 'neutral' }

    const rawContent = reply.bodyText.trim() || reply.subject || '(no text)'
    const content =
      rawContent.length > MAX_CONTENT_CHARS ? rawContent.slice(0, MAX_CONTENT_CHARS) + ' …[truncated]' : rawContent
    const receivedAtIso = clampReceivedAt(reply.receivedAt, now.getTime())
    const input: RecordResponseInput = {
      outreachLogId,
      channel: 'email',
      content,
      sentiment: classified.sentiment,
      ...recordFieldsForReply(classified, receivedAtIso, bound.binding === 'threaded'),
      receivedAt: receivedAtIso,
      sourceMessageId: reply.messageId,
    }

    try {
      // The cron runs outside the RLS request transaction, so each reply gets its
      // own (record_response does several writes); the unique index backstops a
      // concurrent re-poll.
      const responseId = await db.transaction(async (tx) => {
        const result = await recordResponse(tx as unknown as Db, tenantId, input)
        if (!result.ok) throw new Error(`${result.code}: ${result.error}`)
        const id = result.value.id
        // With the reply, so a re-poll that skips it never leaves it without an answer to send.
        if (id !== undefined && awaitsAnswer(input.responseType)) {
          await recordAnswer(tx as unknown as Db, tenantId, { responseId: id, outreachLogId, reply })
        }
        return id
      })
      summary.recorded++
      seen.add(reply.messageId)
      if (awaitsAnswer(input.responseType)) {
        const draft = responseId === undefined
          ? null
          : await draftAnswer(db, env, tenantId, { responseId, outreachLogId, reply }).catch((e: unknown) => {
              console.warn(`[reply-ingest] answer not drafted msg=${reply.messageId}: ${e instanceof Error ? e.message : String(e)}`)
              return null
            })
        await notifyReplyToAnswer(db, env, tenantId, identity.from_email, outreachLogId, reply, input.responseType, draft)
      }
    } catch (e) {
      if (isUniqueViolation(e)) {
        summary.deduped++
        seen.add(reply.messageId)
        continue
      }
      summary.recordErrors++
      console.error(`[reply-ingest] record failed identity=${identity.identity_id} msg=${reply.messageId}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  await markPollSucceeded(db, tenantId, identity.identity_id)
}

export async function runReplyIngest(db: Db, env: ReplyIngestEnv): Promise<ReplyIngestSummary> {
  const summary: ReplyIngestSummary = {
    identitiesPolled: 0,
    identitiesSkipped: 0,
    pollErrors: 0,
    recorded: 0,
    deduped: 0,
    unattributed: 0,
    recordErrors: 0,
    sameDomainJudged: 0,
    sameDomainMatched: 0,
    identitiesAuthRevoked: 0,
  }

  // A Send-As alias shares its parent's inbox, so only credential-holding rows
  // poll; a revoked grant cannot come back without a reconnect.
  const identities = await db.execute<IdentityRow>(sql`
    SELECT tenant_id, identity_id, provider, from_email, scope, last_polled_at
    FROM sending_identities
    WHERE parent_identity_id IS NULL
      AND auth_revoked_at IS NULL
  `)

  for (const identity of identities) {
    try {
      await withPaidCallScope({ databaseUrl: env.DATABASE_URL, tenantId: asTenantId(identity.tenant_id), personWaits: false }, () => ingestIdentity(db, env, identity, summary))
    } catch (e) {
      summary.pollErrors++
      const detail = e instanceof Error ? e.message : String(e)
      // Thrown paths (Google refresh 5xx) must feed the streak too; best-effort
      // so a DB failure here doesn't kill the remaining identities.
      try {
        await markPollFailed(db, asTenantId(identity.tenant_id), identity.identity_id, detail)
      } catch {}
      console.error(`[reply-ingest] identity ${identity.identity_id} threw: ${detail}`)
    }
  }

  return summary
}
