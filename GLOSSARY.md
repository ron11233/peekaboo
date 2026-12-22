# Peekaboo

A service that watches parts of public web pages for its users and tells them when those parts change.

## Language

**User**:
A person with an account who owns **Watches**.

**Watch**:
A **User**'s standing request to be told when one chosen part of a public web page changes.
_Avoid_: Monitor, tracker, subscription

**Pending**:
The state of a new **Watch** until its **User** confirms the first **Baseline**.
_Avoid_: Draft, unconfirmed

**Active**:
The state of a **Watch** that has a confirmed **Baseline** and is being checked.
_Avoid_: Enabled, live

**Check**:
One attempt by the service to observe the current value of a **Watch**.
_Avoid_: Scan, poll, scrape

**Baseline**:
The value a **Check** is compared against. The **User** confirms the first one, and each **Change** replaces it.
_Avoid_: Original value, snapshot

**Change**:
A value that a **Check** finds different from the **Baseline**, and still different on a second look within the same **Check**.
_Avoid_: Update, diff

**Failure**:
A **Check** that could not observe a value, for example because the page was blocked. A **Failure** is never a **Change**.
_Avoid_: Error

**Broken**:
The final state of a **Watch** after several **Failures** in a row. A Broken **Watch** is no longer checked.
_Avoid_: Dead, disabled

**Alert**:
A message telling a **User** that a **Watch** has a **Change** or has become **Broken**.
_Avoid_: Notification

### Scheduling

**Job**:
A piece of work the service runs once or on a repeating interval. An **Active** **Watch** has one Job for its **Checks**, and a new **Watch** has a one-off Job for its first **Check**.
_Avoid_: Schedule, cron, task

**Execution**:
One run of a **Job** at its due time. Each **Check** comes from one Execution, which is tried again after a **Failure** until the **Watch** is **Broken**.
_Avoid_: Run, attempt, instance
