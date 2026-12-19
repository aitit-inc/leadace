import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// Skills call this rather than write labels one by one: a run that dies in
// between leaves a state no other run picks up.

const DAY_MS = 24 * 60 * 60 * 1000
const IN_PROGRESS = 'in-progress'
const NO_AGENT = 'no-agent'
const HELD = ['human', 'waiting', NO_AGENT]
const QUEUES = ['agent-ready', 'plan-first']

const oldestFirst = (issues) => [...issues].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
const isHeld = (i) => i.labels.some((l) => HELD.includes(l))

const isInFlight = (i, now) =>
  i.hasReadyPr ||
  (i.inProgressSince !== null && now.getTime() - Date.parse(i.inProgressSince) < DAY_MS)

export function sortQueue(issues, now) {
  const takeable = oldestFirst(issues).filter((i) => !isHeld(i))
  const marked = takeable.filter((i) => i.labels.includes(IN_PROGRESS))
  return {
    leftBehind: marked.filter((i) => !isInFlight(i, now)),
    free: takeable.filter((i) => !i.labels.includes(IN_PROGRESS)),
    inFlight: marked.filter((i) => isInFlight(i, now)),
  }
}

// The marks with no holder that no queue lists as left behind: nothing else takes them up.
export function unheldMarks(issues, now) {
  const inAQueue = (i) => QUEUES.some((q) => i.labels.includes(q)) && !isHeld(i)
  return oldestFirst(issues).filter(
    (i) =>
      i.labels.includes(IN_PROGRESS) &&
      !i.labels.includes(NO_AGENT) &&
      !isInFlight(i, now) &&
      !inAQueue(i),
  )
}

export function closesIssue(prBody, issueNumber) {
  const closing = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)\b/gi
  return [...(prBody ?? '').matchAll(closing)].some((m) => Number(m[1]) === issueNumber)
}

// A draft does not count: the run that opened it takes it to ready, or died.
export function hasReadyPr(openPrs, issueNumber) {
  return openPrs.some((pr) => !pr.draft && closesIssue(pr.body, issueNumber))
}

export function decideTake(queue, number, maxInFlight) {
  if (maxInFlight !== null && queue.inFlight.length >= maxInFlight) {
    return { take: false, reason: `${queue.inFlight.length} in flight, the limit is ${maxInFlight}` }
  }
  if (queue.leftBehind.some((i) => i.number === number)) return { take: true, wasLeftBehind: true }
  if (queue.free.some((i) => i.number === number)) return { take: true, wasLeftBehind: false }
  return { take: false, reason: `#${number} is not free or left behind` }
}

// The queue takes seconds to read, and a label may have changed meanwhile.
export function stillTakeable(labels, queueLabel, wasLeftBehind) {
  return (
    labels.includes(queueLabel) &&
    !labels.some((l) => HELD.includes(l)) &&
    labels.includes(IN_PROGRESS) === wasLeftBehind
  )
}

export function wholeNumber(text) {
  return /^\d+$/.test(text ?? '') ? Number(text) : null
}

const gh = (args) =>
  execFileSync('gh', ['api', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

const pages = (path) =>
  gh(['--paginate', '--jq', '.[] | @json', path])
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))

export function repoPath(remoteUrl) {
  const match = remoteUrl.trim().match(/([^/:]+)\/([^/]+?)(?:\.git)?\/?$/)
  if (!match) throw new Error(`cannot read owner/repo from the origin remote: ${remoteUrl}`)
  return `repos/${match[1]}/${match[2]}`
}

// gh's own {owner}/{repo} is not used: a cloud session's gh does not always
// resolve it to this repository.
const repo = () =>
  repoPath(execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }))

function readIssues(label) {
  const openPrs = pages(`${repo()}/pulls?state=open&per_page=100`)
  return pages(`${repo()}/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`)
    .filter((raw) => !raw.pull_request)
    .map((raw) => {
      const labels = raw.labels.map((l) => l.name)
      return {
        number: raw.number,
        title: raw.title,
        createdAt: raw.created_at,
        labels,
        inProgressSince: labels.includes(IN_PROGRESS) ? inProgressSince(raw.number) : null,
        hasReadyPr: hasReadyPr(openPrs, raw.number),
      }
    })
}

