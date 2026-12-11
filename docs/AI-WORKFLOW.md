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
- **Result:** Run on 2026-11-28. It proposed 19 tickets; some were too big, and after I asked for all of them to be small it split them into 34. It expected tracker settings this project hasn't written down, so I confirmed GitHub issues. It published the spec as parent issue #3 with 34 sub-issues (#4 to #37); a check on GitHub showed all 35 labelled `ready-for-enrichment` only. On 2026-11-28 the first ticket, #4, was enriched: after a grilling session and my confirmation, the agent posted the agreed plan as a comment, left the description unchanged, and replaced the label with `ready-for-agent`. Whether agents wait for enrichment is not yet observed.

### 7. Added the `grill-me` skill

- **Date:** 2026-11-28
- **Files:** `.claude/skills/grill-me/`, `skills-lock.json`
- **Problem:** I asked to install `grill-me` and `grilling`; I didn't state a reason.
- **Change:** Installed both from `mattpocock/skills` with `npx skills@latest add`. `grill-me` is new and only calls `grilling`, which was already installed; its files didn't change.
- **Design choice:** An existing skill, from the same source as the others. Copied into the project for Claude Code, run non-interactively.
- **Known risk:** `grill-me` skips `grill-with-docs`, so the trade-off table rule from entry 1 doesn't apply to it, and it doesn't call `domain-modeling`.
- **Result:** Run on 2026-11-28 to plan ticket #4, with my request to show trade-offs and keep the decisions mine. It asked its decisions in rounds with trade-off tables. After I mentioned experience with TypeORM, it compared the two libraries and changed its recommendation from Kysely to TypeORM. After I confirmed the plan, it was posted on #4.

### 8. Added my own `enricher` skill

- **Date:** 2026-11-28
- **File:** `.claude/skills/enricher/SKILL.md`
- **Problem:** Enriching ticket #4 took a long prompt, and I want the same process for every ticket without repeating it.
- **Change:** Wrote a skill that takes a ticket labelled `ready-for-enrichment`, reads the spec, grills me with trade-offs, and after I confirm the plan posts it as a comment and relabels the ticket `ready-for-agent`. It writes no code.
- **Design choice:** A new skill that uses `grill-me`, which I asked for in place of the first version's direct call to `grilling`. It calls `grill-me` with the Skill tool, which needed the edit in entry 9. The trade-off table and plain-English pacing are written into it, so they don't depend on memory or on `grill-with-docs`. Only I can start it, because it publishes to GitHub.
- **Known risk:** Writing no code is an instruction, not enforced. The trade-off table is now defined in two skills, which can drift apart.
- **Result:** Not yet observed.

### 9. Let the agent call `grill-me`

- **Date:** 2026-11-28
- **Files:** `.claude/skills/grill-me/SKILL.md`, `.claude/skills/enricher/SKILL.md`
- **Problem:** I want `enricher` to run the real `grill-me` skill, but its `disable-model-invocation: true` setting let only me start it. Reading its file instead didn't count as running it.
- **Change:** Removed that line from `grill-me`, and changed `enricher` to call it with the Skill tool.
- **Design choice:** Removed the line only, without a hook that would refuse other agent calls, because an unwanted interview is easy to stop.
- **Known risk:** The agent can now start `grill-me` at other times. Updating the skill from upstream may restore the line and break `enricher`'s call. The call is still an instruction, not enforced.
- **Result:** In the same session `grill-me` appeared in the list of skills the agent can call. A run of `enricher` calling it is not yet observed.

### 10. `enricher` checks ticket size first

- **Date:** 2026-11-28
- **File:** `.claude/skills/enricher/SKILL.md`
- **Problem:** I want to keep tasks small, and enrichment accepted a ticket of any size.
- **Change:** Added a step before grilling that judges whether the ticket is too big and, if so, suggests a split. After I approve it, the skill creates the new tickets, moves the blocking links and closes the original as replaced.
- **Design choice:** The check comes before grilling, so no decisions are spent on a ticket that will be split. It reuses the slice rules and issue template of `to-tickets` rather than copying them.
- **Known risk:** "Too big" is the agent's judgement. A split changes several issues, and a failure partway could leave them inconsistent. It depends on the path of the `to-tickets` file.
- **Result:** Not yet observed.

