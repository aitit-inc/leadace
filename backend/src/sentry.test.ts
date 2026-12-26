import { describe, expect, it } from 'vitest'
import type { ErrorEvent } from '@sentry/cloudflare'
import { sentryOptions } from './sentry'

describe('sentryOptions beforeSend', () => {
  it('drops request headers, cookies and body', () => {
    const { beforeSend } = sentryOptions('https://k@o.ingest.sentry.io/1', 'test')
    const event: ErrorEvent = {
      type: undefined,
      request: {
        url: 'https://api.example.com/chat/threads/t1/live',
        headers: {
          authorization: 'Bearer jwt',
          'sec-websocket-protocol': 'leadace, jwt',
          cookie: 'sb=jwt',
        },
        cookies: { sb: 'jwt' },
        data: '{"message":"hi"}',
      },
    }
    const sent = beforeSend?.(event, {})
    expect(sent).toEqual({
      type: undefined,
      request: { url: 'https://api.example.com/chat/threads/t1/live' },
    })
  })
})