function inProgressSince(number) {
  const marks = pages(`${repo()}/issues/${number}/timeline?per_page=100`).filter(
    (e) => e.event === 'labeled' && e.label.name === IN_PROGRESS,
  )
  return marks.length > 0 ? marks[marks.length - 1].created_at : null
}

const readLabels = (number) =>
  JSON.parse(gh([`${repo()}/issues/${number}`])).labels.map((l) => l.name)

// One label at a time, never the whole set: a write of the set would undo a
// label someone else changed since it was read.
const addLabel = (number, label) =>
  gh(['-X', 'POST', `${repo()}/issues/${number}/labels`, '-f', `labels[]=${label}`])

function removeLabel(number, label) {
  if (!readLabels(number).includes(label)) return
  gh(['-X', 'DELETE', `${repo()}/issues/${number}/labels/${encodeURIComponent(label)}`])
}

function refuse(message) {
  console.error(message)
  process.exit(1)
}

const line = (i) => `  #${i.number} ${i.title} (opened ${i.createdAt.slice(0, 10)})`

function main() {
  const [command, ...rest] = process.argv.slice(2)

  if (command === 'list' && rest.length === 1) {
    const queue = sortQueue(readIssues(rest[0]), new Date())
    console.log(`left behind: ${queue.leftBehind.length}`)
    queue.leftBehind.forEach((i) => console.log(line(i)))
    console.log(`free: ${queue.free.length}`)
    queue.free.forEach((i) => console.log(line(i)))
    console.log(`in flight: ${queue.inFlight.length}`)
    queue.inFlight.forEach((i) => console.log(line(i)))
    return
  }

  if (command === 'unheld' && rest.length === 0) {
    const unheld = unheldMarks(readIssues(IN_PROGRESS), new Date())
    console.log(`marks no one holds: ${unheld.length}`)
    unheld.forEach((i) => console.log(line(i)))
    return
  }

  const number = wholeNumber(command === 'release' ? rest[0] : rest[1])

  if (command === 'take' && number !== null && (rest.length === 2 || rest.length === 4)) {
    const maxInFlight = rest.length === 4 && rest[2] === '--max-in-flight' ? wholeNumber(rest[3]) : null
    if (rest.length === 4 && maxInFlight === null) return usage()
    const queueLabel = rest[0]
    const decision = decideTake(sortQueue(readIssues(queueLabel), new Date()), number, maxInFlight)
    if (!decision.take) return refuse(`not taken: ${decision.reason}`)
    if (!stillTakeable(readLabels(number), queueLabel, decision.wasLeftBehind)) {
      return refuse(`not taken: #${number} changed while the queue was read`)
    }
    // Off and on again, so the timeline says when this run took it.
    if (decision.wasLeftBehind) removeLabel(number, IN_PROGRESS)
    addLabel(number, IN_PROGRESS)
    console.log(`taken: #${number}`)
    return
  }

  if (command === 'hand' && number !== null && rest.length === 2) {
    // `human` first: whatever is left if this dies, no run takes the issue and the person sees it.
    addLabel(number, 'human')
    removeLabel(number, rest[0])
    removeLabel(number, IN_PROGRESS)
    console.log(`handed to the person: #${number}`)
    return
  }

  if (command === 'release' && number !== null && rest.length === 1) {
    removeLabel(number, IN_PROGRESS)
    console.log(`released: #${number}`)
    return
  }

  usage()
}

function usage() {
  refuse(
    [
      'usage:',
      '  issue-turn.mjs list <label>',
      '  issue-turn.mjs unheld',
      '  issue-turn.mjs take <label> <number> [--max-in-flight <n>]',
      '  issue-turn.mjs hand <label> <number>',
      '  issue-turn.mjs release <number>',
    ].join('\n'),
  )
}

if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main()
