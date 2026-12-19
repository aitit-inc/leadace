---
paths:
  - ".claude/skills/**"
  - ".claude/rules/**"
  - ".github/scripts/issue-turn*"
  - "docs/workflow-loop.md"
---

# Workflow architecture

Where the loop that moves issues without the person is written down, for
whoever changes it: skills `triage`, `plan`, `implement` and
`production-check`, `.claude/rules/workflow.md`, the script
`.github/scripts/issue-turn.mjs` and the routines that start the runs. The
goal is that it can keep changing without breaking: each thing is said in one
place, and what must not vary is code with a test.

| Place | Holds | Never |
|---|---|---|
| One of those skills | One role: its goal, its bar and the judgment that is its own (which issue to take, which state, what to ask the person) | The rules another role follows; how the script does its part |
| `workflow.md` | What every session needs whatever its role: what each label that says whose turn an issue is means and who puts it on, the limits all share | What only one role needs |
| The script | The steps that meet both conditions below: today, reading a queue or the marks no one holds, and the label writes of taking an issue, handing it to the person and letting it go | A choice that weighs anything |
| A routine's prompt | Which skill to run, and what is true of that environment alone: that no one is watching, what is attached, whom to notify | What the run takes or decides: the prompt is outside the repository, so no PR or review sees it change |
| `docs/workflow-loop.md` | The whole in one view: each state an issue can be in, what moves it on, and four checks (stuck, endless repetition, collision, states that disagree) | The last word on a rule: where it and the places above differ, they are right. A copied number: it names the place that holds it |

- One fact, one place: the number a role is capped at (issues in flight) is
  in its skill, and any other file points there. A skill that hands work to
  another names that skill and what it hands over.
- A step moves from a skill into the script only when both hold: its inputs
  settle the answer with nothing left to weigh, and a run that gets it wrong
  or dies halfway leaves a state no other run picks up. The skill then names
  the command: the script lists, the skill picks. What the script decides is
  a pure function with a test.
- A change to a state, or to what moves an issue from one to the next, starts
  by reading `docs/workflow-loop.md`. Its PR changes that file too, and says
  which states and arrows changed and how each of its four checks answers now.
- A new label that says whose turn an issue is: a row in the table of
  `workflow.md`, and the skill that puts it on says when; one that keeps runs
  off an issue is also in the script's `HELD`, and one a role takes issues
  from in its `QUEUES`.

Every skill and every rule, in the loop or not: a change starts from what the
section should say, then rewrites or deletes the sentence that was wrong, with
no exception added somewhere else. Its PR gives each changed file's word count
before and after (`wc -w`), and what any growth buys.
