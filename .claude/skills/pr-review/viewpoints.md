# What a reviewer asks

Six viewpoints. Ask yours of everything you were handed to review, and answer from the code, not from the PR body. The standard is in `CLAUDE.md`, `.claude/rules/` and `.github/pull_request_template.md`: quote it from there.

## Purpose and scope

- Does the diff meet 完了条件 as the PR body states it?
- Does every changed line serve what the PR is for? One that does not goes in its own PR. No log, dump, `.env` or other local file came in with the commit.
- Does 利用者への影響 name every change a user of the product will see?

## Design

The standard is `CLAUDE.md`, Design Principles and Coding Rules.

- Is the problem solved at its root, on the path the system already runs on, or around the symptom?
- Does each responsibility sit in the layer its area's rule gives it?
- Is this the simplest form that does it? For each state, nullable, branch, column, helper or second definition the diff adds: which real, distinct case needs it? When neither the code nor the PR body shows one, the addition breaks that standard.

## Rules

- For every rule that covers a changed file: does the diff do what the rule says, the way the code the rule names does it, where the same thing is at stake?
- A line of the diff that breaks a rule is a BLOCK even where existing code breaks it the same way; those existing places are OUTSIDE.

## Correctness

- Every input and state that can arrive: which branch handles each?
- A step that dies after each side effect: what does the retry do?
- What else can write between the read and the write?
- Who can reach it: another tenant, the anon key, a read-only token, a page without a session, each caller (the page, MCP, chat, a scheduled run, a job, a direct API call), text from outside that ends up in a prompt or a log. Judge by the production grants, not the local defaults. Does every path to the effect pass the same gate?
- A read that fails, or a NULL: does the code fall to the safe side?
- What already exists: rows, links sent and cards shown under the old rule, and the old Worker between the migration and its replacement.
- What the screen shows during the await, after a failure, after a reload or Back, and on a narrow screen. Is what the person typed kept when the server refuses?
- A sentence the diff adds about the code or the product (a rule, a doc, UI or LP copy) is a claim: open the code that would make it true, for Free and for projects that already exist.

## Verification

- Is the evidence under 確認・検証したこと the kind the template asks for this change, each with its result?
- Is what shipped code must keep doing after this change held by a type or a test, as `CLAUDE.md` § Testing asks? A README, a comment or a check run once holds nothing.
- A test the diff changes or deletes: which requirement did it hold, and what holds it now? If nothing does, where is it decided that the requirement is gone?
- Does a new test fail on the old code? Does it fail, not pass, when the call it makes errors, or when a request it expects to be refused never got that far? Does it depend on what happens to be in the developer's database?

## Text

- Text a model reads: the standard is "Writing prompts" in `CLAUDE.md`. Does a sentence contradict another rule or skill, or rely on an operation the session that reads it is refused? For a text read on every run of a loop: what does the instruction do the tenth time?
- Text a person reads: one thing has one name, and docs change with the code they describe.
- A diff that moves or cuts text: read the old against the new, section by section. Findings: a rule dropped along with its explanation, a sentence that lost its subject or its condition, a pointer left at the old place (it may name the file, not the section).

## Often missed

The kinds of defect that most often got through review here. Ask each that applies.

1. **Stale copies.** What else reads, writes, copies or describes what changed? Search the old name, value and wording across `plugin/`, tool descriptions, `backend/{sim,eval,scripts}`, `e2e/`, `frontend/scripts/ui-scenarios.mjs`, `landing/`, `docs/`, and the frontend's mirrored types and constants. Is there a second write path that skips the new field? (CI compiles `sim` and `eval`, not `backend/scripts`, and runs no e2e.)
2. **Prompts.** Does a line hard-code a business value, an example, a language or a literal that the project's documents should own? What does the model write when an input the prompt relies on is missing? Was the change run against the real model, and what did it write?
3. **Inputs nobody handled.** A duplicate, more rows than the batch limit (does the next run reach the ones this run left?), another format of the same thing, the tenant's own data, the empty case, the cancel path.
4. **No cap on size or time.** What is the largest this input, output, document or step result gets, and what caps it before a platform limit does? Does an outside call have a timeout?
5. **The unit counted.** Can one unit make several rows, or one row count in two sources? Do a ratio's numerator and denominator cover the same scope? Was the total checked against an independent figure?
6. **A default the system cannot act on.** Can it act on every value this setting, default, proposal or button allows, in the mode it runs in (daily cron, hosted, email only, no mailbox connected yet, Free)?
7. **The vendor.** Which behaviour of an outside service does this rely on? Was it read back from the real service in the mode this account uses, or assumed?
