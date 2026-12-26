import { describe, expect, it } from 'vitest'
import { countReached, discoveryYield, JUDGE_WAVE, judgeOrder, MAX_DISCOVERY_PASSES, nextCycleStep, nextDiscoverPass, nextJudgeWave } from './cycle-plan'

const base = { want: 20, deliverable: 0, mailboxLeft: null, last: null, discovery: null, passes: 0 } as const

describe('nextCycleStep', () => {
  it('writes to the list first, no more than the day still wants', () => {
    expect(nextCycleStep({ ...base, deliverable: 50 })).toEqual({ kind: 'draft', count: 20 })
    expect(nextCycleStep({ ...base, deliverable: 4 })).toEqual({ kind: 'draft', count: 4 })
  })
  it('searches for what is still wanted once the list runs out', () => {
    expect(nextCycleStep({ ...base, want: 16, last: { kind: 'draft', produced: 4, failed: 0 } })).toEqual({ kind: 'discover', count: 16 })
  })
  it('searches when the list is not empty but its last round wrote to no one', () => {
    expect(nextCycleStep({ ...base, deliverable: 40, last: { kind: 'draft', produced: 0, failed: 0 } })).toEqual({ kind: 'discover', count: 20 })
  })
  it('writes to what a pass found, and stops when a pass found nothing new', () => {
    expect(nextCycleStep({ ...base, deliverable: 3, last: { kind: 'discover', deliverableBefore: 0 } })).toEqual({ kind: 'draft', count: 3 })
    expect(nextCycleStep({ ...base, deliverable: 40, last: { kind: 'discover', deliverableBefore: 40 } })).toEqual({ kind: 'stop', stop: { kind: 'dry' } })
  })
  it('stops once the day has what it wants', () => {
    expect(nextCycleStep({ ...base, want: 0, deliverable: 40 })).toEqual({ kind: 'stop', stop: { kind: 'reached' } })
  })
  it('says why when it cannot search', () => {
    expect(nextCycleStep({ ...base, discovery: 'no_strategies' })).toEqual({ kind: 'stop', stop: { kind: 'no_discovery', why: 'no_strategies' } })
    expect(nextCycleStep({ ...base, deliverable: 9, discovery: { paused: 'allowance used' }, last: { kind: 'draft', produced: 0, failed: 3 } })).toEqual({ kind: 'stop', stop: { kind: 'list_spent', failed: 3 } })
  })
  it('keeps writing while the mailboxes have any send left', () => {
    expect(nextCycleStep({ ...base, deliverable: 50, mailboxLeft: 1 })).toEqual({ kind: 'draft', count: 20 })
  })
  it('stops instead of searching once the mailboxes are spent', () => {
    expect(nextCycleStep({ ...base, deliverable: 40, mailboxLeft: 0, last: { kind: 'draft', produced: 0, failed: 3 } })).toEqual({ kind: 'stop', stop: { kind: 'mailbox' } })
  })
  it('stops a runaway day at the pass cap', () => {
    expect(nextCycleStep({ ...base, passes: MAX_DISCOVERY_PASSES, last: { kind: 'draft', produced: 1, failed: 0 } })).toEqual({ kind: 'stop', stop: { kind: 'pass_cap' } })
  })
})

