import { describe, it, expect } from 'vitest'
import { firstContactStats, firstEmailsIn, type Reply, type Send } from './first-contact'

const now = new Date('2026-12-08T00:00:00Z')
const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000)
const send = (prospectId: number, ago: number, over: Partial<Send> = {}): Send => ({
  prospectId,
  sentAt: daysAgo(ago),
  channel: 'email',
  variantId: 'x',
  strategy: 'web',
  origin: 'found',
  ...over,
})
const reply = (prospectId: number, over: Partial<Reply> = {}): Reply => ({ prospectId, responseType: 'reply', reason: null, landingOptOut: false, ...over })
const window = { fromDaysAgo: 60, toDaysAgo: 7 }

describe('firstEmailsIn', () => {
  it('keeps each prospect’s earliest send, whatever the input order', () => {
    const firsts = firstEmailsIn([send(1, 10), send(1, 20, { variantId: 'y' }), send(1, 15)], window, now)
    expect(firsts).toEqual([send(1, 20, { variantId: 'y' })])
  })

  it('drops a prospect whose first send is before the window, even with a follow-up inside it', () => {
    expect(firstEmailsIn([send(1, 70), send(1, 30)], window, now)).toEqual([])
  })

  it('drops a prospect first reached on another channel, even when first emailed inside the window', () => {
    expect(firstEmailsIn([send(1, 40, { channel: 'form' }), send(1, 30)], window, now)).toEqual([])
  })

  it('includes the start bound and excludes the end bound', () => {
    expect(firstEmailsIn([send(1, 60), send(2, 7)], window, now).map((s) => s.prospectId)).toEqual([1])
  })
})

describe('firstContactStats', () => {
  it('counts a prospect once, replied when any of its sends drew a reply, under its first email’s buckets', () => {
    const stats = firstContactStats(
      [
        send(1, 30),
        send(1, 20, { variantId: 'y' }),
        send(2, 30),
        send(3, 30, { variantId: 'y', origin: 'brought_in', strategy: null }),
      ],
      [reply(1), reply(3), reply(99)],
      window,
      now,
    )
    expect(stats).toMatchObject({ fromDaysAgo: 60, toDaysAgo: 7, prospects: 3, responses: 2, rate: 66.7 })
    expect(stats.byVariant).toEqual([
      { variantId: 'x', prospects: 2, responses: 1, rate: 50 },
      { variantId: 'y', prospects: 1, responses: 1, rate: 100 },
    ])
    expect(stats.byStrategy).toEqual([
      { strategy: 'web', prospects: 2, responses: 1, rate: 50 },
      { strategy: null, prospects: 1, responses: 1, rate: 100 },
    ])
    expect(stats.byOrigin).toEqual([
      { origin: 'found', prospects: 2, responses: 1, rate: 50 },
      { origin: 'brought_in', prospects: 1, responses: 1, rate: 100 },
    ])
  })

  it('counts a prospect whose only answers are opt-outs, bounces or auto-replies as not answered', () => {
    const stats = firstContactStats(
      [send(1, 30), send(2, 30), send(3, 30), send(4, 30), send(5, 30), send(6, 30)],
      [
        reply(1, { responseType: 'rejection', reason: 'unsubscribe_request' }),
        reply(1, { responseType: 'rejection', reason: 'unsubscribe_request' }),
        reply(2, { responseType: 'bounce' }),
        reply(2, { responseType: 'auto_reply' }),
        reply(3, { responseType: 'rejection', reason: 'unsubscribe_request' }),
        reply(3, { responseType: 'rejection', reason: 'wrong_timing' }),
        reply(4, { responseType: 'rejection', reason: null }),
        reply(5, { responseType: 'rejection', reason: 'not_relevant', landingOptOut: true }),
        reply(6, { responseType: 'rejection', reason: 'not_relevant', landingOptOut: true }),
        reply(6, { responseType: 'rejection', reason: 'wrong_timing' }),
      ],
      window,
      now,
    )
    expect(stats).toMatchObject({ prospects: 6, responses: 3, rate: 50 })
  })

  it('reads zero, not NaN, on an empty window', () => {
    expect(firstContactStats([], [], window, now)).toMatchObject({ prospects: 0, responses: 0, rate: 0, byVariant: [] })
  })
})
