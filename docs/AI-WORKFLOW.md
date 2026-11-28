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
- **Result:** Observed 2026-11-28 in a new session: all ten first-round questions had a trade-off table. I still couldn't follow the options of one question (what counts as a change), because short cells didn't explain how each option works.

### 2. This log

- **Date:** 2026-11-28
- **Files:** `CLAUDE.md`, `docs/AI-WORKFLOW.md`
- **Problem:** Improvements to the agent setup would be forgotten, and I want to discuss them in interviews.
- **Change:** Added a project instruction telling the agent to record every such change here.
- **Design choice:** An instruction rather than a hook, because writing the reason behind a change needs the conversation's context.
- **Known risk:** Instructions are followed by the model, not enforced.
- **Result:** Observed 2026-11-28 in a new session: the agent updated the result of entry 1 without being asked.

### 3. Memory: one design topic at a time

- **Date:** 2026-11-28
- **Files:** agent memory outside the repo (`explain-one-topic-at-a-time.md` and its index `MEMORY.md`)
- **Problem:** Rounds with many questions and dense explanations made me lose focus, and I couldn't follow some of them.
- **Change:** The agent saved a memory: one architecture question per turn, explained in plain English with a flow and a concrete example.
- **Design choice:** Memory rather than an edit to the `grilling` skill, because it describes how I prefer to learn.
- **Known risk:** It conflicts with the skill's rule of asking the whole frontier in one round, and memory is local to my machine.
- **Result:** In the same session the agent switched to one question per turn. I still couldn't follow its first explanation of how a new Watch is first checked; a second, jargon-free version worked. Not yet observed in a new session.

### 4. Memory: back to a few questions per turn

- **Date:** 2026-11-28
- **Files:** agent memory outside the repo (`explain-one-topic-at-a-time.md` and its index `MEMORY.md`)
- **Problem:** After the hard topics, one question per turn was slower than I needed.
- **Change:** I told the agent to return to a few questions at a time, and it rewrote the memory from entry 3: a few questions per turn, still in plain English, dropping to one for hard topics.
- **Design choice:** Updated the existing memory so two memories don't contradict each other.
- **Known risk:** "A few" is vague, so rounds may grow dense again.
- **Result:** In the same session the agent asked four questions per turn. I answered three at once; the fourth, about where the code runs, I couldn't follow until it was explained on its own.

### 5. Added the `to-spec` skill

- **Date:** 2026-11-28
- **Files:** `.claude/skills/to-spec/`, `skills-lock.json`
- **Problem:** The approved design lacks the detail needed to build from it, and I want a spec made from this conversation.
- **Change:** Installed `to-spec` from `mattpocock/skills` with `npx skills@latest add`.
- **Design choice:** An existing skill, from the same source as the others, rather than writing my own.
- **Known risk:** It doesn't interview, so missing details may be filled in without asking. It publishes to the issue tracker, and expects tracker settings this project hasn't defined.
- **Result:** Run on 2026-11-28. It asked me to confirm the test seams, then wrote a draft spec to a file, because I chose to review before publishing. The draft marks details that weren't agreed as proposed, and writing it exposed a flaw in the design: the hourly creation limit couldn't work once deleted Watches are erased.

### 6. Added `to-tickets`, with an enrichment step before the agent

- **Date:** 2026-11-28
- **Files:** `.claude/skills/to-tickets/`, `skills-lock.json`
- **Problem:** The spec needs splitting into small tickets, and I want to check that each one carries the correct idea before an agent writes code for it.
- **Change:** Installed `to-tickets` from `mattpocock/skills` with `npx skills@latest add`, then changed the label and local-file status it applies from `ready-for-agent` to `ready-for-enrichment`.
- **Design choice:** Edited the installed skill, so the label doesn't depend on me asking for it on each run.
- **Known risk:** Updating the skill from upstream may overwrite the edit. Nothing enforces that an agent skips tickets that haven't been enriched. `to-spec` still applies `ready-for-agent`.
- **Result:** Run on 2026-11-28. It proposed 19 tickets; some were too big, and after I asked for all of them to be small it split them into 34. It expected tracker settings this project hasn't written down, so I confirmed GitHub issues. It published the spec as parent issue #3 with 34 sub-issues (#4 to #37); a check on GitHub showed all 35 labelled `ready-for-enrichment` only. Whether agents wait for enrichment is not yet observed.
