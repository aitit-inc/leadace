import { describe, expect, it } from 'vitest'
import { noticeEmail, projectLink } from './notifications'

describe('noticeEmail', () => {
  it('arrives only with the switch on and a live Gmail', () => {
    expect(noticeEmail({ switchOn: true, gmail: 'connected' })).toBe('arrives')
    expect(noticeEmail({ switchOn: true, gmail: 'none' })).toBe('gmail_not_connected')
    expect(noticeEmail({ switchOn: true, gmail: 'revoked' })).toBe('gmail_revoked')
  })

  it('names the switch first: connecting Gmail would not make it arrive', () => {
    expect(noticeEmail({ switchOn: false, gmail: 'none' })).toBe('switched_off')
    expect(noticeEmail({ switchOn: false, gmail: 'connected' })).toBe('switched_off')
  })
})

describe('projectLink', () => {
  it('names the project on a path with and without a query', () => {
    expect(projectLink('p 1', '/prospects/7')).toBe('/prospects/7?project=p%201')
    expect(projectLink('p1', '/chat?t=abc')).toBe('/chat?t=abc&project=p1')
  })
})
