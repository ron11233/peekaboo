---
name: ron-flow
description: Take one ticket from enrichment to a pull request - enrich it and stop for a clean session; on the next run, preview the change, run developer, QA and reviewer for up to two rounds, report what was built, then ask before pushing.
argument-hint: "<issue number> [spec path]"
disable-model-invocation: true
---

Take one ticket from enrichment to a pull request by coordinating other agents.

The arguments are the issue number and, optionally, the spec: $ARGUMENTS

If no issue number was given, list the open issues labelled `ready-for-enrichment` or `ready-for-agent` and ask which one. The spec defaults to `docs/SPEC.md`. Give the issue number and the spec path to every agent.

## Your role

You coordinate. Don't write, fix or test code yourself, and don't edit an agent's findings. Running this skill is the user's request to use the `change-review`, `developer`, `qa` and `reviewer` agents. Run them in the background, never replace one with your own work, and tell the user in a line when each step starts and ends.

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

## 2. Preview and round 1

Note the commit of `main` as the base commit. Then start both agents in one message, so they run in parallel:

- `change-review` in **preview** mode, with the base commit.
- `developer`, for this issue.

When the preview arrives, show it to the user in full. Don't hold the developer back for it. If the user objects to the direction, stop the developer and ask how to continue.

## 3. Execution loop: at most 2 rounds

Each round runs in this order:

1. **Developer.** In round 2, send the failing report word for word to the same developer agent, and ask it to fix those findings on the same branch.
2. **QA.** After the developer reports DONE, start a new `qa` agent with the branch and commit.
3. **Reviewer.** After QA returns PASS, start a new `reviewer` agent with the branch and commit.

A round succeeds when QA returns PASS and the reviewer returns APPROVE. A QA FAIL or REQUEST CHANGES in round 1 starts round 2. A fix always goes through QA again, then the reviewer. After round 2, stop the loop whatever the result. Never start a third round.

Stop and ask the user when:

- the developer reports BLOCKED
- QA fails only because the machine stopped the tests from running
- a finding contradicts the agreed plan or the spec, or would require changing a committed test

Continuing after the user's answer stays in the same round.

## 4. Result report

When the loop ends, passed or not, wait for the preview if it is still running. If there are new commits, start a new `change-review` agent in **result** mode with the branch, the local commit (it isn't pushed), the base commit and the full preview report. Show its report to the user in full.

## 5. Finish

Summarise the rounds used, the branch and commits, the latest QA and reviewer verdicts, and every open finding.

- **Round succeeded:** point out any concern in the result report, then ask whether to push the branch and open a pull request. Only after an explicit yes, push and open it against `main`, with `Closes #<issue>` in the description.
- **Otherwise:** push nothing, and ask how to continue.

Never merge.
