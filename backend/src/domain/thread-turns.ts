// What a thread's runner (api/thread-runner.ts) takes next, and what it keeps
// of Ace's words for a finished job's notice.

export type NextInput<C, S> = { kind: 'confirm'; item: C } | { kind: 'scheduled'; item: S } | { kind: 'unread' }

// An approval first: the person is waiting on it. Then a scheduled instruction:
// the cron waits on its outcome. Then whatever the thread holds unread.
export function nextInput<C, S>(confirms: readonly C[], scheduled: readonly S[]): NextInput<C, S> {
  if (confirms.length > 0) return { kind: 'confirm', item: confirms[0] as C }
  if (scheduled.length > 0) return { kind: 'scheduled', item: scheduled[0] as S }
  return { kind: 'unread' }
}

// Stopped: the person ended it, so it is neither a success nor a failure.
export type ScheduledOutcome = { kind: 'ran' } | { kind: 'stopped' } | { kind: 'failed'; reason: string }

export function scheduledOutcome(stopped: boolean, failure: string | null): ScheduledOutcome {
  if (stopped) return { kind: 'stopped' }
  return failure === null ? { kind: 'ran' } : { kind: 'failed', reason: failure }
}

export type Said = { turn: number; text: string }

// Only a turn that read the thread can have answered a notice in it: a
// scheduled turn sees its instruction and nothing else.
export function recordSaid(said: Said, turn: number, readThread: boolean, text: string): Said {
  const t = text.trim()
  return readThread && t ? { turn, text: t } : said
}

export function answerSince(said: Said, before: number): string {
  return said.turn > before ? said.text : ''
}
