# Spec: Peekaboo MVP

Status: approved on 2026-11-28. Published as issue #3, with its tickets as sub-issues.

Details marked **(proposed)** were filled in while writing this spec, not discussed during design, and accepted when the spec was approved. Everything else was agreed during design. Terms follow the project glossary.

## Problem Statement

I care about one specific thing on a web page, such as a price or a stock message. To know when it changes, I have to keep reopening the page and comparing it from memory. I notice changes late or miss them, and I cannot tell the difference between "nothing changed" and "I stopped looking".

## Solution

A Chrome extension lets me pick an element on a public web page and create a Watch. The service shows me the value it can see, and once I confirm it as the Baseline, it Checks the Watch every 15 minutes, with my browser closed. I get an Alert by email when there is a Change, or when the Watch becomes Broken, so I am never left believing I am covered when I am not.

## User Stories

### Account
1. As a visitor, I want to sign in with Google, so that I can use the service without another password.
2. As a User, I want to stay signed in between browser sessions, so that I do not sign in for every Watch.
3. As a User, I want to see and manage only my own Watches, so that my activity stays private.
4. As a User, I want Alerts sent to the verified email of my Google account, so that I have nothing extra to set up.

### Creating a Watch
5. As a User, I want to pick an element by clicking it, so that I do not need to understand how the page is built.
6. As a User, I want to see which element is highlighted before I select it, so that I pick the right one.
7. As a User, I want to cancel picking, so that I can back out without creating anything.
8. As a User, I want to watch pages whose content is rendered by JavaScript, so that modern sites work.
9. As a User, I want to see that my new Watch is being checked, so that I know something is happening.
10. As a User, I want the first Check to run ahead of scheduled Checks, so that I am not kept waiting.
11. As a User, I want to see the value the service read, so that I can verify it matches what I meant.
12. As a User, I want to confirm that value as the Baseline, so that Checks start from something I agreed to.
13. As a User, I want to discard a Pending Watch whose value is wrong, so that I can try another element.
14. As a User, I want to be told why a value could not be read, so that I know whether to try again.
15. As a User, I want to be refused clearly when the page address is not allowed, so that I understand the limit.
16. As a User, I want to be told when I have reached my Watch limit, so that I can delete one.
17. As a User, I want to be told when I am creating Watches too quickly, so that I know to wait.
18. As a User, I want creation to fail visibly if the service cannot start the first Check, so that I do not wait for nothing.
19. As a User, I want abandoned Pending Watches to disappear after 24 hours, so that they do not use up my limit.

### Checking and Changes
20. As a User, I want my Active Watches checked every 15 minutes, so that I hear about Changes soon.
21. As a User, I want Checks to run while my browser is closed, so that I do not have to keep it open.
22. As a User, I want differences in spacing and line breaks ignored, so that I get no meaningless Alerts.
23. As a User, I want a different value looked at twice before it counts, so that a momentary glitch does not alert me.
24. As a User, I want a value that keeps moving to still alert me with the latest value, so that fast changes are not lost.
25. As a User, I want a value that returns to the Baseline on the second look to be ignored, so that flickers are not reported.
26. As a User, I want the new value to become the Baseline after a Change, so that I hear about the next one too.
27. As a User, I want a Check to read only the element I picked, so that other items with the same value do not confuse it.
28. As a User, I want a Failure never reported as a Change, so that I can trust Alerts.

### Alerts
29. As a User, I want an email showing the old value, the new value and the page link, so that I can act quickly.
30. As a User, I want one Alert for each Change, so that I am not spammed.
31. As a User, I want an Alert not to be lost when the email service is temporarily down, so that I still hear about the Change.
32. As a User, I want page text shown safely in emails, so that a page cannot inject content into my inbox.

### Failures and Broken Watches
33. As a User, I want temporary problems retried with increasing waits, so that a short outage does not end my Watch.
34. As a User, I want an Alert when my Watch becomes Broken, so that I know I am no longer covered.
35. As a User, I want the Broken Alert to give the reason, so that I know what to do.
36. As a User, I want "element not found" explained as possibly sold out or redesigned, so that I can go and look.
37. As a User, I want a successful Check to reset the failure count, so that occasional problems do not add up.
38. As a User, I want problems inside the service not to count against my Watch, so that it is not broken by mistake.
39. As a User, I want to be told to create a new Watch after one is Broken, so that I know it will not recover.

