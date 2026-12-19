import type { Channel, ProspectOrigin, RejectionPrimaryReason, responseTypeEnum } from '../../db/schema'
import { percentOf } from '../dashboard'
import { countableReply } from './reaction'

export type FirstContactWindow = { fromDaysAgo: number; toDaysAgo: number }

export type Send = {
  prospectId: number
  sentAt: Date
  channel: Channel
  variantId: string | null
  strategy: string | null
  origin: ProspectOrigin
}

export type Reply = {
  prospectId: number
  responseType: (typeof responseTypeEnum.enumValues)[number]
  reason: RejectionPrimaryReason | null
  // Written by an opt-out on the inquiry page: its reason is the one picked there.
  landingOptOut: boolean
}

type ReplyBucket = { prospects: number; responses: number; rate: number }

export type FirstContactStats = FirstContactWindow & ReplyBucket & {
  byVariant: Array<{ variantId: string | null } & ReplyBucket>
  byStrategy: Array<{ strategy: string | null } & ReplyBucket>
  byOrigin: Array<{ origin: ProspectOrigin } & ReplyBucket>
}

const DAY_MS = 24 * 60 * 60 * 1000

// A prospect first reached on another channel was not first contacted by the email.
export function firstEmailsIn(sends: readonly Send[], window: FirstContactWindow, now: Date): Send[] {
  const first = new Map<number, Send>()
  for (const send of sends) {
    const held = first.get(send.prospectId)
    if (held === undefined || send.sentAt < held.sentAt) first.set(send.prospectId, send)
  }
  const from = now.getTime() - window.fromDaysAgo * DAY_MS
  const to = now.getTime() - window.toDaysAgo * DAY_MS
  return [...first.values()].filter((s) => s.channel === 'email' && s.sentAt.getTime() >= from && s.sentAt.getTime() < to)
}

function bucketsBy<K>(sends: readonly Send[], replied: ReadonlySet<number>, key: (send: Send) => K): Array<[K, ReplyBucket]> {
  const counts = new Map<K, { prospects: number; responses: number }>()
  for (const send of sends) {
    const held = counts.get(key(send)) ?? { prospects: 0, responses: 0 }
    counts.set(key(send), { prospects: held.prospects + 1, responses: held.responses + (replied.has(send.prospectId) ? 1 : 0) })
  }
  return [...counts]
    .map(([k, c]): [K, ReplyBucket] => [k, { ...c, rate: percentOf(c.responses, c.prospects) }])
    .sort(([, a], [, b]) => b.prospects - a.prospects || b.rate - a.rate)
}

// An opt-out alone is no answer, as in the goal's reply rate: a pushier email
// that draws more opt-outs must not read as a better one.
const isAnswer = (r: Reply): boolean => countableReply(r) && r.reason !== 'unsubscribe_request' && !r.landingOptOut

function answered(replies: readonly Reply[]): Set<number> {
  return new Set(replies.filter(isAnswer).map((r) => r.prospectId))
}

// `replies`: every reply to the project's sends; a reply to a follow-up binds
// to the follow-up, not to the first email, and still counts for the prospect.
export function firstContactStats(sends: readonly Send[], replies: readonly Reply[], window: FirstContactWindow, now: Date): FirstContactStats {
  const replied = answered(replies)
  const firsts = firstEmailsIn(sends, window, now)
  const responses = firsts.filter((s) => replied.has(s.prospectId)).length
  return {
    ...window,
    prospects: firsts.length,
    responses,
    rate: percentOf(responses, firsts.length),
    byVariant: bucketsBy(firsts, replied, (s) => s.variantId).map(([variantId, b]) => ({ variantId, ...b })),
    byStrategy: bucketsBy(firsts, replied, (s) => s.strategy).map(([strategy, b]) => ({ strategy, ...b })),
    byOrigin: bucketsBy(firsts, replied, (s) => s.origin).map(([origin, b]) => ({ origin, ...b })),
  }
}
