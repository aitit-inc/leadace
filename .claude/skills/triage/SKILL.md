---
name: triage
description: "Decide whose turn an issue is and what happens next: ready for an agent, the person's to answer or work on, a plan first, a wait on an event, a later phase, or closed. Triggers: 'トリアージ', 'issue を仕分ける', 'triage'; a routine when an issue is opened or closed, the person comments on one or a PR merges, and once a day over the backlog."
---

# Triage

The goal is that every open issue says whose turn it is, so the person sees only what needs them and the rest moves without them. A run ends each issue it takes in one of the ends below. The bar: the person agrees with the state without reading the issue again, and can answer a question put to them in a word.

Issues are how problems got written down, by different people at different times. They overlap, belong together and wait on one another as often as they stand alone. Judge the problem, let each issue's state follow from that, and say on each what it has to do with the others.

## What to take

- The issue the run was started for: one just opened that has no state yet, one the person commented on, one they answered in the session that runs this, or one skill `plan` hands on.
- When an issue closes or a PR merges: the open issues whose wait that ends. The closed issue gets no end and no comment: the labels `.claude/rules/workflow.md` gives `triage` come off it, and `in-progress` by the script's `release <number>`. A merge that closes an issue starts two runs: the one for the issue stops, and the one for the merge does that issue's part too. Where the closed issue stands for a step of the goal's order that is not ticked, that run asks the person, in a comment on the goal issue, whether the step is done.
- The daily pass, when the run was started for nothing: open issues with no state, opened on or after 2026-12-04 (the older ones are the person's to pass over first; the date goes when that pass is done); open issues in any state where the person's comment is the last, after a session's comment or a body a session wrote; the goal issue, where the person has answered a run's question and no run has replied; `waiting` issues without `in-progress` whose wait is over or can no longer end; the `in-progress` issues `node .github/scripts/issue-turn.mjs unheld` lists; issues in the milestone of an event the goal issue says has come. The problems that cost most if left come first, at most ten a pass. From two weeks before the goal's date, or once every step of its order is ticked, the pass asks on the goal issue how the goal ends (reached, extended, redrawn, dropped), once for that date.

A run started for an issue or a PR does not run the daily pass. One that finds nothing to take says so and stops. A run may write to the issues that belong with the one it took. A state is a milestone or a label in the table of `.claude/rules/workflow.md`. The `production-check` issue is never taken or closed. The `goal` issue gets no state and is never closed: on it a run only asks what this section names, written as End 3 writes a question, and acts on the person's answer, and its reply there is the end. Nor is one labelled `no-agent`: to a run it is not there. On an `in-progress` issue, answer the person and leave the state to the run, session or PR that holds it. One the script's `unheld` lists has no holder: end the issue as any other, then run the script's `release <number>`, unless the end is `agent-ready` or `plan-first`: that role's run takes it as left behind.

A body or a comment that a session wrote ends with a `— Claude` line (`.claude/rules/workflow.md`); anything else is the person's, the lines a run changes in it included: it adds no such line there. A run that a session's comment started stops.

## Read

The whole issue and every comment; the `goal` issue (the order of work, the decisions); the code the issue names, as it is now; the other open issues, far enough to know which belong with this one, and those in full; the PRs that touch the same thing; for a `waiting` issue, the issue or PR it waits on; the system outside the repository that the issue turns on (production, a host, a service's settings), as far as the run's tools read it. An issue is often already done, already covered, or about code that is gone: look before deciding.

A question the issue or the person's comment asks, and what you read answers: answer it in your comment, whatever the end. The person's comment gets a reply even when nothing changes. Say what you could not find out, and what access would have shown it.

## Ends

One per issue: the one that says who moves next.

1. **Ready** (`agent-ready`): the three things skill `implement` asks of the label hold, and the issue and the code show it. Not when it changes who may be contacted, who gets an email or what it says, a limit on sending (a mailbox's cap, a pause), billing, quota or credits, a migration, or goes against what the goal issue decides: those take a session the person is in. The person's go in a comment stands in for that list, never for the three. When the issue does not already say its why and what is true when it is done, say both in a comment.
2. **To plan** (`plan-first`): the goal's order is working its step now, and it cannot be built as it stands: what is true when it is done is not settled, or getting there takes reading, measuring, a choice between designs, or more than one PR. Skill `plan` takes it. Say in a comment which step, and what is open.
3. **The person's** (`human`): what is left once the run has read what it can and decided what the goal settles. A question, of three kinds and no other:
   - the go for an act no PR carries: a deletion, a write to production, a change to a limit on sending, a setting on a service outside the repository;
   - a choice the goal issue holds for the person, one it does not settle and that cannot be left, or a sign that the goal itself no longer fits what is known;
   - an act that takes the person themselves: a passkey, a payment card, a new account, a screen only their sign-in opens.

   One comment that opens with the decision asked, the options and the one recommended, then what it rests on and what was not checked. Ask what blocks, nothing else. The run that reads the answer does the rest, as far as it may write (Limits). A question that would change the goal issue's body shows the lines as they would read. After a go, the label stays on until the act is done.

   Or work in a step the goal's order is working now that is not to plan, is settled and takes a session the person is in: the comment says which step, what is settled and why no run may take it, and asks nothing.
4. **Waiting** (`waiting`): it cannot move until an issue closes, a PR merges, the goal's order reaches its step (one that is not ready), or a date comes: the day a number is read in production, or the day to look again at what happens outside GitHub. Say in a comment what ends the wait. For a step: which one; what only the person can do in the issue is asked when that step is worked. For a number: which one, when (how often, if it repeats), where it is read and against what; skill `production-check` reads it and writes each result on the issue.
5. **Later**: the goal issue puts it after an event it names. That event's milestone. Say what is settled, so whoever takes it up starts from there.
6. **Closed**: a fact shows it is finished or void: the PR that did it, the issue that covers it (say there what this one adds), the code it is about being gone, the person's no. Or the goal issue gives it no place, now or after any event it names: close it as not planned and say what is settled, for whoever reopens it when it comes back. Never for that reason one that, while it waits, harms a user or a recipient, costs money or leaves the service open to attack: whether it joins the goal's order is a question. Comment the reason, then close. One that only looks stale is not closed for that.

Moving an issue to a state takes its old state's label or milestone off.

A plan (skill `plan`) that asked nothing, or whose answer settles what it asked: the run does the parts that take only what it may write, the others become issues as the table and the answer have them, and the planned issue and each other issue the plan covers are `waiting` on them. Only the person sends a plan back: it is `plan-first` again.

## Limits

- A decision the person made stands, whoever wrote it down; so does a state they set after a run's.
- Write only comments, the labels that table gives `triage`, the script's `release`, an existing milestone, a close, a new issue where a problem needs one of its own (a part split off, one home for several), and in the goal issue's body the lines the person's answer settles. An issue a run opens carries its state from the start.

## Upkeep

For the person, not the run: three states in a row the person reverses, or three `agent-ready` it set that end as "could not" or need rework by hand, mean this skill needs rework. So do three questions in a row that a tool could have answered or the goal already settled.