### Managing Watches
40. As a User, I want to list my Watches with status, current value and last Change, so that I can see what is covered.
41. As a User, I want to delete a Watch, so that checking and Alerts stop.
42. As a User, I want deleting a Watch to erase its history, so that my data is not kept.

### Operator
43. As the operator, I want per-user limits, so that one User cannot use up capacity.
44. As the operator, I want requests to one website paced, so that the service is less likely to be blocked.
45. As the operator, I want internal network addresses blocked, so that Users cannot reach private systems.
46. As the operator, I want time and size limits on page loading, so that one page cannot stall or crash a worker.
47. As the operator, I want duplicate and late jobs to have no wrong effect, so that crashes and retries are safe.
48. As the operator, I want to run more than one scheduler safely, so that restarts and deploys cause no harm.
49. As the operator, I want each kind of work to scale separately, so that slow pages do not slow the API.
50. As the operator, I want an alarm when work falls behind, fails repeatedly or stops being scheduled, so that I find problems before Users do.
51. As the operator, I want to pause Alert sending, so that a bad release cannot email everyone.
52. As the operator, I want old Check history removed, so that storage stays bounded.
53. As the operator, I want to create and remove the cloud environment with one command, so that I pay only while using it.
54. As the operator, I want a load test against a site I control, so that capacity claims are measured.

## Implementation Decisions

### Shape and modules
- One TypeScript and NestJS codebase, run as separate services: API, scheduler, plain-request workers, browser workers and Alert sender. PostgreSQL is the only datastore. SQS carries jobs and SES sends email.
- Modules: accounts, Watch management, scheduling, page reading, Check processing and Alert delivery. The extension holds element picking, selector building and the Watch screens.
- Page reading has one interface with two implementations, plain request and browser. It returns either the cleaned text or a classified Failure.
- Email sending, Google identity verification and website access sit behind interfaces that tests can replace.
- No AI or model calls in server logic (ADR 0001).

### API contract (proposed, apart from the set of actions)

| Action | Request | Success | Refusals |
|---|---|---|---|
| Sign in | Google identity token | Access and refresh tokens | Invalid token |
| Refresh sign-in | Refresh token | New access token | Invalid or expired |
| Create Watch | Page address, selector, alternative selectors | Pending Watch identifier | Invalid input, address not allowed, limit reached, first Check could not be queued |
| Get Watch | Identifier | Status, observed value or Failure reason | Not found |
| Confirm Watch | Identifier | Active Watch | Not found, no value ready |
| List Watches | None | Status, value and last Change for each | |
| Delete Watch | Identifier | Empty | Not found |

- Another User's Watch is reported as not found.
- Confirming an already Active Watch succeeds without changing it.
- Only web addresses using HTTP or HTTPS are accepted.
- The extension polls Get Watch every 2 seconds while a Watch is Pending and gives up after 60 seconds with a "try again" message.
- No editing or pausing.

### Data model
- **Users:** Google identity, email, limits.
- **Watches:** owner, page address, website, selector, alternative selectors, reading method, observed value, Baseline, status (Pending, Active, Broken), interval, next due time, failure count, last Failure reason, last due time used, creation time.
- **Checks:** Watch, due time, result (unchanged, changed, failed), value, Failure reason. Unique on Watch and due time. Kept 7 days.
- **Changes:** Watch, old value, new value, time.
- **Alerts:** Watch, type (Change or Broken), related Change, attempts, next attempt time (proposed), sent time.
- **Scheduler record:** the last minute claimed.
- **Creation log (proposed):** User and time of each creation, kept one hour. Deleting a Watch erases its rows, so the hourly creation limit cannot be counted from Watches.
- Deleting a Watch erases its Checks, Changes and Alerts, including unsent ones.

