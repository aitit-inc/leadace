# List-quality evaluation harness

Grades what the reply-rate loop cannot grade in time: does discover collect
organizations that meet the criteria the project wrote down, and does its route
reach a source that makes such organizations enumerable.

Two questions, deliberately kept apart:

- **Precision** — conformance to the frozen spec. Needs no sends, no replies.
  Answerable in an afternoon, so a pipeline change can be graded before it ships.
- **Coverage** — how much of a reference list, built by hand from an enumerable
  source for the same spec, the pipeline's own route reaches. The reference
  doubles as the inventory of collection methods worth codifying.

Coverage is deliberately not called recall. A reference list is one source's
sample, never the whole population, so a candidate outside it is not an error,
and an entry the pipeline missed is not proof it chose something worse. A miss
says the source is unexploited — nothing more.

Whether the criteria themselves predict interest is a different question, and
this harness does not answer it — that loop closes on replies and rejection
reasons, over months.

## What it deliberately does not measure

`collect` runs one cold pass: the map is empty and nothing is held, so one
pass is comparable with the next. The price is
that precision here is the first batch from a blank slate, never the twentieth,
and the harness is silent on supply durability, on novelty against what is
already held, and on portfolio breadth.

Those are not nice-to-haves. Checked against the live pool afterwards
(`supply.ts`), a third of what a cold pass returns is already held, and the
re-finds are the fits: precision fell from 61% to 46% once they were removed.
And a pass that ran zero searches — answering from the model's memory, which
the design forbids — scored mid-pack on precision, so precision alone would
have passed it. Read this number beside the rest of the criteria, never on its
own.

A warning about the obvious substitute: fresh rate is not a durability metric.
A seam that has been mined out keeps returning domains nobody has seen, they
are simply worse — on the same run the strategy with the highest fresh rate
(80%) had the lowest fit among those fresh domains (18%). The quantity that
means anything is fresh ∩ fit.

The subjects under test are the production prompts in
`src/services/pipeline/discover.ts`, imported directly. Non-deploy asset like
`sim/` and `scripts/probe-*.ts`: outside the Worker bundle and the main `tsc`
project. CI compiles `eval/` and `sim/` but never runs them — every run here
is by hand.

## Cycle eval: cost per billable prospect, pass after pass

