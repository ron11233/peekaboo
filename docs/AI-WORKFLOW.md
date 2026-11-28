# AI Workflow Log

How I shape the AI agents used on this project: skills, hooks, instructions, settings and memory.

## Starting point

Third-party skills from `mattpocock/skills`, pinned in `skills-lock.json`:

- `grill-with-docs`: runs the two skills below together
- `grilling`: interviews me about a design in rounds of questions
- `domain-modeling`: maintains the glossary and architecture decision records

## Changes

Newest last.

### 1. Trade-offs in every design question

- **Date:** 2026-11-28
- **File:** `.claude/skills/grill-with-docs/SKILL.md`
- **Problem:** The agent recommended decisions without consistently showing what each option gains and costs, so I couldn't judge them or defend them.
- **Change:** Added a rule that every question includes a ✅/❌ table of the recommendation and its alternatives, including the recommendation's cost.
- **Design choice:** The rule lives in the wrapper skill, leaving the shared `grilling` skill unchanged.
- **Known risk:** Updating the skill from upstream may overwrite the edit.
- **Result:** Not yet observed in a new session.

### 2. This log

- **Date:** 2026-11-28
- **Files:** `CLAUDE.md`, `docs/AI-WORKFLOW.md`
- **Problem:** Improvements to the agent setup would be forgotten, and I want to discuss them in interviews.
- **Change:** Added a project instruction telling the agent to record every such change here.
- **Design choice:** An instruction rather than a hook, because writing the reason behind a change needs the conversation's context.
- **Known risk:** Instructions are followed by the model, not enforced.
- **Result:** Not yet observed in a new session.