### Creating a Watch
- The extension builds one selector, preferring an ID or data attribute over position, and saves the other candidates unused. IDs and class names that look generated are ranked low (proposed).
- Limits: 20 Pending or Active Watches and 10 creations per hour, checked while the User's record is locked.
- The Pending Watch is committed before its job is queued. If queuing fails, the request fails and the Watch is removed (proposed).
- First Checks have their own queue with reserved capacity, consumed by browser-capable workers (proposed).
- The worker tries a plain request, and uses the browser if the selector matches no element or several, or the text is empty; not for any other reason. The method is saved with the first value and is then fixed.
- A first Check is not retried after a page problem. The Watch stays Pending with the reason (proposed).
- A first Check result is stored only if the Watch is still Pending and has none (proposed).
- Confirmation makes the observed value the Baseline, makes the Watch Active and sets the first due time at a random point within the interval.
- Pending Watches are deleted after 24 hours.

### Scheduling
- Runs every minute. A run claims the current calendar minute, by database time, in the scheduler record; only one run per minute proceeds. Using the calendar minute is proposed, to avoid skipping a run that starts slightly early.
- It works in batches of up to 10 (batch size proposed), each in its own transaction: lock due Active Watches oldest first, skipping locked ones, send, set the next due time for those sent, commit.
- Each job goes to the queue of the Watch's reading method: `plain-check` or `browser-check`. An Active Watch with no saved method counts as plain.
- A queue is broken when every send to it in one batch fails, even if that was a single job. Its Watches are left out of later batches in that run and wait for the next minute; the other queue is still filled.
- At most 60 Watches per website per run, delayed 0 to 59 seconds. A website means the host name of the page address, lowercase, without the port, stored on the Watch at creation. Websites that reached the cap are left out of later batches in that run; the Watches over the cap keep their due time. Plain and browser Watches of one website count together.
- Each website gets a random start second per run, and its k-th job of that run is delayed (start + k) mod 60 seconds, so its jobs come one second apart. `SCHEDULER_SPREAD_DELAYS=off` sends every job without a delay, which the test stack uses.
- A job carries the Watch identifier and its original due time.
- The send call has a timeout and the database ends idle transactions after 30 seconds. A batch of slow, failing sends is ended by that limit, which frees its locks. The exception: while due Watches of both reading methods wait, the scheduler keeps the transaction busy, so that a broken queue cannot starve the other; a batch's locks can then last about 50 seconds.
- The scheduler also deletes expired Pending Watches and old Checks in small batches.

### Processing a Check
- Plain-request workers take `plain-check` jobs and browser workers take `browser-check` jobs, apart from the browser workers that take first Checks. Both follow the same rules below; only the reading differs. A job for a Watch of the other method is dropped with a warning, and a Watch never switches method.
- A browser worker reads one page at a time. A browser that crashes or cannot start is our own error.
- Drop the job if the Watch is gone or not Active. Skip a first look if its due time is more than one interval old (threshold proposed). A second look is finished however old it is.
- Read the element. The selector must match exactly one element.
- If the page cannot be read on this first look, it is a Failure at once, with no second look. A first look equal to the Baseline ends the Check.
- If the text differs from the Baseline, load again 10 seconds later. This second look is a delayed job on the queue, so no worker waits; under a backlog it can come later.
- In one transaction: lock the Watch, ignore the job unless it is newer than the last one used, record the Check, apply the result. The job is deleted from the queue afterwards.
- Different on both looks: record a Change with the latest value, update the Baseline, create an Alert.
- Equal to the Baseline on either look: reset the failure count and change nothing else.
- Page problem on either look: increase the failure count and retry after 15 minutes, 1 hour, 4 hours, then 12 hours, counted from when the Failure is saved. The fifth consecutive Failure makes the Watch Broken, stores its reason, clears the next due time and creates an Alert. The reason is shown to the User only once the Watch is Broken. A value over 2,000 characters on a scheduled Check is a Failure too (`value_too_long`).
- `CHECK_RETRY_DELAYS_SECONDS` sets the four waits: default `900,3600,14400,43200`, each from 0 to 86400.
- Our own errors save nothing. The job is redelivered up to 3 times, 2 minutes apart, then dead-lettered with an alarm: `first-check` jobs to `first-check-dead`, `plain-check` jobs to `plain-check-dead`, `browser-check` jobs to `browser-check-dead`. This applies to first Checks and to both looks of a scheduled Check; a second look is a job with tries of its own. Unrecognised errors count as our own.
- Errors are told apart by kind. While a page is requested and downloaded, a failed request, a broken download and a timeout are problems with the page; anything else is our own error.
- The queue counts deliveries, so a worker that stops while holding a job uses up one. A dead-lettered job is kept for 14 days and nothing sends it again. A scheduled Watch stays Active and is checked at the next interval; after a first Check it stays Pending with no value and no reason.
- Job visibility timeout is 2 minutes.