### 11. Added the `developer` subagent

- **Date:** 2026-11-28
- **File:** `.claude/agents/developer.md`
- **Problem:** Developing ticket #4 took a long prompt and two approvals, and I want the same process as a reusable agent.
- **Change:** The agent drafted instructions from the #4 session, and I reviewed them before the file was created. The subagent writes failing tests, commits them, implements, commits and reports back. It never pushes or merges.
- **Design choice:** I removed both approval gates, so it works on its own. Committed tests stay frozen, so they can't be weakened to fit the code. It may install project dependencies inside the repo, but not system software or change anything outside it. Lessons from #4 are written in: fail fast, tests that survive later tickets, and running the documented commands for real.
- **Known risk:** The rules are instructions, not enforced. The agent writes, reviews and freezes its own tests, so a weak test can slip through. A ticket that needs system software, like #4, would stop as blocked.
- **Result:** First used to fix two QA findings on #4. It committed failing tests (`b9716e4`), then the fix (`e22ac2d`), left those tests unchanged and did not push. The calling session told it to leave my uncommitted files alone, and it continued. The host had no working Node 24, so it ran 80 of 84 tests and reported blocked, but committed anyway, against its rule not to commit failing code, and said so. All 84 passed when the calling session reran them on Node 24. One test checks the copied files but not the running code, which was verified separately. The run took about 1 hour 45 minutes. Second use, on 2026-11-29, applied a code review to #4. The calling session allowed changes to committed tests as far as the review described. It committed the tests (`b254c93`), then the fix (`1acc97a`), did not push, and reported 42 of 42 passing. One new test passed before the fix, which it reported. Another session ran the same suite at the same time, so it discarded the affected runs. A command to stop its own test processes was denied, and it used the task-stop tool. The run took about 1 hour 15 minutes.

### 12. Added the `qa` subagent

- **Date:** 2026-11-29
- **File:** `.claude/agents/qa.md`
- **Problem:** QA of ticket #4 was done from a one-off prompt, and I want the same checks as a reusable agent.
- **Change:** The agent proposed thin instructions based on the #4 QA session, and I reviewed them before the file was created. The subagent tests a branch against the spec, the ticket and its comments, and returns PASS or FAIL with findings. The main session decides what to do next.
- **Design choice:** It reports only findings of medium severity or higher. It never fixes anything or calls the developer. It has only `Bash` and `Read`, so it cannot start another agent or use the file editing tools. It adds no tests to the repo. Lessons from #4 are written in: experiment on a copy, and rerun failures that may come from the machine.
- **Known risk:** `Bash` can still change files, so "never change the repository" is only an instruction. Severity is the agent's judgement, and a real problem rated minor is never reported.
- **Result:** First used on #4 at `1acc97a`. It returned PASS with no findings: 42 of 42 tests passed, and its 14 deliberate breakages were all caught. It listed behaviour that had lost automated tests, worked on a copy and left the repository clean. The run took about 33 minutes.

### 13. Added the `reviewer` subagent

- **Date:** 2026-11-29
- **File:** `.claude/agents/reviewer.md`
- **Problem:** The code review of PR #41 was done from a one-off prompt, and I want the same review as a reusable agent.
- **Change:** The agent proposed instructions based on that review session, and I approved them before the file was created. The subagent reviews a branch for correctness, simplicity and maintainability, and returns APPROVE or REQUEST CHANGES with suggested changes.
- **Design choice:** It reports only large or blocking findings. I kept that bar over "medium or higher", which `qa` uses. It never fixes anything and has only `Bash` and `Read`. Unlike `qa`, it is not told to run the full test suite. Lessons from the review are written in: read the next tickets, reproduce bugs, and try a simpler alternative before suggesting it.
- **Known risk:** `Bash` can still change files, so "never change the repository" is only an instruction. What counts as large is the agent's judgement.
- **Result:** First used on #4 at `1acc97a`. It returned APPROVE with two findings. It showed that a database query during application startup fails, which the earlier review had missed, and tried a simpler replacement. Its second suggestion was marked untested. It also ran the full test suite, which it was not told to do. Two of its commands were denied, and it did not retry them. The run took about 21 minutes.

