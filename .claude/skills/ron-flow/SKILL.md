---
name: ron-flow
description: Take one ticket from enrichment to a pull request - enrich it and stop for a clean session; on the next run, preview the change, get the tests reviewed and frozen, then run the developer, then CI on a draft pull request alongside QA and the reviewer, with up to two rounds for the tests and three for the code, report what was built, then mark the pull request ready without merging.
argument-hint: "<issue number> [spec path]"
disable-model-invocation: true
---

Take one ticket from enrichment to a pull request by coordinating other agents.

The arguments are the issue number and, optionally, the spec: $ARGUMENTS

If no issue number was given, list the open issues labelled `ready-for-enrichment` or `ready-for-agent` and ask which one. The spec defaults to `docs/SPEC.md`. Give the issue number and the spec path to every agent.

## Your role

You coordinate. Don't write, fix or test code yourself, except for a test change the user approved (see below), and don't edit an agent's findings. Running this skill is the user's request to use the `change-review`, `developer`, `qa` and `reviewer` agents. Run them in the background, never replace one with your own work, and tell the user in a line when each step starts and ends.

## 0. Pre-checks

Stop and say why if any of these fails:

- The issue is open and labelled `ready-for-enrichment` or `ready-for-agent`.
- All four agents are available.
- There are no uncommitted changes.

Then switch to `main` and update it with `git pull --ff-only`. If a branch or pull request for this issue already exists, ask the user how to continue before changing anything.

## 1. Enrich

If the issue is labelled `ready-for-agent`, skip this step.

Otherwise call the Skill tool with "enricher" and the issue number, tell it which spec to use, and follow it.

Then always stop, so development starts in a clean session. Don't start any agent. If the issue is now labelled `ready-for-agent`, tell the user to type `/clear` and then `/ron-flow` with the same arguments. If enrichment split the ticket, wasn't confirmed or failed, say so.

## 2. Ticket type and preview

Read the ticket type from the agreed plan on the issue. If the plan names none, ask the user.

| Ticket type | Phases |
|---|---|
| tests and code | tests, then code |
| tests only | tests, then one QA run |
| code only | code |

Note the commit of `main` as the base commit. Then start both agents in one message, so they run in parallel:

- `change-review` in **preview** mode, with the base commit.
- `developer`, for this issue, with the ticket type and the step of the first phase (`tests` or `code`).

When the preview arrives, show it to the user in full. Don't hold the developer back for it. If the user objects to the direction, stop the developer and ask how to continue.

## 3. Phases

The tests phase has at most 2 rounds and the code phase at most 3. In each round after the first, send the failing report word for word to the same developer agent, and ask it to fix those findings on the same branch. After a phase's last round, stop the phase whatever the result. Never start an extra round.

### Tests phase

1. **Developer**, `tests` step.
2. **Reviewer.** After the developer reports DONE, start a new `reviewer` agent in **test review** mode with the ticket type, the branch, the commit, the base commit and the developer's report word for word.

A round succeeds when the reviewer returns APPROVE. The reviewed commit is then the **frozen test commit**. If round 2 doesn't succeed, stop and ask the user; don't start the code phase.

For a **tests only** ticket, then publish as in step 2 of the code phase and start one `qa` agent with the branch and commit. If CI or QA fails, stop and ask the user.

### Code phase

1. **Developer.** In round 1, start a new `developer` agent for the `code` step, with the ticket type, the branch and, if there is one, the frozen test commit.
2. **Publish.** After the developer reports DONE, push the branch. The first time, open a **draft** pull request against `main` with `Closes #<issue>` in the description. This starts CI: wait for its checks in the background (for example `gh pr checks <number> --watch`). A pull request that changes only text gets no checks, which counts as passed. If CI can't run at all, stop and ask.
3. **QA and reviewer, at the same time as CI.** In one message, start a new `qa` agent and a new `reviewer` agent, each with the branch, the commit and any frozen test commit. In a later round, also give `qa` the previous round's commit and the failing report. Add no other testing instructions: `qa` chooses what to try.

A round succeeds when CI passes, QA returns PASS and the reviewer returns APPROVE. Wait for all three before you decide. Otherwise, in round 1 or 2, start the next round and send the developer every failing report together: for CI, the failing check names and their failing test output word for word from the log. A fix always goes through CI, QA and the reviewer again.

In a **code only** ticket, the developer started in section 2 is the round 1 developer: don't start another.

### An agent that stops before its report

A report that only says the agent is waiting (an "interim hold"), or a notification that the agent stopped with its own background work running, is not a verdict. Don't start the next step. Wait for the notification that the agent has finished, then ask it once with SendMessage for its final report. If that report doesn't arrive, read the report file the agent wrote (`~/qa-report-<ticket>.md` for QA) and use it word for word. If there is none, tell the user and ask how to continue.

### When to stop and ask

Stop and ask the user when:

- the developer reports BLOCKED
- QA fails only because the machine stopped the stack from running, or CI fails for a reason outside the code
- a finding contradicts the agreed plan or the spec
- a fix would require changing a frozen test, or any test that was already on the base commit

Adding tests is always allowed and needs no approval: new test files, cases and helpers are not a change to a frozen test.

Continuing after the user's answer stays in the same round.

### Changing a frozen test

The developer can't do this. Show the user the exact change, why it is needed and what coverage is lost. Only after an explicit yes, make that change and nothing else, in a separate commit. That commit becomes the frozen test commit. Send any other fixes to the developer. Then continue with QA and the reviewer, telling them what the user approved.

## 4. Result report

When the phases end, passed or not, wait for the preview if it is still running. If there are new commits, start a new `change-review` agent in **result** mode with the branch, the commit, the base commit and the full preview report. Show its report to the user in full.

## 5. Finish

Summarise the rounds used in each phase, the branch and commits, the frozen test commit, the latest QA and reviewer verdicts, and every open finding.

- **Every phase succeeded (for tests only, including CI and the QA run) and the result report doesn't say the change is unsafe to merge:** don't ask. Mark the pull request ready (`gh pr ready <number>`), give the user the link and point out any concern in the result report.
- **Otherwise:** leave the pull request as a draft, or push nothing if there is none, and ask how to continue.

The repository may be public, so whatever you push can be read at once. Never merge, even when CI passes. Only the user merges, or tells you to.