`cycle.ts` grades discover on what the goal is stated in (#718 block 3, #819):
what production pays per prospect it bills, and whether that holds as passes
pile up. It exists because this harness's precision, measured on the targets
it was tuned on, picked a model that halved supply (#791).

- A pass is production's: its searches side by side over the whole Target on
  the map the pass started with (`laneStarts`, `searchOnce`, its check_known
  answered from what the target holds: every domain earlier passes registered
  and, with a seed, the project's own), the map rewritten from their notes
  (`rewriteMap`), deduped against those domains, enriched on the email channel
  alone (a new project's default). Every candidate is judged: production stops
  at the count a job asks for, and a pass here asks for none. Billable is `verdictOf` as production bills it; each
  billable prospect pays one address verification. Cost is `paidCallCostUsd`,
  the table `paid_calls` bills with, so the number reads beside production's.
- Where the passes begin: a target with a `seed.json` begins where a
  production project stood when `seed.ts` read it: its map, the closed
  strategies its search is shown, and what it holds. A held organization is
  judged again where production would (`prospectToRejudge`), once, and counts
  as billable on its verdict alone: production charges it only if discovery
  found it, nothing was charged for it, and no contact on file reached it on
  the project's channels. Not carried: the project's outbound channels (enrich
  reads email alone), the person's wrong-prospect reviews, and the tenant's
  do-not-contact organizations outside the project.
  Without a seed the project is new. A fresh market yields under any search;
  the searches differ only once it has been mined (#1081, 2026-11-08).
- Time is the search's, and the wall time of the enrich phase at production's
  concurrency. Neither includes what a Workflow adds between steps.
- Fit is judged blind. `judge` pools the billable prospects of every arm; the
  judge gets the domain, its snapshot and the frozen spec, never the arm or
  the candidate's claims. `audit` draws one in ten for a person to re-judge,
  and a person's verdict wins in `score`. An arm passes when it is cheaper per
  billable prospect over the passes and its fit rate is not below `prod`'s.

Arms: `prod` is production as it is. The #819 comparison ran two more,
`gather` and `gather2` (PR #821); `gather` won and became production on
2026-09-27, so `cycle.prod/` directories written before then hold the search
that judged as it went. On 2026-12-09 the one search of 70 tool calls became
six of 16 side by side (#1238): directories written before then hold the one
search. Compare against either in a fresh target directory.

### Targets

Chosen by a fixed procedure before any result was seen, from sellers the
harness was never tuned on — never a hand pick:

- US (6): the yc-oss mirror of the YC directory
  (`yc-oss.github.io/api/companies/all.json`), Active, US region, team 2–50,
  one per industry — Healthcare, Industrials, Real Estate and Construction,
  Fintech, Education, B2B (minus the Engineering, Infrastructure, Security,
  Sales and Marketing subindustries, the software buyers the old LeadAce ICP
  was). Candidates in `random.Random(819)` shuffle order of the id-sorted list.
- JP (2): the J-Startup list (`j-startup.go.jp/startups/`), slugs in
  `random.Random(819)` shuffle order.
- The first in order that sells to organizations numbering at least in the
  hundreds, judged from its one-line description, is taken. A site that
  could not be read was passed over for the next.

Condition variants (`flint-a|b|c`, `flint-jp-a|b|c`) keep one seller and vary
only how strict the Target is — an attribute alone, a published signal, a dated
event — through the notes a person would type beside the URL, so what a
condition costs to supply is measured apart from who the seller is.

The specs on file were drafted by `draftStrategyFromUrl`, the one-call drafter
production had until the chat agent took over drafting (#890). A new spec is
what a local chat onboarding hands to `apply_strategy_draft` for the homepage,
with no notes unless a variant: `business`, `salesStrategy` and every discovery
strategy verbatim, `targetCountries` empty (the project default), 10 per
strategy (the per-search floor).

```bash
npx tsx eval/cycle.ts run   <target> --arm prod --passes 5
npx tsx eval/cycle.ts judge <target>   # snapshots + judge.queue.json (blind order)
npx tsx eval/cycle.ts audit <target>   # audit.sample.json; verdicts go in audit.json
npx tsx eval/cycle.ts score <target>
```

Written under `eval/data.local/<target>/cycle.<arm>/p<n>/`: one file per
search, extraction and enriched domain, then `pass.json` once the pass is
complete, so a rerun buys only what is missing.

## Running

```bash
cd backend
npx tsx eval/run.ts collect  <target>   # production discover → candidates.json
npx tsx eval/run.ts snapshot <target>   # freeze page text for candidates + reference
npx tsx eval/run.ts hits     <target>   # qualifying-term hits per snapshot, read before labelling
npx tsx eval/run.ts score    <target>   # precision, coverage, verdict counts
npx tsc --noEmit -p eval

# read out of production (read-only, one tenant)
npx tsx --env-file=.env.production eval/supply.ts   --tenant <id> [--project <id>] --out <dir>
npx tsx --env-file=.env.production eval/learning.ts --tenant <id> [--project <id>] --out <dir>
npx tsx --env-file=.env.production eval/seed.ts <target> --tenant <id> --project <id>   # spec.json + seed.json for cycle.ts
```

`supply.ts` answers how long a discovery strategy keeps yielding; `learning.ts`
counts every signal a send came back with, including the ones the reward
function weights at zero.

`collect` runs the production searchers (`laneStarts`, `searchOnce`,
`discover.search` as `services/llm/routes.ts` configures it) and spends what a
production pass spends. Runs collected before the searcher replaced search +
extraction (2026-11-09) hold one pass per strategy.

Every command takes `--provider gemini|openai` (default `openai`). `collect`
only runs `openai`, what production runs; `gemini` names the runs collected
before the switch, which `snapshot`, `hits` and `score` still read. Each writes
beside the other (`passes/` + `candidates.json` for Gemini, `passes.openai/` +
`candidates.openai.json` for OpenAI), so both score against one set of labels.
`--extractor <model>` names a run collected before then with that extraction
model (`passes.openai.<model>/` + `candidates.openai.<model>.json`).
Snapshots and `labels.json` are keyed by domain and shared: a verdict is about
the organization, not about which provider surfaced it.

`collect` records the tokens, cached tokens, reasoning tokens, search calls and
unique queries each call reported, and the pass's list-price cost by model;
`score` sums them. The two search bills are not the same unit: Gemini charged
per unique grounded query, OpenAI per `web_search` call with the retrieved
content billed as input tokens, so `score` prints both counts beside the
money.

## Target data

Lives in `eval/data.local/<target>/`, gitignored: reference lists and third-party
page text stay on the machine that built them.

| File | Written by | What it is |
| --- | --- | --- |
| `spec.json` | hand, or `seed.ts` | The frozen input: `business`, `salesStrategy`, `targetCountries`, `strategies[]`, and the `frozenAt` date every later run is scored against |
| `seed.json` | `seed.ts` | For `cycle.ts`: the map, closed strategies and holdings of the production project the target was read from |
| `candidates.json` | `collect` | What discover returned per strategy, with the search text and query count behind it |
| `snapshots/<domain>.md` | `snapshot` | Front page plus up to 3 linked about / news / careers pages, decoded by the declared charset |
| `reference.json` | hand | The reference list, each entry carrying `why` it qualifies and `foundVia` which source |
| `signals.json` | hand | `{ "terms": [...] }` — the qualifying observables of the spec, what `hits` counts |
| `labels.json` | hand | `{ "<apex-domain>": { verdict, basis, reason, evidenceUrl, quote, by } }` |

A verdict judges the candidate against the frozen spec, on the frozen snapshot:

| Verdict | Meaning |
| --- | --- |
| `fit` | Meets the Target and its Prerequisites, does not match Not a fit |
| `unreachable` | Fits, but the site publishes no usable contact channel — an enrich-stage loss, counted apart so it never flatters precision |
| `not_an_org` | Not an organization at all (an article, a directory, a product page) |
| `url_dead` | The official URL does not resolve, or belongs to someone else |
| `prereq_unmet` | A Prerequisite is contradicted by the page, or nowhere observable on a page that was read |
| `not_a_fit` | Matches the spec's Not a fit |
| `fabricated_reason` | `matchReason` or a signal states something its cited page does not |
| `duplicate` | The same organization already counted under another domain |
| `unknown` | The snapshot could not be taken — a bot check, a 429, a JS shell, an empty body. Record which in `reason` |

`prereq_unmet` is stricter than production: since #871 the enrich judge
drops a candidate only when a page contradicts a condition, not when no page
mentions it, so production registers some candidates this rubric labels
`prereq_unmet`.

The line between the last two carries no discretion: a page that froze with
real body text and no qualifying signal is `prereq_unmet`, never `unknown`.
`unknown` names a failure of this harness's fetch layer, not a property of the
candidate. Run `hits` first and label from its output: an audit of this
harness's own labels found three that asserted an absence the frozen page
contradicted, the same mistake the `fabricated_reason` verdict exists to catch.

`basis` records how much of a verdict is opinion: `page-fact` when the frozen
snapshot states it outright, so a second adjudicator lands on the same verdict;
`judgment` when it took weighing. Precision is `fit / settled` (`unknown` leaves
the denominator and is reported beside it) and is also reported split by basis,
because a number built mostly on judgment is a different kind of number — and it
points an audit at the rows worth re-reading.

Coverage counts only reference entries labelled `fit` or `unreachable`: an entry
the adjudication rejected was our own mistake, not a miss.

What `hits` counts, so a number in its output is read for what it is: literal,
case-insensitive substring matches, non-overlapping per term but counted per
term, so `mcp` and `.mcp.json` both score the same text; three excerpts at most;
a term broken across a line break does not match; and the URLs `snapshot` writes
as page headings are excluded, because they are this harness's text rather than
the page's.

## Adding a target

1. Write `spec.json`. For a real project, freeze what its `business` and
   `sales_strategy` documents said on `frozenAt` (`seed.ts` does) — never a
   cleaned-up version, or precision measures a spec production never ran.
2. `collect`, then `snapshot`.
3. Build `reference.json` by hand against the same spec, researching sources
   properly rather than repeating the pipeline's searches. Snapshot again to
   freeze the entries discover missed.
4. Write `signals.json`: the spec's qualifying observables, as terms a page
   states. Run `hits` and label every domain from its output, reading the
   snapshot rather than the live site.
5. `score`.
