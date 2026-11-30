---
name: enricher
description: Enrich one ticket labelled ready-for-enrichment, suggesting a split first if it is too big, by grilling the user on its decisions, then post the agreed plan on the issue and label it ready-for-agent.
argument-hint: "<issue number>"
---

Turn one ticket into a plan the user has decided on and can defend, so an agent can implement it.

**Write no code.** Don't create or change application code, configuration or dependencies, and don't install anything. The outputs are one issue comment and a label change, or the new tickets of a split the user approved. The only file you may edit is `docs/AI-WORKFLOW.md`, when `CLAUDE.md` requires it.

## 1. Check the ticket

The argument is the issue number: $ARGUMENTS

If none was given, list the open issues labelled `ready-for-enrichment` and ask which one.

Read the issue, its labels and its comments with `gh`. Continue only if it is open and labelled `ready-for-enrichment`. Otherwise say why you stopped, and change nothing.

## 2. Gather the facts

Look these up yourself before asking anything:

- `docs/SPEC.md` (or the spec the user names), `GLOSSARY.md` and `docs/adr/`
- the parent issue, and the tickets next to this one or that depend on it, to see where its scope ends
- the existing code, and any plans already posted on finished or enriched tickets
- the tools installed on this machine, where the ticket depends on them
- current versions and service support from the web, where a decision depends on them. Say what you couldn't confirm.

Pay attention to spec details marked **(proposed)** or listed as undecided that this ticket touches. The user decides them.

## 3. Check the size

Keep tickets small. Before grilling, judge whether this ticket is too big. Signs that it is:

- it delivers more than one behaviour that could be verified on its own
- it won't fit, with its tests, in one fresh agent session
- it would make a pull request too large to review in one sitting
- it has more than about five acceptance criteria, or criteria that don't depend on each other
- it needs so many separate decisions that the plan would be hard to hold in mind

Tell the user your verdict and the reason in a line or two. If the ticket is small enough, continue to the next step.

If it is too big, suggest a split before asking any other question. For each new ticket, show its title, what it delivers, its acceptance criteria and what blocks it. Follow the slice rules and issue template in `.claude/skills/to-tickets/SKILL.md`: each ticket is a thin working slice, not one layer. Every original acceptance criterion must land in a new ticket. Show the trade-off between splitting and keeping it, then let the user decide.

- **Keep it:** continue to the next step.
- **Split it:** revise until the user approves the breakdown and the publishing below. Then:
  1. Create the new issues, blockers first, labelled `ready-for-enrichment`, as sub-issues of the original's parent.
  2. Set native blocking links, including moving the original's links onto the new tickets.
  3. Comment on the original with links to its replacements, remove `ready-for-enrichment`, and close it as not planned. Leave its title and description unchanged.
  4. Check the result on GitHub, report it, and ask which new ticket to enrich. Enrich it only once the user chooses.

If grilling later shows that the ticket has grown too big, stop and suggest a split then.

## 4. Grill

Call the Skill tool with "grill-me", and follow it. If the call fails, stop and tell the user. The rules below extend that skill and the skills it calls, and win where they differ.

**Opening.** Before the first questions, say in a few lines what the ticket asks for, what exists today and the flow you're building towards.

**Pace.** Ask about three questions per turn, and only one when the topic is hard. This replaces asking the whole frontier at once.

**Plain English.** Explain any term the user may not know. Show how it works with a short flow or a concrete example from this project.

**Trade-offs.** Every question has a table between the question and the ➡️ recommendation, with the recommended option first and in bold:

| Option | ✅ | ❌ |
|---|---|---|
| **<recommended>** | <what you gain> | <what you give up> |
| <alternative> | <what you gain> | <what you give up> |

Always state what the recommendation costs. Keep each cell to one short line.

**Ownership.**
- The user makes every decision. An unanswered or unclear answer is still open: ask again.
- When asked to explain further, compare the options with an example, then ask again.
- When the user's experience or priorities change which option is best, change your recommendation and say why.
- If a decision contradicts the spec, the glossary or an ADR, point it out and let the user choose.

Cover at least what the ticket builds and leaves to other tickets, the tools and libraries, the structure and behaviour, what happens on failure, and how the result is verified.

## 5. Confirm the plan

When nothing is left open, show the whole plan:

- the goal, with its flow
- the ticket type and why: **tests and code**, **tests only** or **code only** (existing behaviour changes shape but not what it does, so the existing tests cover it)
- a table of decisions, each with its accepted cost
- **details you filled in that weren't discussed**, listed separately
- a verification checklist that covers every acceptance criterion

Ask the user to confirm it. If they change anything, show the updated plan and ask again. Publish only after an explicit yes to the latest version.

## 6. Publish

1. Write the plan to a temporary file and post it as a new comment with `gh issue comment`. **Leave the issue title and description unchanged.** The implementing agent hasn't seen this conversation, so the comment must stand on its own. Start it with `## Agreed implementation plan`, then a line such as `**Ticket type:** tests and code`.
2. GitHub notifies anyone named with `@`, so put package names such as `@nestjs/core` in backticks.
3. Once the comment is posted, add `ready-for-agent` and remove `ready-for-enrichment`.
4. Read the issue again to check the comment, the labels and the unchanged description.

Reply with a link to the comment, the label change, and anything the spec or other tickets now need updating. Don't start implementing.
