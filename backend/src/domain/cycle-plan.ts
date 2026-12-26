import type { DiscoveryPass } from './jobs'

// Why a prospect is reachable: a first touch, a day-scale follow-up, or a
// months-scale re-approach.
export type ReachArm = 'first' | 'followup' | 'recycle'

export type ReachableSnapshot = {
  // First touches the hosted agent can make by itself (email only in send mode).
  deliverable: number
  // First touches left to a browser — the plugin's hands.
  needsHands: number
  // Emails the project's mailboxes can still send today.
  mailboxRemaining: number
  // The project sends as it writes; otherwise drafts wait for review.
  sends: boolean
  // Why outbound cannot run today at all (quota exhausted, no channel
  // enabled); null when the list itself is the only limit. A blocked day
  // neither sends nor replenishes — the list is not the problem.
  blocked: string | null
}

// A runaway-day guard, not a business rule: a search yielding a prospect or
// two per pass would otherwise search all day.
export const MAX_DISCOVERY_PASSES = 6

export type DiscoveryUnavailable = 'no_strategies' | { paused: string }

export type CycleStop =
  | { kind: 'reached' }
  // The list still held prospects, but the last round wrote to none of them.
  | { kind: 'list_spent'; failed: number }
  // A discovery pass left nothing new to reach.
  | { kind: 'dry' }
  | { kind: 'no_discovery'; why: DiscoveryUnavailable }
  | { kind: 'pass_cap' }
  // The mailboxes hit their daily cap mid-day (another project shares them).
  | { kind: 'mailbox' }

export type LastRound = { kind: 'draft'; produced: number; failed: number } | { kind: 'discover'; deliverableBefore: number } | null

export type CycleStep = { kind: 'draft'; count: number } | { kind: 'discover'; count: number } | { kind: 'stop'; stop: CycleStop }

// The day's first touches, one round at a time: write to what the list holds,
// search when it runs out or yields nothing, and stop when there is nothing
// more to reach or nothing left to send with. Cost never stops the day (#531).
export function nextCycleStep(s: {
  want: number
  deliverable: number
  // null: drafts wait for review, so the mailboxes do not bound them.
  mailboxLeft: number | null
  last: LastRound
  discovery: DiscoveryUnavailable | null
  passes: number
}): CycleStep {
  if (s.want <= 0) return { kind: 'stop', stop: { kind: 'reached' } }
  if (s.mailboxLeft !== null && s.mailboxLeft <= 0) return { kind: 'stop', stop: { kind: 'mailbox' } }
  if (s.last?.kind === 'discover' && s.deliverable <= s.last.deliverableBefore) return { kind: 'stop', stop: { kind: 'dry' } }
  const spent = s.last?.kind === 'draft' && s.last.produced === 0 ? s.last : null
  if (s.deliverable > 0 && !spent) return { kind: 'draft', count: Math.min(s.want, s.deliverable) }
  if (s.discovery !== null) {
    return { kind: 'stop', stop: spent ? { kind: 'list_spent', failed: spent.failed } : { kind: 'no_discovery', why: s.discovery } }
  }
  if (s.passes >= MAX_DISCOVERY_PASSES) return { kind: 'stop', stop: { kind: 'pass_cap' } }
  return { kind: 'discover', count: s.want }
}

// One pass that registers nothing is not a spent market: on a new one, a pass
// listed 9 candidates and none fit, where the next run's 13 held 3 (#1238,
// 2026-12-09). Someone asked for these prospects, so the job looks once more.
const DRY_PASSES = 2

// A discover job's count is prospects to register; null ends the job.
// `registeredByPass` holds what each pass so far registered, in order.
export function nextDiscoverPass(s: { wanted: number; registeredByPass: number[]; paused: boolean }): { count: number } | null {
  const left = s.wanted - s.registeredByPass.reduce((sum, n) => sum + n, 0)
  const lastHit = s.registeredByPass.findLastIndex((n) => n > 0)
  const dryPasses = s.registeredByPass.length - 1 - lastHit
  if (left <= 0 || s.paused || dryPasses >= DRY_PASSES || s.registeredByPass.length >= MAX_DISCOVERY_PASSES) return null
  return { count: left }
}

// Where the latest pass ran dry, from what it counted (#1239): nothing came
// up, all that came up is held already, or what came up was judged out.
export type PassYield = 'registered' | 'none_returned' | 'all_known' | 'judged_out'

// `passes` in the order they ran.
export function discoveryYield(passes: DiscoveryPass[]): { dryStreak: number; latest: PassYield } | null {
  const latest = passes.at(-1)
  if (latest === undefined) return null
  const dryStreak = passes.length - 1 - passes.findLastIndex((p) => p.registered > 0)
  const state: PassYield = latest.registered > 0 ? 'registered'
    : latest.returned === 0 ? 'none_returned'
      : latest.fresh === latest.relisted ? 'all_known'
        : 'judged_out'
  return { dryStreak, latest: state }
}

// Workers holds six connections waiting on a response (a seventh queues), and
// a model call waits for its whole answer, so six candidates are the most
// judged side by side.
export const JUDGE_WAVE = 6

// The searcher's best go to judging first; ties keep the order found.
export function judgeOrder<T extends { priority: number }>(candidates: T[]): T[] {
  return [...candidates].sort((a, b) => a.priority - b.priority)
}

// Whether the count asked for is filled: `wanted` is prospects to register,
// null when no count is asked for.
export function countReached(wanted: number | null, registered: number): boolean {
  return wanted !== null && registered >= wanted
}

// How many candidates to judge next; 0 ends the judging.
export function nextJudgeWave(s: { wanted: number | null; registered: number; pending: number }): number {
  return countReached(s.wanted, s.registered) ? 0 : Math.min(JUDGE_WAVE, s.pending)
}