### 14. Added the `change-review` subagent

- **Date:** 2026-11-29
- **File:** `.claude/agents/change-review.md`
- **Problem:** I had PR #41 explained and checked for upstream and downstream problems in a one-off session, and I want the same report as a reusable agent.
- **Change:** The agent suggested an outline based on that session, and I approved it before the file was created. The subagent explains why a change was needed, whether it answers the issue, shows a diagram and a file list, and says whether upstream or downstream effects are a problem.
- **Design choice:** It runs no tests, because other agents already cover that, so its verdict rests on reading and says so. It has only `Bash` and `Read`. Report sections have length limits, because I repeatedly asked for a shorter downstream section. Entries 11 to 13 are on the branch of PR #41, so this one is numbered 14.
- **Known risk:** `Bash` can still change files or run tests, so those rules are only instructions. Problems that show only when the code runs can be missed: in the original session, the startup query failure was found by running the code.
- **Result:** First used on #5 on 2026-11-30, in result mode. It reported no blocker, but said the branch was not safe to merge until the GitHub run passed. That first run then failed three tests. It could not confirm the token error message by reading, although `qa` had seen it by running.

### 15. Added the `ron-flow` skill

- **Date:** 2026-11-29
- **File:** `.claude/skills/ron-flow/SKILL.md`
- **Problem:** Taking a ticket from enrichment to review means starting each skill and subagent by hand, and I want one command for the whole flow.
- **Change:** The agent proposed the flow, and I approved it before the file was created. The skill takes an issue number and a spec, runs `enricher`, starts a `change-review` preview beside `developer`, then runs `qa` and `reviewer`, ends with a second `change-review` report, and asks me before pushing and opening a pull request. It never merges.
- **Design choice:** I limited the loop to 2 rounds to start with, instead of the 5 I first asked for. The same developer agent continues between rounds, while `qa` and `reviewer` start fresh. The main session passes findings on unchanged and fixes nothing itself. Only I can start the skill.
- **Known risk:** The order and the round limit are instructions, not enforced. Runs are long: single agent runs have taken from 21 minutes to 1 hour 45 minutes. Stopping the developer after reading the preview throws away its work.
- **Result:** First used on 2026-11-29 on #5. The pre-checks passed and enrichment ran. It stopped before development because installing Node 24 and adding the LocalStack token needed a restart. The next run, on 2026-11-29 and 30, went through every step. Round 1: `qa` passed and `reviewer` asked to delete tests. Round 2: the developer reported blocked, because it may not change committed tests; the main session made the change with my approval, then `qa` passed and `reviewer` approved. It opened PR #45 after my yes. The GitHub run failed three tests, which the main session fixed outside the loop, and it merged when I asked it to.

### 16. Let the agent call `enricher`

- **Date:** 2026-11-29
- **File:** `.claude/skills/enricher/SKILL.md`
- **Problem:** `ron-flow` has to run `enricher`, but its `disable-model-invocation: true` setting let only me start it.
- **Change:** Removed that line.
- **Design choice:** The same change as entry 9 made to `grill-me`. It replaces the "only I can start it" choice in entry 8. Nothing is published without my confirmation of the plan.
- **Known risk:** The agent can now start `enricher` at other times. That rule and the confirmation before publishing are instructions, not enforced.
- **Result:** On 2026-11-29 `ron-flow` called `enricher` on #5. The plan was posted after my confirmation.

### 17. Preview mode for `change-review`

- **Date:** 2026-11-29
- **File:** `.claude/agents/change-review.md`
- **Problem:** I want to know about a change before it is built, to avoid wasting a run, and also what was really built, because the code can differ from what was expected.
- **Change:** Added a preview mode that reports the expected change from the ticket and the existing code. The existing report gained a section on differences from the preview.
- **Design choice:** Two reports from the same agent in a similar format, so they are easy to compare, over a preview written by the main session or a final report only. The preview runs beside the developer and doesn't block it.
- **Known risk:** The preview is a guess and may mislead. It adds an agent run to every ticket.
- **Result:** First used on #5. The preview ran beside the developer, and the result report listed three differences from it. The preview named Compose version differences as a way the first GitHub run could fail, and that run failed until the Compose version was pinned.

