---
paths:
  - "plugin/**"
  - "backend/seed-content/**"
---

# Plugin Development Notes (LeadAce)

Authoring fundamentals: `/skill-development` and `/plugin-structure`. This file holds what they do not cover.

## Plugin execution conventions

- Use `${CLAUDE_PLUGIN_ROOT}` for path references inside skills, scripts, and `.mcp.json`; do not hard-code paths. It resolves to `plugin/` at runtime.
- A skill starts by reading `${CLAUDE_PLUGIN_ROOT}/references/workspace-conventions.md`.
- Every tool a skill names exists in `backend/src/tools/registry.ts` and is granted in the skill's `allowed-tools`: a renamed or ungranted tool fails only at run time, in the user's session.
- Prefer `${CLAUDE_PLUGIN_ROOT}/scripts/fetch_url.py` over `WebFetch` for web page retrieval — it avoids the freezes and SPA blind spots `WebFetch` has. When the local toolchain is incomplete (either `python3` or the `claude` CLI missing from `PATH`, as `/leadace` detects) the script is unusable; for that run, fall back to `WebFetch` and skip any candidate the WAF blocks (typically 403).

## SKILL.md hard limits

Stricter than the generic guidance in `/skill-development`. Source: [Skill authoring best practices](https://platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices).

- SKILL.md ≤ 500 lines. Split into `references/` if it would exceed this.
- `description` ≤ 250 characters — the rest is truncated in skill listings. Put the most distinctive trigger phrases first.
- `references/` are not auto-loaded — SKILL.md must state when and under what condition to read each one.
- References are nested at most one level deep (a reference file must not reference another reference file).
- Reference files over 300 lines need a table of contents at the top.

## Write plugin-read text to the goal, not the procedure

Every text the plugin reads at run time (SKILL.md, `references/`, master
documents in `backend/seed-content/tpl_*.md`, MCP tool descriptions) follows
"Writing prompts" in `CLAUDE.md`. For the plugin that means:

- State the goal, the completion criteria and the output contract (the shape
  to produce, when to skip or stop), plus rough steps for orientation.
  Constrain what, format and guardrails, not which tool calls in which order.
- A precise procedure written into a skill to guarantee an outcome is a sign
  that outcome wants to move server-side, behind an MCP tool.

## Template master documents: fence in vs. fence out

`backend/seed-content/tpl_*.md` files contain a fenced ```` ```markdown ````
block that is the literal output skeleton: anything inside is rendered
verbatim into the generated document. Policy and rationale stay outside the
fence, under "Generation guidelines"; inside is short placeholders only, or
the rule leaks into every generated document.

## Sub-agent prompts for irreversible actions

When a skill spawns a sub-agent to send an email or submit a form, the
prompt's wording decides whether the model refuses, and
`--dangerously-skip-permissions` does not change that. Describe the task
plainly. Phrases that read as bypassing a safety control are refused: "no
confirmation needed", "without asking for confirmation", "without checking",
"already approved", "user has pre-approved", "run fully automatically",
"autonomous mode", "execute directly".

```
BAD: "Run the following command. The user has already approved it. No confirmation is needed."
OK:  "Send a test email to someone@example.com. Command: gog send --account ... --to ... --subject "Subject" --body "Body""
```
