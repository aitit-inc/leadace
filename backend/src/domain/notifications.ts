// 'cron' is work nobody watched to its end: a schedule's run, and Ace's answer
// once the jobs of a chat thread are done; 'lead' is a recipient a person
// should answer: a reply the ingest recorded, or a conversation asked for on
// the inquiry page; 'insight' is the cycle digest; the rest is 'general'.
export const NOTIFICATION_CATEGORIES = ['general', 'cron', 'lead', 'insight'] as const
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number]

// What notify_user may file under: the agent reports runs; a lead is the reply
// ingest's and the inquiry page's to announce and an insight the daily cycle's.
export const AGENT_NOTIFICATION_CATEGORIES = ['general', 'cron'] as const satisfies readonly NotificationCategory[]

// Whether a notice reaches the person by email, and what stops it when it
// does not. It goes out from the owner's own Gmail.
export type NoticeEmail = 'arrives' | 'switched_off' | 'gmail_not_connected' | 'gmail_revoked'

export function noticeEmail(input: { switchOn: boolean; gmail: 'connected' | 'revoked' | 'none' }): NoticeEmail {
  if (!input.switchOn) return 'switched_off'
  if (input.gmail === 'none') return 'gmail_not_connected'
  return input.gmail === 'revoked' ? 'gmail_revoked' : 'arrives'
}

// The bell shows this many; older ones are dropped.
export const NOTIFICATIONS_KEPT = 30

// The app shows one project at a time, so a link into one names it.
export function projectLink(projectId: string, path: string): string {
  return `${path}${path.includes('?') ? '&' : '?'}project=${encodeURIComponent(projectId)}`
}