### Reading pages
- Browser reading returns the element's rendered visible text. An element that is not displayed or is `visibility: hidden` counts as empty, and every match of the selector counts, hidden ones too. The selector is standard CSS and is not applied inside iframes or shadow DOM.
- The browser waits for the page to load, then for the network to be quiet (at most 10 seconds), then up to 5 seconds for one visible element with text; 30 seconds in total. Very late content is missed.
- An address that the browser treats as a download, not as a page, is a problem with the page: `element_not_found`.
- The browser runs as an unprivileged user with the Chromium sandbox off. This is a risk to settle before any public deployment.
- Plain reading returns the element's text without script and style content, and may include hidden text. Both collapse whitespace and trim. Values over 2,000 characters are refused at creation (proposed).
- Failure classification (rules proposed):

| Reason | Signal |
|---|---|
| Page gone | Not-found or gone response |
| Blocked | Forbidden or too-many-requests response, or a recognised challenge page |
| Unreachable | Name or connection error, server error, timeout |
| Element not found | Page loads but the selector matches none or several elements, or the text is empty |
| Value too long (`value_too_long`) | The element's text is over 2,000 characters |
| Address not allowed (`address_not_allowed`) | The page, or where it redirects to, is at an address that is not allowed |
| Page too large (`page_too_large`) | The page is over 5 MB |

- Limits: 30 seconds, 5 MB page, no images, video or fonts, a fresh browser context per Check, browser restart every 100 pages. A timeout is `unreachable`. The 5 MB (5 × 1024 × 1024 bytes) is a fixed constant: plain reading counts the unpacked page as it arrives and refuses a larger declared `Content-Length` at once; the browser counts all that sites send back for one read, as sent over the network. Past it the read ends at once with `page_too_large`, even if the element was there. The browser drops images, video and fonts without requesting them.
- Each browser worker counts its own reads, failed ones too, and closes its browser between reads after `BROWSER_RESTART_AFTER_PAGES` of them (default 100, at least 1); the next read starts a new one.
- Internal, loopback and link-local addresses are refused, including after redirects and for browser sub-requests. The connection uses the address that was checked (proposed). Network rules form a second layer.
- Only public internet addresses are allowed, on any port. IPv4 refuses the private, shared, loopback, link-local, protocol, documentation, benchmarking, multicast and reserved ranges. IPv6 allows only `2000::/3`, minus `2001::/23`, `2001:db8::/32`, `2002::/16` and `3fff::/20`, which also refuses IPv4 addresses written in IPv6 form.
- Create Watch refuses a written address that is not public, and a name with any non-public address. A name that cannot be looked up, or not within 5 seconds, is accepted. `localhost` and names under it are refused without a lookup. This check comes after the other input checks and before the creation limits.
- Names that are slow to look up must not stop the API or a worker, or keep other names from being checked. DNS is asked with a time limit, and only a name that DNS gives no address for goes to the system's lookup, one at a time. Every address is checked; a machine without IPv6 then connects only to IPv4 addresses.
- A refused page, redirects included, is the Failure `address_not_allowed`, counted like any page problem. A refused browser sub-request is blocked and the page is still read. A browser sends everything through a proxy of the service's own, and WebRTC cannot bypass it.
- `ALLOWED_INTERNAL_HOSTS` (comma-separated host names, any port) exempts hosts, for test environments only. It is unset by default, logged as a warning when set, and the API and the reading workers refuse to start with it when `NODE_ENV` is `production`.
- Website access is paced by the scheduler only.

