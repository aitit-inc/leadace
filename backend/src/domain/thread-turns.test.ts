import { describe, expect, it } from 'vitest'
import { answerSince, nextInput, recordSaid, scheduledOutcome } from './thread-turns'

describe('nextInput', () => {
  it('takes an approval before a scheduled instruction', () => {
    expect(nextInput(['c1', 'c2'], ['s1'])).toEqual({ kind: 'confirm', item: 'c1' })
  })

  it('takes a scheduled instruction before the unread', () => {
    expect(nextInput([], ['s1', 's2'])).toEqual({ kind: 'scheduled', item: 's1' })
  })

  it('reads the thread when nothing is queued', () => {
    expect(nextInput([], [])).toEqual({ kind: 'unread' })
  })
})

describe('recordSaid', () => {
  const none = { turn: 0, text: '' }

  it('keeps what a turn that read the thread wrote, trimmed', () => {
    expect(recordSaid(none, 2, true, '  Done.\n')).toEqual({ turn: 2, text: 'Done.' })
  })

  it('ignores what a scheduled turn wrote', () => {
    const said = { turn: 1, text: 'Earlier answer' }
    expect(recordSaid(said, 2, false, 'Started the cycle.')).toBe(said)
  })

  it('ignores an empty message', () => {
    expect(recordSaid(none, 2, true, '  ')).toBe(none)
  })
})

describe('answerSince', () => {
  it('returns the answer of a turn that began after the call', () => {
    expect(answerSince({ turn: 3, text: 'Answer' }, 2)).toBe('Answer')
  })

  it('returns nothing when the answer predates the call', () => {
    expect(answerSince({ turn: 2, text: 'Answer' }, 2)).toBe('')
  })

  it('returns nothing when a scheduled turn ran in between but no reading turn did', () => {
    const before = 2
    const said = recordSaid({ turn: 1, text: 'Old' }, 3, false, 'Scheduled output')
    expect(answerSince(said, before)).toBe('')
  })
})

describe('scheduledOutcome', () => {
  it('counts a run Stop ended as stopped, even when the turn reported an error', () => {
    expect(scheduledOutcome(true, 'The operation was aborted')).toEqual({ kind: 'stopped' })
  })

  it('fails with the turn\'s error', () => {
    expect(scheduledOutcome(false, 'model timed out')).toEqual({ kind: 'failed', reason: 'model timed out' })
  })

  it('ran when the turn reported no error', () => {
    expect(scheduledOutcome(false, null)).toEqual({ kind: 'ran' })
  })
})