### 18. `ron-flow` stops after enrichment

- **Date:** 2026-11-29
- **File:** `.claude/skills/ron-flow/SKILL.md`
- **Problem:** After enriching #5, the plan was on the ticket, but development would have continued in a session still carrying the whole enrichment conversation.
- **Change:** After enrichment the skill now always stops and tells me to type `/clear` and run it again. A run on a `ready-for-agent` ticket starts at the preview and development.
- **Design choice:** A manual `/clear` over asking each time, or handing the rest to a fresh coordinator agent, which would be harder to follow. The agent found no way to clear the session itself.
- **Known risk:** The stop is an instruction, not enforced, and each new ticket needs two commands.
- **Result:** On 2026-11-29 a run on #5, already `ready-for-agent`, started at the preview and development.

### 19. Tests are reviewed and frozen before the code

- **Date:** 2026-11-30
- **Files:** `.claude/skills/ron-flow/SKILL.md`, `.claude/skills/enricher/SKILL.md`, `.claude/agents/developer.md`, `.claude/agents/reviewer.md`, `.claude/agents/qa.md`
- **Problem:** On #5, nobody reviewed the tests before they were frozen. The code review then asked to delete some of them, and the developer could not do it even after I approved: its rules forbid changing committed tests, and it did not accept approval passed on by the main session.
- **Change:** I proposed separate loops for tests and code, and the agent drafted it. `enricher` records a ticket type. For tests and code, `developer` writes the tests, `reviewer` checks them in a new test review mode and its approval freezes them, then a code loop runs. Tests-only tickets end with one QA run, and code-only tickets skip the tests loop. If a frozen test must change, the main session makes the exact change I approve.
- **Design choice:** The tests loop has no QA, on the agent's advice: new tests are meant to fail before the code exists. A new developer agent writes the code. Each loop is limited to 2 rounds. The main session editing a test is a narrow exception to "the coordinator writes no code", chosen over letting the developer accept relayed approval.
- **Known risk:** The freeze and the exception are instructions, not enforced. Some bad tests only show once the code runs or on another machine. Every tests and code ticket gets an extra developer and review step.
- **Result:** First used on #6 on 2026-11-30. The test review found that no test would catch a Google check that ignored the audience. The developer added one in round 2 and the tests were frozen. The code developer changed no frozen test, but added one test file afterwards, which got no test review.

### 20. Only `qa` runs the full suite, and the code gets three rounds

- **Date:** 2026-11-30
- **Files:** `.claude/agents/developer.md`, `.claude/agents/qa.md`, `.claude/skills/ron-flow/SKILL.md`
- **Problem:** On #6 the test suite was the bottleneck. A full run took about 23 minutes, the developer ran it twice in each code round, and `qa` ran it again on the same commit minutes later.
- **Change:** I questioned the double run, and the agent drafted the rules. `developer` runs the ticket's new tests, the type check and the build, plus any file a failing report names; older files only for a clear reason. `qa` stays the one full run on this machine and must wait for its result. The code phase gets up to 3 rounds; the tests phase stays at 2. The CI workflow was also split into three groups that run at the same time.
- **Design choice:** `qa` keeps the full run, not the developer, because it is an independent check. A required run of "affected" tests was dropped: on #6 shared files changed, so almost any test counted as affected.
- **Known risk:** A broken older test now shows only in `qa`, which costs another round. A developer run without `qa` after it leaves the full suite to CI.
- **Result:** Not yet observed.

### 21. A model and effort level for each subagent