describe('nextDiscoverPass', () => {
  const after = (...registeredByPass: number[]) => nextDiscoverPass({ wanted: 3, registeredByPass, paused: false })

  it('searches again for what is still wanted', () => {
    expect(after(1)).toEqual({ count: 2 })
    expect(after(1, 0, 1)).toEqual({ count: 1 })
  })
  it('ends once the count is registered', () => {
    expect(after(3)).toBeNull()
    expect(after(2, 3)).toBeNull()
  })
  it('looks once more after a pass that registered nothing', () => {
    expect(after(0)).toEqual({ count: 3 })
    expect(after(1, 0)).toEqual({ count: 2 })
  })
  it('ends after passes in a row that registered nothing', () => {
    expect(after(0, 0)).toBeNull()
    expect(after(1, 0, 0)).toBeNull()
  })
  it('counts dry passes from the last one that registered', () => {
    expect(after(0, 1, 0)).toEqual({ count: 2 })
  })
  it('ends at the pass cap', () => {
    const passes = Array.from({ length: MAX_DISCOVERY_PASSES }, (_, i) => (i % 2 === 0 ? 1 : 0))
    expect(nextDiscoverPass({ wanted: 10, registeredByPass: passes.slice(0, -1), paused: false })).not.toBeNull()
    expect(nextDiscoverPass({ wanted: 10, registeredByPass: passes, paused: false })).toBeNull()
  })
  it('ends when discovery is paused', () => {
    expect(nextDiscoverPass({ wanted: 3, registeredByPass: [1], paused: true })).toBeNull()
  })
})

describe('judgeOrder', () => {
  it('puts the best priority first and keeps the order found within one', () => {
    const found = [{ name: 'a', priority: 3 }, { name: 'b', priority: 1 }, { name: 'c', priority: 5 }, { name: 'd', priority: 1 }, { name: 'e', priority: 3 }]
    expect(judgeOrder(found).map((c) => c.name)).toEqual(['b', 'd', 'a', 'e', 'c'])
    expect(found.map((c) => c.name)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })
})

describe('nextJudgeWave', () => {
  it('judges a wave while the count is short', () => {
    expect(nextJudgeWave({ wanted: 3, registered: 2, pending: 20 })).toBe(JUDGE_WAVE)
    expect(nextJudgeWave({ wanted: 3, registered: 0, pending: 4 })).toBe(4)
  })
  it('ends once the count is registered, whatever is left', () => {
    expect(nextJudgeWave({ wanted: 3, registered: 3, pending: 20 })).toBe(0)
    expect(nextJudgeWave({ wanted: 3, registered: 4, pending: 20 })).toBe(0)
  })
  it('ends when no candidate is left', () => {
    expect(nextJudgeWave({ wanted: 3, registered: 1, pending: 0 })).toBe(0)
  })
  it('judges every candidate when no count is asked for', () => {
    expect(nextJudgeWave({ wanted: null, registered: 50, pending: 9 })).toBe(JUDGE_WAVE)
    expect(nextJudgeWave({ wanted: null, registered: 50, pending: 0 })).toBe(0)
  })
})

describe('countReached', () => {
  it('is filled at the count and past it, never before', () => {
    expect(countReached(3, 2)).toBe(false)
    expect(countReached(3, 3)).toBe(true)
    expect(countReached(3, 4)).toBe(true)
    expect(countReached(0, 0)).toBe(true)
  })
  it('is never filled when no count is asked for', () => {
    expect(countReached(null, 500)).toBe(false)
  })
})

describe('discoveryYield', () => {
  const pass = (returned: number, fresh: number, registered: number, relisted = 0) => ({ on: '2026-12-16', returned, fresh, relisted, registered, withEmail: registered })

  it('is null before any pass', () => {
    expect(discoveryYield([])).toBeNull()
  })

  it('counts dry passes since the last that registered', () => {
    expect(discoveryYield([pass(9, 4, 0), pass(12, 6, 2), pass(5, 0, 0), pass(0, 0, 0)])?.dryStreak).toBe(2)
    expect(discoveryYield([pass(3, 1, 0), pass(0, 0, 0)])?.dryStreak).toBe(2)
    expect(discoveryYield([pass(0, 0, 0), pass(8, 3, 1)])).toEqual({ dryStreak: 0, latest: 'registered' })
  })

  it('tells why the latest pass ran dry', () => {
    expect(discoveryYield([pass(0, 0, 0)])?.latest).toBe('none_returned')
    expect(discoveryYield([pass(14, 0, 0)])?.latest).toBe('all_known')
    expect(discoveryYield([pass(14, 2, 0, 2)])?.latest).toBe('all_known')
    expect(discoveryYield([pass(14, 3, 0)])?.latest).toBe('judged_out')
  })
})
