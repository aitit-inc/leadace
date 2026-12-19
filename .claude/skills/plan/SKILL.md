---
name: plan
description: "Take one issue too large or too open to build as it stands and end with a plan: the parts to build, and the decisions only the person can make. Triggers: '計画する', '計画を立てる', 'plan-first を進める', 'plan'; a routine when the label is put on, and once a day."
---

# Plan

The goal is that large work (a feature, a mechanism to rebuild, a problem nobody has measured) moves without the person starting a session to think it through. A run takes one issue labelled `plan-first` and ends with one comment: a plan. The bar: each part can be written as an issue and worked without asking the person again, and the person reads their part in a couple of minutes, and where it asks them something, they decide from that part alone.

## What to take

`node .github/scripts/issue-turn.mjs list plan-first` lists the issues a run that died left behind, and the free ones. Take a left-behind one first; then the one the run was started for; with none named, the one first in the goal's order, then the oldest. The script's `take plan-first <number>` marks it before starting. Where the last comment of a left-behind one is already a plan, or says none is needed, the run died before handing it on: hand it on as below and write nothing. None to take, or refused: say so, and stop.

## Read

- The issue and every comment; the `goal` issue; `docs/product_principles.md` and `docs/competitive_strategy.md`.
- What the mechanism the issue is about was built for: the issues and PRs that shaped it and set its numbers, then the code as it is now. A term or a number goes in the plan only after the code confirmed it.
- The other open issues that are the same problem, and the decisions recorded on them. The plan covers them too, and says which.
- How much the problem weighs, as far as the run's tools read it: how often it happens and to whom, and where the time and the money go, step by step. A count comes with its denominator and period. One run is not a result.
- What already measures or checks this (`backend/eval/`, `e2e/`, skill `eval-gate`), before proposing to build a measure.

## The plan

One comment in two parts, one for each reader.

**The first part is for the person**, who reads it once and decides. It holds what a decision turns on and nothing else, and skips no step: each claim rests on what is written above it or on a number given with it. A comparison (options, shapes, before and after) is a table; a flow, or what changes in one, is a mermaid diagram.

1. **The decisions asked**, after a line or two on what the plan proposes. Only those that block and are the person's: the kinds skill `triage` asks them, the go for a trial, and a done-state they wrote or a decision they made that the plan would change. Each says what happens today, what changes with each option in one example, the option recommended, and the word that answers it. No option leaves the person work a run can do: skill `triage` does what follows from the answer. A guess that could change the choice is named beside it. Nothing to ask: say so here.
2. **What it is for, and what is true when it is done**, in the words of the people it serves. The bar is what they would take for granted, seen from where they stand (the product's user, the recipient of its email, the maintainers for the repository's own tooling): what they would get doing it by hand or with a general chat is the floor. An issue's own done-state is as far as its writer got: where it does not follow from the purpose, say so and propose the one that does.
3. **The shape proposed.** Before any change to the mechanism as it stands, ask what shape would not have the problem at all: a part removed, another means, a different owner of the decision. Say which shapes were weighed and why this one, what changes for the people it serves as they would see it, what is gained and what is lost. A change to what the product's jobs cost is held against the gross-margin line in `docs/competitive_strategy.md`, in the unit that cost grows with.

**The second part is for whoever works a part**, folded under the first (`<details>`): what they need and the person does not.

4. **The parts.** A table: what each part is, what is true when it is done, the check that shows it, what it waits on. Parts that touch the same code go in series; a part that changes no code (a read, a measurement) runs alongside. A part that is a trial and not a change (a paid model run, a write outside the repository) is marked as one, with what it costs. A part that adds or changes a count or a limit says its unit for each caller, the one event that changes it and whether a refused write is that event, and why a step run again, after the first or alongside it, leaves it the same.
5. **What was found**, as far as the parts and the shape rest on it. Each fact with where it comes from (`file:line`, an issue, a count). Say which statements are guesses, what was not read and what access would show it, and where a measurement's setting differs from production.
6. **What the plan decided itself**: each choice it did not ask about, with its reason.

When reading shows no plan is needed or none can be written (already done, covered by another issue, small and settled enough to build as it stands, the purpose not to be found), the comment says that instead, with what was found.

Then hand it on. Where the comment asks the person something, run the script's `hand plan-first <number>`: they answer in a comment. Where it asks nothing, run skill `triage` on the issue as the run that holds it: it ends the issue and sees to the parts. Then run the script's `release <number>`.

A plan sent back is written again whole, as a new comment that stands without the earlier one.

## Limits

- Planning reads. It changes no file, opens no PR and no issue, runs nothing that costs money and writes nothing outside the issue it took.
- Which part an agent may take is not the plan's to say: that is skill `triage`'s, by its own bar and limits.

## Upkeep

For the person, not the run: three plans in a row sent back or redone by hand mean this skill needs rework. So does a part that, once worked, needed a decision its plan never asked.