- **Date:** 2026-11-30
- **Files:** `.claude/agents/reviewer.md`, `.claude/agents/developer.md`, `.claude/agents/qa.md`, `.claude/agents/change-review.md`
- **Problem:** All four subagents followed the session's model and effort, so every role got the same, whatever it needed.
- **Change:** In a `grill-me` session the agent proposed settings with trade-offs, and I approved them: `reviewer` on Opus at high effort, `developer` and `qa` on Sonnet at high, `change-review` on Sonnet at low.
- **Design choice:** The stronger model goes where a mistake is hardest to catch. All four change at once, although the agent suggested starting with two. Enrichment and the coordinator follow my session; I declined an extra step in `ron-flow` that would remind me to switch to Opus for planning. Entry 20 is on the branch of PR #50, so this one is numbered 21.
- **Known risk:** The choices are judgement, not measurements, and changing all four with the new test rules makes causes hard to tell apart. The aliases `opus` and `sonnet` move to newer models over time. The `CLAUDE_CODE_EFFORT_LEVEL` environment variable would override the effort settings.
- **Result:** Not yet observed.

### 22. Adding tests is always allowed

- **Date:** 2026-12-01
- **Files:** `.claude/agents/developer.md`, `.claude/agents/qa.md`, `.claude/agents/reviewer.md`, `.claude/skills/ron-flow/SKILL.md`
- **Problem:** On #56 the code reviewer found a selector bug, and the fix went in without a test. QA wrote that no test covered it "because the tests are frozen. Adding one needs your approval", and the main session passed that on. The developer's rules already said "You may only add tests", but `qa`, `reviewer` and `ron-flow` only said frozen tests must be "unchanged", which reads as if adding one is a change.
- **Change:** I asked for adding tests to be always allowed. All four files now say so: new test files, cases and helpers need no approval, after the freeze too. Frozen still means an existing test, helper or test setting needs my approval to change. The developer adds a test when a code-step fix has none and lists tests added after the freeze. The reviewer reviews them with the code and may suggest one.
- **Design choice:** Only adding is relaxed. Protection of the tests already on `main` stays, because those guard earlier tickets. Tests added after the freeze get a code review but no separate test review, so no extra round is needed.
- **Known risk:** A test added during the code step is written after the code, so it is not first seen failing, and it gets less scrutiny than a test review. A code-only ticket that needs new behaviour tested still makes the developer report BLOCKED.
- **Result:** Not yet observed.

### 23. `ron-flow` opens the pull request itself when everything passed

- **Date:** 2026-12-01
- **File:** `.claude/skills/ron-flow/SKILL.md`
- **Problem:** On #8 every phase passed in its first round, and `ron-flow` still stopped to ask whether to push. I said yes and then had to ask separately for the CI result before merging myself, so the pause added a turn without adding a decision.
- **Change:** I asked for the flow to push and open the pull request without asking when the tests phase, QA and the code review all passed and the result report doesn't call the change unsafe to merge. It then waits for the pull request's CI checks and reports them. If a check fails, it names the check and asks how to continue. It still never merges, even when CI passes.
- **Design choice:** Merging stays with me, so a pull request is the last thing the flow does on its own. A result report that calls the change unsafe still stops the flow before pushing, like a failed phase.
- **Known risk:** A concern in the result report that isn't phrased as "unsafe" no longer stops the push; I only see it next to the link. Waiting for CI keeps the session busy for as long as the slowest CI group runs (about 25 minutes on #8).
- **Result:** Not yet observed.

### 24. `developer`, `qa` and `reviewer` drop to medium effort

- **Date:** 2026-12-02
- **Files:** `.claude/agents/developer.md`, `.claude/agents/qa.md`, `.claude/agents/reviewer.md`
- **Problem:** After #9, which ran the three subagents at high effort (entry 21), I asked for every subagent at high effort to run at medium. I gave no reason when I asked.
- **Change:** `developer`, `qa` and `reviewer` go from `effort: high` to `effort: medium`. Models are unchanged: `reviewer` on Opus, `developer` and `qa` on Sonnet. `change-review` stays at low.
- **Design choice:** Only effort changes, not models, so any difference in later tickets can be traced to effort alone.
- **Known risk:** Less thinking can mean findings missed in test review, QA or code review, which then show up later in CI or a later ticket. On #9 the high-effort reviewers caught a frozen-test conflict and a bad-port test case that the developer had missed. The `CLAUDE_CODE_EFFORT_LEVEL` environment variable would still override these settings.
- **Result:** Not yet observed.

### 25. `qa` runs only the ticket's tests and spends the time trying to break it

