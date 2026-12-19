import { describe, expect, it } from 'vitest'
import { failedInstanceRead, isRecentSignal, JOB_ORIGINS, personWaitsOn, releasesJob, type InstanceState } from './jobs'

describe('isRecentSignal', () => {
  const now = new Date('2026-09-11T15:00:00Z')

  it('keeps an event dated up to 90 calendar days ago, whatever the hour', () => {
    expect(isRecentSignal('2026-07-14: Partnered with the Musashino University EMC', now)).toBe(true)
    expect(isRecentSignal('2026-06-13: Raised a Series A', now)).toBe(true)
    expect(isRecentSignal('2026-09-11: Opened a new campus', now)).toBe(true)
  })

  it('drops an event older than 90 days', () => {
    expect(isRecentSignal('2026-06-12: Raised a Series A', now)).toBe(false)
  })

  it('drops an event dated after today or not dated at the start', () => {
    expect(isRecentSignal('2026-09-12: Opens a new campus', now)).toBe(false)
    expect(isRecentSignal('Raised a Series A on 2026-08-01', now)).toBe(false)
    expect(isRecentSignal('2026-13-40: Garbled date', now)).toBe(false)
  })

  it('drops an impossible calendar date instead of rolling it over', () => {
    const may = new Date('2026-05-01T15:00:00Z')
    expect(isRecentSignal('2026-02-30: Impossible date', may)).toBe(false)
    expect(isRecentSignal('2026-04-31: Impossible date', may)).toBe(false)
    expect(isRecentSignal('2026-04-30: Real date', may)).toBe(true)
  })
})

describe('personWaitsOn', () => {
  it('holds for every job but one a schedule\'s run started', () => {
    expect(JOB_ORIGINS.filter((origin) => !personWaitsOn(origin))).toEqual(['cron'])
  })
})

describe('releasesJob', () => {
  const now = new Date('2026-12-13T22:00:00Z')
  const old = new Date('2026-12-13T21:49:59Z')

  it('releases a row past ten minutes whose instance has ended or is gone', () => {
    for (const state of ['complete', 'errored', 'missing'] as const) {
      expect(releasesJob(old, state, now)).toBe(true)
    }
  })

  it('leaves a terminated instance to the cancel that terminated it', () => {
    expect(releasesJob(old, 'terminated', now)).toBe(false)
  })

  it('keeps a row whose instance may still act, or could not be read', () => {
    const live: InstanceState[] = ['queued', 'running', 'paused', 'waiting', 'waitingForPause', 'rollingBack', 'unknown', 'unreadable']
    for (const state of live) expect(releasesJob(old, state, now)).toBe(false)
  })

  it('keeps a row younger than ten minutes, whose instance may not exist yet', () => {
    expect(releasesJob(new Date('2026-12-13T21:50:01Z'), 'missing', now)).toBe(false)
  })
})

describe('failedInstanceRead', () => {
  it('reads not_found as no instance', () => {
    expect(failedInstanceRead(new Error('instance.not_found'))).toBe('missing')
    expect(failedInstanceRead(new Error('(instance.not_found) Instance does not exist'))).toBe('missing')
  })

  it('reads any other failure as no answer', () => {
    expect(failedInstanceRead(new Error('Network connection lost.'))).toBe('unreadable')
    expect(failedInstanceRead('instance.not_found')).toBe('unreadable')
  })
})
