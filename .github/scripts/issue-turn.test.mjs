import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  closesIssue,
  decideTake,
  hasReadyPr,
  repoPath,
  sortQueue,
  stillTakeable,
  unheldMarks,
  wholeNumber,
} from './issue-turn.mjs'

const now = new Date('2026-12-13T00:00:00Z')
const issue = (number, labels, extra = {}) => ({
  number,
  title: `issue ${number}`,
  createdAt: `2026-12-${String(number).padStart(2, '0')}T00:00:00Z`,
  labels: ['agent-ready', ...labels],
  inProgressSince: null,
  hasReadyPr: false,
  ...extra,
})
const numbers = (issues) => issues.map((i) => i.number)

test('an unmarked issue is free, oldest first', () => {
  const queue = sortQueue([issue(3, []), issue(1, [])], now)
  assert.deepEqual(numbers(queue.free), [1, 3])
  assert.deepEqual(numbers(queue.leftBehind), [])
  assert.deepEqual(numbers(queue.inFlight), [])
})

test('an issue held for the person, a wait or no-agent is in no list', () => {
  const queue = sortQueue(
    [
      issue(1, ['human']),
      issue(2, ['waiting']),
      issue(3, ['no-agent']),
      issue(4, ['human', 'in-progress'], { inProgressSince: '2026-12-01T00:00:00Z' }),
    ],
    now,
  )
  assert.deepEqual(queue, { leftBehind: [], free: [], inFlight: [] })
})

test('a mark under a day old is in flight; at a day it is left behind', () => {
  const queue = sortQueue(
    [
      issue(1, ['in-progress'], { inProgressSince: '2026-12-12T00:00:01Z' }),
      issue(2, ['in-progress'], { inProgressSince: '2026-12-12T00:00:00Z' }),
    ],
    now,
  )
  assert.deepEqual(numbers(queue.inFlight), [1])
  assert.deepEqual(numbers(queue.leftBehind), [2])
})

test('a PR ready for review that closes the issue keeps an old mark in flight', () => {
  const queue = sortQueue(
    [issue(1, ['in-progress'], { inProgressSince: '2026-12-01T00:00:00Z', hasReadyPr: true })],
    now,
  )
  assert.deepEqual(numbers(queue.inFlight), [1])
  assert.deepEqual(numbers(queue.leftBehind), [])
})

test('a draft PR does not count as one that closes the issue', () => {
  assert.equal(hasReadyPr([{ draft: false, body: 'Closes #12' }], 12), true)
  assert.equal(hasReadyPr([{ draft: true, body: 'Closes #12' }], 12), false)
})

test('an old mark no queue lists as left behind is one no one holds', () => {
  const old = { inProgressSince: '2026-12-01T00:00:00Z' }
  const bare = (number, labels, extra) => ({ ...issue(number, labels, extra), labels })
  const unheld = unheldMarks(
    [
      bare(7, ['in-progress'], old),
      bare(1, ['in-progress', 'waiting'], old),
      issue(2, ['in-progress', 'human'], old),
      issue(3, ['in-progress'], old),
      bare(4, ['in-progress'], { inProgressSince: '2026-12-12T00:00:01Z' }),
      bare(5, ['in-progress'], { ...old, hasReadyPr: true }),
      bare(6, ['in-progress', 'no-agent'], old),
      bare(8, ['human']),
      bare(9, ['in-progress', 'plan-first'], old),
    ],
    now,
  )
  assert.deepEqual(numbers(unheld), [1, 2, 7])
})

test('a PR closes an issue only by a closing word and the whole number', () => {
  assert.equal(closesIssue('Closes #12', 12), true)
  assert.equal(closesIssue('fix: #12', 12), true)
  assert.equal(closesIssue('resolved #12.', 12), true)
  assert.equal(closesIssue('Closes #123', 12), false)
  assert.equal(closesIssue('See #12', 12), false)
  assert.equal(closesIssue('close #11, close #12', 12), true)
  assert.equal(closesIssue(null, 12), false)
})

const queueOf = (leftBehind, free, inFlight) => ({
  leftBehind: leftBehind.map((n) => issue(n, [])),
  free: free.map((n) => issue(n, [])),
  inFlight: inFlight.map((n) => issue(n, [])),
})

test('take is refused at the limit of issues in flight, and not below it', () => {
  assert.deepEqual(decideTake(queueOf([], [1], [8]), 1, 2), { take: true, wasLeftBehind: false })
  assert.equal(decideTake(queueOf([], [1], [8, 9]), 1, 2).take, false)
  assert.equal(decideTake(queueOf([1], [], [8, 9]), 1, 2).take, false)
  assert.deepEqual(decideTake(queueOf([], [1], [8, 9]), 1, null), { take: true, wasLeftBehind: false })
})

test('only a free or left-behind issue is taken', () => {
  assert.deepEqual(decideTake(queueOf([1], [2], [3]), 1, null), { take: true, wasLeftBehind: true })
  assert.equal(decideTake(queueOf([1], [2], [3]), 3, null).take, false)
  assert.equal(decideTake(queueOf([1], [2], [3]), 4, null).take, false)
})

test('an issue whose labels changed while the queue was read is not taken', () => {
  assert.equal(stillTakeable(['agent-ready'], 'agent-ready', false), true)
  assert.equal(stillTakeable(['agent-ready', 'in-progress'], 'agent-ready', true), true)
  assert.equal(stillTakeable(['agent-ready', 'no-agent'], 'agent-ready', false), false)
  assert.equal(stillTakeable(['agent-ready', 'human'], 'agent-ready', false), false)
  assert.equal(stillTakeable(['agent-ready', 'in-progress'], 'agent-ready', false), false)
  assert.equal(stillTakeable(['agent-ready'], 'agent-ready', true), false)
  assert.equal(stillTakeable(['waiting'], 'agent-ready', false), false)
})

test('a number argument is digits only', () => {
  assert.equal(wholeNumber('12'), 12)
  assert.equal(wholeNumber('abc'), null)
  assert.equal(wholeNumber('2x'), null)
  assert.equal(wholeNumber(undefined), null)
})

test('the repository is read from any form of the origin remote', () => {
  assert.equal(repoPath('https://github.com/acme/app.git\n'), 'repos/acme/app')
  assert.equal(repoPath('git@github.com:acme/app.git'), 'repos/acme/app')
  assert.equal(repoPath('http://local_proxy@127.0.0.1:8080/git/acme/app'), 'repos/acme/app')
  assert.throws(() => repoPath('app'))
})