### Alerts
- Created in the same transaction as the Change or the Broken status.
- The sender locks one due Alert, oldest first and skipping locked ones, sends it, marks it sent or records the failure, and commits.
- A Postgres notification, sent in the transaction that creates the Alert, wakes the sender. The sender also looks at startup, after reconnecting and on its own backup timer, every 30 seconds by default. No queue and no scheduler are involved.
- A failed send is recorded and retried later, up to 5 attempts with waits of 1 minute, 10 minutes, 1 hour and 6 hours, then set aside with an alarm. A set-aside Alert is kept with the time and the last error, and is never retried automatically. The send call has a timeout of 5 seconds.
- `ALERT_RETRY_DELAYS_SECONDS` sets the four waits: default `60,600,3600,21600`, each from 0 to 86400.
- A crash between sending and committing can send a duplicate. This is accepted.
- A configuration switch pauses sending: `ALERT_SENDING_PAUSED`, `true` or `false` (default), applied when the sender restarts. Unsent Alerts wait.
- Page text is escaped.
- The Alert of a Broken Watch says that the page could not be checked 5 times in a row and checking has stopped, gives the reason, the last value (the Baseline) and the page link, and says to create a new Watch. A Watch gets at most one.
- Emails go out through Amazon SES, from a domain verified with DKIM, or to the fake inbox locally and in tests. The setting `EMAIL_SENDER` chooses: `fake-inbox` (default) or `ses`. The AWS SDK does not retry by itself; every SES error counts as one failed attempt.
- Emails carry no unsubscribe link, because Alerts are transactional. A footer in both emails says how to stop them: delete the Watch in the extension (decision 4 of #30).
- Bounces and complaints are not processed: SES's account-level suppression list handles them.

### Sign-in
- Google sign-in, after which the service issues its own tokens.

### Operations
- Containers on ECS Fargate, PostgreSQL on RDS, Terraform with state in S3. The environment is temporary.
- Terraform lives in `infra/`: `infra/bootstrap` creates the state bucket once, `infra/env` holds the network, database, queues, API and the other services, and `infra/env.sh up|down` creates or removes them.
- The API runs as an ECS service behind an API Gateway HTTP API (through a VPC link and Cloud Map), which gives it its HTTPS address. `infra/env.sh up` builds and pushes both images, then runs the migrations as a one-off "migrate" task before anything starts.
- The scheduler, the plain-check worker, the browser-check worker, the first-check worker and the Alert sender run as five more ECS services of one task each, with no port. The scheduler, the plain-check worker and the Alert sender run the API's image; the two workers with a browser run the worker image (`server/Dockerfile.worker`, production stage), which holds Chromium. The plain-check and browser-check queues have dead-letter queues, as the first-check queue does. The Alert sender sends through SES from `ses_from_address`.
- The three workers that open pages are in their own "worker" security group: no inbound rule, and outbound only to addresses outside `10.0.0.0/8` and to the database on port 5432. This is a second layer behind the address checks in the code. The scheduler and the Alert sender share the API's "app" group.
- Workers scale on queue backlog. Each of the three workers scales on the jobs waiting in its own queue (`ApproximateNumberOfMessagesVisible`, maximum over 1 minute) through Application Auto Scaling step policies: between 1 task and 10 (plain-check), 5 (browser-check) or 3 (first-check); none at all before the migrations have run. The plain-check and browser-check workers add 1 task at 10 jobs waiting, 2 at 50 and 4 at 200; the first-check worker 1 at 1 and 2 at 10; then wait 60 s. Each removes 1 task after 5 minutes in a row with no job waiting, then waits 300 s. The scaling alarms send no email. The maximums and steps are Terraform variables (`worker_scaling`). The workers' containers get 120 s to stop, so a job in progress finishes when scaling in.
- GitHub Actions runs tests on pull requests that change more than text, and on request. Deployment is manual.
- CloudWatch alarms, created by Terraform, email the operator through one SNS topic when they go off and when they clear: oldest job over 5 minutes; any dead-letter message; an Alert unsent for over 10 minutes, or set aside; no scheduler run for 5 minutes; over 20% of Checks finding a Change, or over 30% failing, across 15 minutes when there were at least 20 Checks. The scheduler and the Alert sender publish their metrics as CloudWatch embedded metric format (EMF) lines in their logs.

## Testing Decisions

A good test acts through the system's outer edges and asserts only on what a User or operator could observe: API responses, delivered emails and alarms raised. It does not depend on internal structure.

### Seam 1: the whole backend
Real API, scheduler, workers, Alert sender, PostgreSQL and a local queue. Replaced: websites (a fake shop whose content the test sets), email (a fake inbox) and Google identity.

Test controls, available only in test environments:
- run the scheduler on demand
- make a Watch due now
- shorten the wait before the second look
- deliver a job twice, and crash the Alert sender at a chosen point
- allow the fake shop through address blocking while other internal addresses stay blocked

Behaviour to cover: creation and confirmation; limits, including concurrent creation and create-then-delete; Change, flicker and third value; duplicate, late and outdated jobs; Failure backoff, Broken and reset; our own errors; two schedulers; per-website pacing; Alert retry and duplicate window; pause switch; deletion during a Check; blocked addresses and redirects; page limits; both reading methods; retention.

### Seam 2: the selector builder
Given a sample page and a clicked element, the selector matches exactly that element. Cover stable and generated IDs, data attributes, repeated items and position-only cases.

Small unit tests are allowed for tricky pure logic such as address blocking. There is no prior art: the repository has no code yet. The load test runs 10,000 Watches across many host names on the fake shop with a fake email sender, and is separate from the test suite.

## Out of Scope

- Logged-in pages and anti-bot evasion; Amazon is not required to work
- Typed values, price ranges and other conditions
- Intervals chosen by the User, including 1 minute
- Web Push and other channels
- Editing or pausing Watches
- Recovery of Broken Watches
- Fallback between selectors, similarity or AI matching
- Switching a Watch's reading method
- Loading a shared page once for several Watches
- Payments and paid plans
- Automatic deployment and automatic pausing of Alerts
- Redis, DynamoDB and table partitioning

## Further Notes

### Undecided
- How long a sign-in lasts.
- Whether the MVP includes account deletion.
- Scale beyond 10,000 Watches.
- AWS cost against the earlier budget of about $50 a month. The whole environment costs an estimated $42–52 a month while up (typical prices, not confirmed against a bill); with every worker at its maximum, the workers' tasks cost about $0.26 an hour, plus their public IPs (typical prices, not confirmed). The numbers are tuned on AWS in #37.

### Known limitations
- A position-only selector can read the wrong item.
- A glitch lasting over 10 seconds is reported as a Change.
- Pacing is approximate: backlogs, first Checks, second looks and redeliveries can exceed it.
- One website supports at most 900 Watches at a 15 minute interval.
- A page that always crashes a worker never becomes Broken.
- If a plain request returns placeholder text, the User cannot ask for the browser method.
- If our own error stops a first Check, the User sees only a timeout.
- If our own network is down, requests fail like unreachable pages and count against Watches.
- An error of our own that lasts about 8 minutes sets jobs aside.
- PostgreSQL is a single point of failure.
- An Alert to an address on SES's suppression list counts as sent but never arrives.
- On AWS, Chromium runs without its sandbox. This must be settled before the address is shared with anyone.
- Network rules cannot block the ECS task metadata endpoint (`169.254.170.2`) from the workers; only the address checks in the code keep pages from it.
- RDS changes the database password every 7 days. The API's health check replaces its task, but the services without a health check (scheduler, workers, Alert sender) fail until `infra/env.sh up` is run again.

### Build order
Skeleton; core loop; extension; browser worker and email; failures and protection; AWS; load test. Nothing is deployed publicly before the protections are complete. SES needs a verified domain and approval to leave its sandbox. Docker Compose is not currently available on the development machine.