- **Date:** 2026-12-02
- **File:** `.claude/agents/qa.md`
- **Problem:** On #10 the `qa` agent ran for 63 minutes and spent almost all of it on the full suite. Its first full run (37.6 minutes) failed 86 of 199 tests because it had copied the code into the session's temporary folder, which Docker can't mount, so LocalStack never got its queue script. It noticed only when the run ended, then repeated the mistake in a second copy before finding the cause. Only then did it run files 09 and 16 to 21 from a clone under the home folder (14 minutes). It did almost no manual testing. CI runs the same suite in about 25 minutes on three machines.
- **Change:** I asked for QA to run only the ticket's own test files, the type check and the build, and leave the full suite to CI. It now clones into a new folder under the home folder, runs one cheap test first and stops if that fails, and spends the saved time on trying to break the change. Its report says the full suite was left to CI. If CI fails, the flow goes through another execution round.
- **Design choice:** I accept an occasional extra round after CI finds a regression, in return for a much shorter QA step. `ron-flow` is unchanged: it already stops and asks when a CI check fails.
- **Known risk:** A regression in an older test file is found only after the pull request is open, and costs a developer round. The cheap first test checks the Docker setup, not the ticket. The "home folder" fix assumes a Mac with Docker Desktop.
- **Result:** Observed 2026-12-05 on #20: the known risk happened. QA passed round 1, then CI failed an older scheduler test (`tests/27`), which cost a second round of about 2 h 40.

### 26. Agents wait for their own runs before they report

- **Date:** 2026-12-02
- **Files:** `.claude/agents/qa.md`, `.claude/agents/developer.md`, `.claude/skills/ron-flow/SKILL.md`
- **Problem:** On #11 the `qa` agent started its test run in the background and ended its turn to wait. Its only hand-back was the note "Waiting for the regression run to finish. This is an interim hold". When the run finished, its final report was refused, and I had to paste it to the coordinator myself. The coordinator also asked for the report too early, and did not ask again after the finish notification. `qa` had only Bash and Read, so it had no way to wait.
- **Change:** `qa` gets the Monitor tool and a rule not to end its turn or report while a command it started is still running. It also writes its final report to `~/qa-report-<ticket>.md` before handing back. `developer` gets the same "don't stop while a run is going" rule. `ron-flow` treats an interim or "waiting" stop as no verdict: it waits for the finish notification, asks once for the report, and falls back to the report file.
- **Design choice:** Prevention in the agent, plus a fallback in the skill, because the one-report limit is the harness's and I can't change it.
- **Known risk:** I haven't checked that a subagent can use Monitor; if it can't, `qa` is back to having no way to wait, and the report file is the only protection. The report file lives in the home folder and can go stale between tickets.
- **Result:** Not yet observed.

### 27. Added the `ron-short-flow` skill

- **Date:** 2026-12-05
- **File:** `.claude/skills/ron-short-flow/SKILL.md`
- **Problem:** I wanted the same flow as `ron-flow` without the tests-first phase, going straight to developer, QA and reviewer. I gave no reason when I asked.
- **Change:** A second skill, copied from `ron-flow`, with no separate tests step and no test review. The developer writes tests and code in one run, then QA and the reviewer check it, for up to 3 rounds. Enrichment, preview, result report, pull request and CI wait are unchanged. `ron-flow` and the agents are unchanged.
- **Design choice:** A separate skill, so I choose per ticket. The developer is still test-first, and its test commit is still frozen. The reviewer is told that the tests had no separate review. A tests only ticket now also gets the code reviewer, which `ron-flow` doesn't run for it.
- **Known risk:** A weak or wrong test is found only after the code is written. Because the test commit is frozen, fixing one then needs my approval. The two skills share most of their text, so a later change to one has to be copied to the other.
- **Result:** Observed 2026-12-05 on #20: the flow reached a merged pull request in 2 rounds, about 5 hours in all. Round 1 passed QA and the reviewer but failed CI.

### 28. CI runs the tests alongside `qa` and the reviewer

