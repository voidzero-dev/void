---
title: Event-Driven Usage Enforcement
status: implemented
---

# Event-driven usage enforcement

Dispatch emits request-usage events to a Cloudflare Queue outside the request
response path. The API consumes those events and routes them to per-user
UsageCounter Durable Objects. A per-user counter matches the account-level
limits even when one user owns several projects.

Enforcement updates the routing state read by dispatch, while Analytics
Engine remains available for usage reporting. Periodic work handles billing
rollover and reconciliation; it is not the primary per-request accounting
path. Signed event envelopes authenticate producers before counters accept
events. This avoids an all-users, all-projects analytics query on every
enforcement interval.

Rollover runs in budgeted slices from a saved cursor, so it scales past one
Worker invocation's 1000 KV operations and subrequests. Users suspended for a
usage limit are visited hourly, because dispatch rejects their requests before
recording usage and nothing else advances their counter. Everyone else is
visited daily: their counters advance on their next usage event, so the daily
visit only repairs the counter's project set and stale routing state. A slice
visits 74 single-project users while the one-time owner backfill is pending and
99 after it retires. At 10,000 such users a daily pass takes about 135 slices
(four and a half hours on the two-minute tier), then about 100 (three and a half
hours). Custom domains add KV operations, and users with several projects cost
less per project.

The current implementation is in the
[usage counter](../../packages/api/src/usage-counter.ts) and
[dispatch usage path](../../packages/dispatch/src/index.ts).