- **Date:** 2026-12-05
- **Files:** `.claude/agents/developer.md`, `.claude/agents/qa.md`, `.claude/skills/ron-short-flow/SKILL.md`, `.claude/skills/ron-flow/SKILL.md` (with `.github/workflows/tests.yml` and `tests/`)
- **Problem:** #20 took about 5 hours. The developer, `qa` and CI ran one after another and repeated the same test runs, and the developer left out `tests/27`, so a regression was found only by CI and cost a second round. In that round the coordinator added testing instructions to `qa`, which then ran for 97 minutes. The repository was then made public, so CI minutes are free.
- **Change:** The developer runs only the new tests and any a failing report names. The flow opens a draft pull request right after the developer, and CI, `qa` and the reviewer work at the same time. `qa` runs no test files (except for a tests only ticket) and spends about 20 minutes trying to break the change. CI has 12 groups instead of 6. The developer is told to avoid needless slow tests.
- **Design choice:** CI is the only place older tests run, so nobody has to guess which are related. The pull request stays a draft until CI, `qa` and the reviewer all pass.
- **Known risk:** `qa`'s PASS no longer says the tests pass. Unreviewed code is public as soon as it is pushed. The reviewer may review code that a CI failure then changes. It relies on free CI, so making the repository private again means revisiting it. A time limit may leave cases untried, and fewer startup cases give less coverage.
- **Result:** Not yet observed.

### 29. `developer` moves from Sonnet to Opus

- **Date:** 2026-12-06
- **File:** `.claude/agents/developer.md`
- **Problem:** #21 needed 3 rounds and 2 extra fixes before it passed. Most of the rework came from the developer's code: it first looked up names in a way that let slow DNS stall the API, then fixed that in the API only, then added a lookup method that made tests depend on the machine's DNS. Each round cost about an hour of CI and `qa`. The plan also never considered slow DNS, so not all of it was the developer's. `qa` (Sonnet) and the reviewer (Opus) found the real defects.
- **Change:** `developer` goes from `model: sonnet` to `model: opus`. Effort stays `medium`. `qa`, `reviewer` and `change-review` are unchanged.
- **Design choice:** Only the model changes, so any difference in later tickets can be traced to it alone. I did not set high effort for risky tickets.
- **Known risk:** It costs more per ticket, and it is judged from one ticket. The plan, not the model, caused part of the rework. The alias `opus` moves to newer models over time. The `CLAUDE_CODE_EFFORT_LEVEL` environment variable would still override the effort setting.
- **Result:** Not yet observed.

### 30. Memory records the live AWS environment

- **Date:** 2026-12-11
- **File:** `~/.claude/projects/-Users-ronmizrahi-peekaboo/memory/aws-deployment.md` (and its line in `MEMORY.md`)
- **Problem:** Peekaboo was deployed to AWS for the first time. The live environment costs money and depends on settings that are kept outside the repository: the AWS profile names no region, SES sends from a verified Gmail address, the Google OAuth project is in testing mode, and an extension copy outside the repo points at the deployed API. A later session would not know any of this.
- **Change:** A project memory records these facts, says that Chromium's sandbox question is still open, and says that `down` deletes the data.
- **Design choice:** It holds only pointers and decisions: no account ID, secrets or client secret.
- **Known risk:** It goes stale after `down`, or once the API address changes. The memory says to check before relying on it.
- **Result:** Not yet observed.

## Design trade-offs

Product decisions I worked through with the agent, apart from the changes to the agents above.

### Alerts: risk sending twice, rather than not at all

- **Date:** 2026-12-03 (raised again while enriching #16; the spec already accepted the duplicate)
- **Problem:** Sending an email and saving "sent" in the database can't happen as one step. A crash or lost connection can fall between them.
- **Options:**

  | Option | ✅ | ❌ |
  |---|---|---|
  | **Send first, then mark sent** | An Alert isn't lost to a crash | The same email can arrive more than once |
  | Mark sent first, then send | Never a duplicate from a crash | A crash in between loses the email, and nothing shows it |

- **Choice:** Send first, then mark sent.
- **Accepted cost:** Duplicate emails in rare cases. A missed Change is worse for a User than hearing about it twice.
- **Limit:** This doesn't guarantee delivery. #16 plans to set an Alert aside after 5 failed attempts.
