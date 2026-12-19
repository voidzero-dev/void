---
title: Void Insights
status: accepted
created: 2026-12-14
---

# Void Insights

Every project on a Void platform (hosted and self-hosted) gets 8 reports without a Cloudflare
account: Traffic, Pages, Sources, Audience, Bots & AI, Errors, Performance and Deploys. A rare
Tier 2 lets owners save their own SQL ("custom reports").

- Background: [usage enforcement](./0024-event-driven-usage-enforcement.md),
  [cron scheduling](./0046-cron-scheduler.md), [security audits](./0095-security-audits.md)
  (the `SecurityScanScheduler` precedent), the [shared read budget](../../packages/api/src/cloudflare-read-budget.ts).
- Native `void deploy --platform cloudflare` does not change. It keeps reading its own zone
  GraphQL and stays Workers Free compatible.

## Contract (short)

- Analytics Engine (AE, dataset `void_requests`) stays the only raw store. Postgres holds only
  rollups and capped Tier 2 snapshots. There is no second per-request store.
- One scheduler reads the newest small window from AE. Each query covers all projects at once.
  Cost is query families × shards × how often they run. It does not depend on viewers or range.
- Viewers read Postgres only. Four live reads stay on the 300 user window, as today: the
  overview with `path`, `/analytics/breakdown`, `/requests` and the Tier 2 preview.
- 5 refresh tiers exactly: 5m, 15m, 30m, 1h, 1d. Days are UTC.
- The scheduler never takes from the 300 user window or the deploy and background share.

## Why rollups, and why REST

Viewers never query AE. A page view reads Postgres, so viewers and ranges add no AE calls.

| Reading AE live on each page view                                                                                                               | Rollups in Postgres                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| AE calls grow with viewers × reports × ranges, on the 1,200 per 5 min API limit that deploys also use                                           | A fixed number of AE calls per shard per day: about 460 hosted, about 250 self-hosted      |
| A 30- or 90-day query reads a lower-resolution copy (read-time sampling). Totals stay close; rare paths and referrers can drop out of top lists | Each window is read once while it is small, and a shard splits when `x-abr-multiplier` > 1 |
| AE keeps 3 months                                                                                                                               | 1d totals keep 91 days by default, up to 181                                               |

The Analytics SQL binding (`env.ANALYTICS_SQL.query()`, Wrangler 4.145.0 or later) would
change only how the scheduler reads AE: no API token and no HTTP call. Viewers would still
read Postgres. The binding was planned as an optional last phase (Phase 9) and cut to keep
this change smaller, before check 9 measured it. REST stays until a test-account run settles
these:

- Read-time sampling. The binding returns `data`, `rows` and `statistics` (`elapsed_ms`,
  `rows_read`, `bytes_read`) and no response headers. The scheduler splits a shard when
  `x-abr-multiplier` > 1. Through the binding it could not see that, and would fold sampled
  counts.
- Limits. Cloudflare names request-rate, concurrency, queue and execution-time limits for the
  SQL API but publishes no numbers. No page says whether the binding shares the 1,200 per
  5 min API limit.
- Dialect. The binding goes through the SQL API, not the AE SQL endpoint. Tables are named
  `events.analyticsEngine."<dataset>"` and `FORMAT` is refused. Every builder would change,
  and the Tier 2 rules in "AE SQL rules found live" would need checking again.
- Scope. The binding reads the whole account, as the API token does, so it adds no tenant
  isolation.

Move the scheduler to the binding once a run finds a sampling signal and limits at or above
the 150-per-5-min scheduled share.

The main reason for rollups is the 1,200 limit in the first row. If the run shows the binding
is not counted against it, and its own limits hold every viewer of the hosted platform at peak,
live reads through the binding with a short cache become the simpler design. A live read
weights by `_sample_interval` and needs no sampling signal. That would replace most of the
scheduler and the rollup tables.

## Architecture

```
 request ─▶ dispatch meter() ─ 1 row (row v2) ─▶ AE void_requests (all tenants, ~90 d, sampled)
                                                        ▲  REST /analytics_engine/sql
                                                        │  ReadKind 'scheduled' (150 / 5 min)
 hourly cron ── poke (backstop) ─┐                      │
 deploy goes live ── poke (boost)┤                      │
                                 ▼                      │
 ┌───────── InsightsScheduler (single SQLite DO, alarm at :02 :07 …) ────────────┐
 │ gate (disabled / staging / sandbox-drain) → due jobs by lane → peak check     │
 │ → AE queries (up to 3 at once, 25 s) → one Postgres txn per shard → watermark │
 └──────────────────────────────┬─────────────────────────────────────────────────┘
                                ▼ Hyperdrive
 Postgres  insight_core  5m (26 h) → 1h (8 d) → 1d (91 d)
           insight_dims  1h (25 h) ; 1d (91 d, from the daily AE pass)
           insight_lists 30d / 90d, rebuilt daily
           custom_reports, custom_report_revisions, custom_report_runs (Tier 2)
                                ▲ plain SELECT, no Cloudflare call
 GET /projects/:id/analytics?report=…   GET /projects (sparkline)   Tier 2 routes
```

Query families, each one cross-project query per shard:

| Family | What                                                      | Hosted tier | Self-hosted |
| ------ | --------------------------------------------------------- | ----------- | ----------- |
| CORE   | counts, status classes, cache, p50/p95, latency histogram | 5m          | 15m         |
| SETTLE | CORE columns over the closed hour, exact 1h row           | 1h (bundle) | 1h          |
| D1-D4  | pages, sources, audience, bots (top-K lists)              | 1h (bundle) | 1h          |
| D5     | failing and slow paths                                    | 30m         | 1h          |
| DAILY  | CORE by hour and D1-D5 over the closed UTC day            | 00:10 UTC   | same        |
| Tier 2 | one compiled custom report                                | report tier | same        |

## Decisions

| #   | Decision                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Incremental rollup pyramid: read only the newest window from AE, one query for all projects, build every range in Postgres.                                                                               |
| D2  | Families CORE, SETTLE, D1-D5, plus a daily AE pass of CORE by hour and D1-D5 over the closed UTC day. Deploys come from CORE through blob19.                                                              |
| D3  | Tiers: CORE 5m hosted / 15m self-hosted; D5 30m / 1h; SETTLE + D1-D5 hourly as one per-shard bundle in 10 slots (hh+1:02 … :47); new projects D1-D4 every 15 min for 2 h; deploy boost D5 at 15m for 2 h. |
| D4  | SETTLE re-reads each closed hour at hour grain. 5m rows self-correct through the CORE overlap.                                                                                                            |
| D5  | p50/p95 from `quantileExactWeighted` per bucket; a geometric histogram for merged points, marked ≈. Bins: see Phase 0 check 3.                                                                            |
| D6  | Read channel: REST with a new ReadKind `scheduled`, 150 per 5 min, in the same counter DO. Not the Analytics SQL binding yet: see "Why rollups, and why REST".                                            |
| D7  | Host: one SQLite DO with alarms, no new cron, no queue. The hourly cron pokes it as a backstop. `*/2` stays Postgres-free.                                                                                |
| D8  | Shards start at 1 (no project filter), split on a query-limit 429 or a too-large answer, and merge back after 7 quiet days, up to the count the slowest plan fits. Key: blob1 range (Phase 0 check 1).    |
| D9  | Insights tiers are the same for every plan. Plans gate only the deploy boost and Tier 2.                                                                                                                  |
| D10 | Caps live in `platform_settings` keys `insights:capacity` and `plans:insights-caps`, read at run time.                                                                                                    |
| D11 | Row v2 reuses blobs 11-15 on every row; blob19 = deploy ID; double6 = 2; double7 content class; double8 cache status; double9 visit flag; double10 preview flag; blob20 stays free.                       |
| D12 | Core and dims rows upsert per bucket with an `IS DISTINCT FROM` guard. 24h/7d lists merge at read time (60 s cache). `insight_lists` holds only 30d/90d.                                                  |
| D13 | Extend `GET /projects/:id/analytics` with `?report=`. `host` is served from rollups; `path` keeps today's live code path. Only Tier 2 routes are new.                                                     |
| D14 | Retention: 1d core rows 91 days by default (`coreDailyRetentionDays`, 91-181); 1d dims 91 days; Tier 2 snapshots 91 days by window age.                                                                   |
| D15 | Tier 2: the compiler is the security boundary; approval is only a cost gate. Hosted auto-approves within caps; self-hosted needs an admin unless auto-approve is on (default off).                        |
| D16 | No built-in per-owner limits: platform admins set Tier 2 caps per plan, counted per owner across all projects. Unset or 0 = no limit, hosted and self-hosted. Platform capacity still applies.            |
| D17 | Phase 0 spike before production code (this document).                                                                                                                                                     |
| D18 | Capacity is planned on the peak of any 310 s window from the job plan. Catch-up and backfill use their own lane, ≤20 per 5 min.                                                                           |
| D19 | Preview requests carry double10 = 1 and are left out of CORE, SETTLE, D1-D5 and Tier 2 (unless the SQL reads `is_preview`); pre-v2 rows read 0 and stay in. Deploys lists only production deployment IDs. |
| D20 | Tier 2 jobs run round-robin by owner; a run that misses its slot by more than one period is skipped. The submit estimate is a scheduled Tier 2 job.                                                       |
| D21 | Minimal mode applies at read time to stored dims, lists and Tier 2 snapshots, and stored path data is pruned once minimal mode is seen.                                                                   |
| D22 | Legacy `stale` is set only when the scheduler is held back (including CORE calls that keep failing). Freshness goes in `generatedAt`, tier and gaps, all from committed data.                             |

## Phase 0 results

Measured on 2026-12-14 on the Cloudflare test account, REST endpoint, with a short-lived
Account Analytics Read token (revoked afterwards). Data: the account's earlier Void e2e
datasets (the largest holds 1,479 stored rows over 32 projects, row v1 layout) and one
throwaway Worker with its own dataset (deleted afterwards). Checks 2, 4 and 6 (peak use) need
the real platform dataset; [`platform/scripts/insights-spike.ts`](../../scripts/insights-spike.ts)
runs checks 2 and 4 read-only on staging with the shipped CORE and DIMS queries and records the
`Ratelimit` header (about 18 reads).

### Decided

| Item                   | Decision                                                                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shard key              | blob1 string range (`blob1 >= 'lo' AND blob1 < 'hi'`). First shard has no lower bound, last none upper, so every value is covered.                                                |
| Starting shard size    | 1 shard (no project predicate). Split on the 3 query-limit 429s (memory, time, too large), an answer over 16 MiB, or `x-abr-multiplier` > 1 on an answer with 2+ projects.        |
| Slow shard             | A call gets 25 s for headers and body. A second timeout in a row of one family splits a shard of 2+ projects (`projects` table); one busy project would be as slow split.         |
| Histogram              | Ratio 1.25 from 1 ms to 30 s: 48 cumulative bounds. CORE has about 68 aggregate columns.                                                                                          |
| Queue                  | No queue. The DO runs the jobs.                                                                                                                                                   |
| Tier 2 string rule     | String literals may not hold `'` or `\`, for good: AE refuses them. LIKE patterns cannot escape `%` or `_`.                                                                       |
| Tier 2 aliases         | Only generated aliases `c1..cN` are emitted. A SELECT alias replaces a column of the same name in WHERE (measured).                                                               |
| Ratelimit backoff      | Fixed per-tick cap (scheduled window / 2 = 75). The `Ratelimit` header is present but its remaining count does not track the 5-min window. The admin meter shows the last header. |
| Alarm lag and overlap  | Keep the alarm at boundary + 2 min and the 10-min CORE overlap.                                                                                                                   |
| Visit-flag host source | The request host, as `referrerHost()` does today. The routing entry has no host list. Moving between a project's own hosts counts as a new visit; documented.                     |
| Analytics SQL binding  | REST for now. Reasons in "Why rollups, and why REST".                                                                                                                             |

### Per check

**1. Is blob1 range comparison lexical?** Yes.

```sql
SELECT count(DISTINCT blob1) AS projects, SUM(_sample_interval) AS r
FROM void_e2e4_requests WHERE blob1 >= 'proj_5' AND blob1 < 'proj_c'
-- → projects 8, r 419
SELECT … WHERE blob1 IN (<the same 8 IDs>)
-- → projects 8, r 419
SELECT 'proj_10' < 'proj_9', 'proj_a' > 'proj_Z' …   -- → 1, 1 (byte order)
```

A split at `proj_i` gave lo 885 + hi 1,154 = total 2,039. The script's half split (15 of 30
projects) matched the IN list too. Project IDs are `proj_` + 12 chars from `0-9a-z`
([id.ts](../../packages/api/src/id.ts)), so range bounds can be cut on the suffix.
Decision: range shards; no IN lists.

**2. Result size, memory and time at platform scale.** Not measured. The test datasets are
too small: SETTLE over one hour returned 30 rows / 37 KB in 0.33 s, D5 over a day 58 rows in
0.32 s. An attempt to build a 20,000-group answer failed for an unrelated reason: 20,000
writes on one index in about 10 s were stored as 228 rows (`_sample_interval` up to 88), so
there was nothing large to read. Default: start at 1 shard and split as above. Run the spike
script on staging before the Phase 3 exit and record the numbers here.

**3. ~45 aggregate columns with `quantileExactWeighted` and `sumIf` in one query.** Yes, and
far more. The CORE query (plan "reports") with `sumIf` and `countIf` added:

| Ratio | Bounds | Aggregates | SQL bytes | Status | Time   |
| ----- | ------ | ---------- | --------- | ------ | ------ |
| 1.5   | 27     | 47         | 2,751     | 200    | 0.39 s |
| 1.25  | 48     | 68         | 3,902     | 200    | 0.41 s |
| 1.15  | 75     | 95         | 5,374     | 200    | 0.39 s |
| 1.1   | 110    | 130        | 7,293     | 200    | 0.60 s |

Slots not written on v1 rows (blob19, double7-10) read `''` and 0, as the plan assumes.
Decision: ratio 1.25 (48 bounds). Memory per group at scale is check 2's question; a memory
429 splits the shard.

Functions on REST (one probe each):

| Works                                                                                                                                                                 | Refused                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `quantileExactWeighted(q)(x, w)`, `quantileWeighted(q)(x, w)`, `sumIf`, `countIf`, `avgIf`                                                                            | `quantile(q)(x)` (unknown function)                                            |
| `topK`, `topKWeighted`, `argMax`, `count(DISTINCT x)`                                                                                                                 | `multiIf` (unknown function)                                                   |
| `intDiv`, `toUnixTimestamp`, `toStartOfInterval(t, INTERVAL 'n' UNIT)`, `toStartOf{FiveMinutes,FifteenMinutes,Hour,Day,Week,Month}`, `toHour`, `toDayOfWeek`, `now()` | `concat`, the `\|\|` operator                                                  |
| `position(a IN b)`                                                                                                                                                    | `position(b, a)` ("must include IN keyword")                                   |
| `LIKE`, `NOT LIKE`, `ILIKE`, `IN`, `NOT IN`, `BETWEEN`, `<>`, `NOT`, `1 - -1`, `(-1)`                                                                                 | `max`/`min` of a String ("cannot use the String type")                         |
| `lower`, `upper`, `lowerUTF8`, `upperUTF8`, `length`, `empty`, `startsWith`, `endsWith`, `substring`, `toUInt32`, `if`                                                | `UNION ALL`, `LIMIT n BY`, window functions (`OVER`), `SETTINGS`, 2 statements |
| `HAVING`, `OFFSET`, `FROM (SELECT …)` subquery, `--` and `/* */` comments                                                                                             |                                                                                |

For Tier 2: `quantile(q, x)` maps to `quantileExactWeighted(q)(x, _sample_interval)`;
`min`/`max` take numbers and times, never strings (AE refuses them; `MAX(timestamp)` already runs in `routes/usage.ts`); `position` is emitted in the `IN` form. The compiler must
reject subqueries itself (AE accepts them) and assert no comment token in its output (AE
honours both comment forms).

**4. Read-time sampling, cross-project vs single project.** Not measured at scale. On the
test data the busiest and quietest project gave the same `count()` and `SUM(_sample_interval)`
alone and inside `GROUP BY blob1`, at 1 h and 1 day. Every answer carried
`x-abr-multiplier: 1`. Write-time sampling is visible even at low volume: the e2e dataset has
`_sample_interval` 1-4, and the burst above reached 88. Decision: weight every count by
`_sample_interval` (as planned), record `x-abr-multiplier` per call, and treat a value above 1
like a split signal for that shard. Lists for a busy project can lose single-hit paths to
write-time sampling; that is in the row, not in the query, and the daily floor stays honest.

**5. Ingestion delay.** 12 marker rows, one every 20 s, polled every 5 s: first seen after
42-86 s (median about 65 s). `timestamp` is the write time to the second. Decision: the 2-min
alarm lag holds; keep the 10-min CORE overlap for late rows.

**6. Ratelimit headers.** Present on AE SQL answers:

```
ratelimit: "default";r=1199;t=1
ratelimit-policy: "default";q=1200;w=300
x-abr-multiplier: 1
```

`r` stayed at 1,197-1,199 with `t=1` across more than 100 calls inside 5 minutes, so it does
not count down the 5-minute window for this endpoint. Decision: a fixed per-tick cap
(scheduled window / 2); the meter says "fixed cap" and shows the last header. A value under
200, if ever seen, also skips the low lanes (cheap extra stop). Peak use of the 750
deploy/background share was not measured (needs staging during a deploy burst); the 150
scheduled cap and the pause on any unknown 429 stay.

**7. String escaping and alias shadowing.** AE has no escape inside a string literal:

```sql
SELECT 'a\'b' …   -- 422 parser error: the literal ends after the backslash
SELECT 'a''b' …   -- 422 "backslash and single-quote characters in strings are unsupported: a'b"
SELECT 'a\\b' …   -- 422 same message
SELECT count() … WHERE blob1 = 'proj_…\' OR 1=1 --'   -- 422 same message (no rows)
SELECT … WHERE blob1 = "proj_…"   -- 422 "unable to find type of column": " quotes a name
```

So `analyticsStringLiteral` cannot pass `'` or `\` through: AE reads a literal that holds
`\` (it closes the literal at the quote after the backslash) and refuses it with 422. No
injection reaches rows. The
live `path` filter now refuses both characters with a 400 before the query
(`validPath` in [project-analytics.ts](../../packages/api/src/routes/project-analytics.ts),
regression test through the route). Other user values in AE SQL are checked first: `host`
must be one of the project's hosts, `status` is a class or a 3-digit code.

Alias shadowing:

```sql
SELECT 'x' AS blob1, count() AS n FROM void_e2e4_requests WHERE blob1 = 'x'
-- → n 1479: every row of all 32 projects. The alias replaced the column in WHERE.
SELECT blob2 AS blob1, count() … WHERE blob1 = 'proj_…' GROUP BY blob1   -- → no rows
```

Decision: the Tier 2 emitter writes only `c1..cN` aliases, and forced predicates come first.
Existing queries alias only to names that are not columns (`type`, `host`, `path`).

**8. DO CPU and wall time for multi-MB JSON.** From docs and a local run. A DO alarm has
15 min wall time; CPU defaults to 30 s per invocation and the api Worker sets
`limits.cpu_ms: 300000`. A DO has 128 MB memory. Node 26 parse plus a walk over 47 numeric
columns: 3.4 MiB / 5k rows 25 ms; 13.8 MiB / 20k rows 72 ms; 41.5 MiB / 60k rows 218 ms.
Memory, not CPU, is the limit. Decision: no queue; read each answer with a 16 MiB bound and
split the shard above it.

**9. Analytics SQL binding.** Not measured. "Why rollups, and why REST" lists what a
test-account run must show before the scheduler moves to it.

**10. Does the routing entry carry the project's host list?** No. `RoutingEntry`
([routing-records.ts](../../packages/api/src/routing-records.ts)) has `projectId`, `version`,
`privatePreview` and routing data, but no hosts. Dispatch already compares the Referer host
with the request host (`referrerHost()` in
[page-view.ts](../../packages/dispatch/src/page-view.ts)). Decision: double9 uses the request
host; the docs say moving between a project's own hosts starts a new visit, and D2 lists drop
own-host referrers on the API side as today.

## Phases 2 and 3 as built

Code lives in [analytics/schema.ts](../../packages/api/src/analytics/schema.ts) and
[analytics/insights/](../../packages/api/src/analytics/insights/).

- Tables: `insight_core`, `insight_dims`, `insight_lists` (migration 0084), all cascading on
  `projects.id`. `latency_bins` holds 49 bins (48 bounds plus the tail). `body_hash` is hex text.
- Writes go through one `INSERT ... SELECT FROM jsonb_to_recordset ... JOIN projects` per 500
  rows, so deleted or unknown projects are dropped. Only `status = active` projects are
  written. `ON CONFLICT ... WHERE (...) IS DISTINCT FROM (...)` skips unchanged rows.
- Read budget: a third kind, `scheduled`, counts in its own column of the shared 300 s window
  (default 150, admin range 50-300). It never reduces the 300 user reads. A token 429 sets the
  shared block, which stops both; a GraphQL block does not stop scheduled reads.
- `insights:capacity` in `platform_settings` is read leniently field by field. It reaches the
  DO through the hourly cron poke and the poke an admin save sends, and is cached in DO
  storage, so a quiet tick opens no Postgres connection.
  The admin save bounds its poke at 2 s. When the poke fails, answers non-2xx or times out,
  the save still stands and the Insights page shows a warning (`?notice=scheduler-not-told`):
  a warm scheduler keeps the old capacity until the hourly poke (PR #1270 review: the admin saw
  no error).
- Per-tick cap is fixed at scheduled window / 2. A Ratelimit `r=` under 200 skips every low
  lane: new projects, boost, Tier 2, catch-up and backfill.
- `InsightsScheduler` alarms at boundary + 2 min (+5 min after three SETTLE drifts over 1%).
  A new install or upgrade has no alarm until a poke or a read: `/freshness` arms a missing one,
  so the first Insights page view starts it before the hourly cron does. A scheduler no poke
  has reached reads `insights:capacity` from Postgres before its first tick, so a saved pause
  holds; if that read fails it retries in 30 s and reads no AE. A shard's first CORE pass starts
  at the open hour, so its 5m rows cover that whole hour.
  Lanes run CORE, then SETTLE, then catch-up (newest first, 6 h chunks, 24 h horizon, then a gap
  record). Watermarks move only after the Postgres commit. A too-large answer splits the shard
  and retries both halves once; a queue answer drops concurrency to 1. One 30 s retry per
  boundary after a failure or a full budget.
- Failures stay inside the job (PR #1270 review): one 25 s deadline covers an AE call's headers
  and body, and a timeout, a broken body or any other non-429 error fails that call alone, so
  the tick still saves what other jobs committed. No new AE call starts after 10 minutes of a
  tick (`held: 'time'`), so calls in flight and the Postgres work fit the 15-minute alarm limit.
- Two watermarks per shard: `coreThrough`/`dimsThrough` say what is scheduled (written or
  queued for catch-up) and plan the lanes; `coreDone`/`dimsDone` and `coreDoneAt` move only on
  a commit, and reads show those. Queued spans are reported as gaps right away (`pending`),
  except a queued SETTLE hour while reads still fill it from its 5m rows (the last 6 hours); a
  missing 5m row there is a CORE gap of its own. While the newest CORE window is queued (its
  calls keep failing past the 10-minute overlap) freshness is held back with reason `failing`.
- SETTLE bundle slot k runs at the hh:(5k+2) tick. Phase 4 adds D1-D5 to the bundle (6 calls).
- Self-hosted installs add the class through the deferred-binding upgrade step that the
  security scheduler uses; the runtime manifest carries `insights: 1`, and rollback below
  that runtime is refused.
- Built in Phase 4 (below): DIMS, the daily job, new-project and boost lanes, launch backfill,
  pruning and the degrade ladder. The Tier 2 lane and the admin meter came later (Phases 8
  and 6).

## Phase 4 as built

Code: [dims-query.ts](../../packages/api/src/analytics/insights/dims-query.ts) (D1-D5),
[lists.ts](../../packages/api/src/analytics/insights/lists.ts) (list builder, merge, histogram),
[dims-writer.ts](../../packages/api/src/analytics/insights/dims-writer.ts) (Postgres),
[read.ts](../../packages/api/src/analytics/insights/read.ts) (read-time lists),
[boost.ts](../../packages/api/src/analytics/insights/boost.ts) and the scheduler lanes.

```
 tick ─▶ degrade ladder ─▶ CORE ─▶ bundle (SETTLE + D1-D5, closed hour, shard slot)
      ─▶ daily (hour 0 UTC, slot = bundle slot + 2: CORE by hour → 1h + 1d core, D1-D5 over the day)
      ─▶ fast provisional passes (D5 at 30m: :35 … :55; D1-D4 only if set below 1h)
      ─▶ low lanes, from what is left: new projects ─▶ boost ─▶ catch-up ─▶ backfill
      ─▶ Postgres only: 30d/90d lists (100 projects per tick; a failing one goes to the back)
 alarm, before any pause check (minimal mode, until done) ─▶ strip path data + Tier 2 results
 alarm, before any pause check (once a UTC day, until done) ─▶ prune
```

- Sets per dim (`insight_dims.entries` is `{ <set>: { rows, floor, complete } }`; `other` is
  `{ <set>: measures }`; rows are key cells then measures, columns in `LIST_SPECS`):

  | dim      | sets                      | K hourly / daily                                                 |
  | -------- | ------------------------- | ---------------------------------------------------------------- |
  | pages    | pages, landing            | 100 / 500                                                        |
  | sources  | referrers, ref_pages      | 50 / 200, 100 / 500                                              |
  | audience | audience                  | whole up to 2,000, then top 2,000 by views                       |
  | bots     | crawlers, agent_files     | all; 200 / 2,000 non-asset + 200 asset per host                  |
  | paths    | failing_paths, slow_paths | 50 / 100 per group (5xx, 404, other 4xx × human, bot); 100 / 200 |

  `pages` is keyed by host and path, with views, visits and nav views, so a page whose views
  split between page loads and in-app navigations ranks by its total, as the reports add it
  up. `failing_paths` keeps a top K per group: the Errors report lists 5xx and 404 paths and
  filters by traffic after the cut, so bot 404s from a scanner cannot push out a rare 5xx or
  a human's 404. Its rows are ordered by their place in their group, so the 96 KiB cap of a
  30d/90d body trims every group evenly. The 9 sets are the 9 `insight_lists` names.
  `floor` = the highest rank measure of a dropped entry; `complete` = nothing dropped. A
  merge adds the floors of incomplete buckets into `bound` (how short a listed entry can be)
  and reports `floor` = trim floor + bound.

- `host_totals` hold each host's exact sums over every group, kept in minimal mode: pages and
  sources views and visits, audience requests, views and nav views (humans and bots), bots
  requests, views and bytes. The overview splits nav and document views from the audience
  totals, not from the ranked pages set: both come from those totals, so they cover the same
  hours and never take a later hour's CORE views for page loads.
- Referrers equal to the request host (www. ignored) are dropped when the list is built.
  `slow_paths` keeps the busiest dynamic paths (ssr, isr, api) with 8 coarse latency bins
  (50, 100, 250, 500, 1000, 2500, 5000 ms); Phase 5 ranks them by p95 from those bins (`coarseQuantile`).
  The dashboard, CLI and guide call it "slowest of the busiest paths": a slow path with little
  traffic is not in the list.
- Provisional rows (new-project pass, D5 pass, boost) never replace an exact row; the
  bundle replaces a provisional row. A provisional row replaces another only when it covers
  at least as much: every row stores the end of its read window under `host_totals.$through`
  (no schema change; host total readers take arrays only). A boost reads D5 up to the current
  boundary, while the ordinary D5 pass of a later shard slot reads only up to its checkpoint.
- New projects: found at each 15-minute CORE run (first `insight_core` row under 2 h old),
  then D1-D4 over the current hour with an IN list of up to 400 (800 tracked).
- Boost: `requestInsightsDeployBoost` runs after each production go-live (static, worker and
  recovered cutovers). Every plan gets one unless an admin turned `boost` off for it. The
  scheduler admits 2 boosts per owner per hour and spends at most `boostCap` calls per window.
  It admits only as many boosts as that cap runs every 15 minutes, 3 × `boostCap` / 2 (15 at
  the default 10), and refuses the rest with `full` (logged by the deploy), so it never accepts
  a boost it cannot run (PR #1270 review: past ~20 boosts the later ones never ran). A
  `boostCap` of 0 answers `off`. Boosts run least recently run first, so a lowered cap slows
  every boost instead of starving the newest.
  The call is bounded at 2 s, like the Tier 2 poke, so a slow DO never holds up a deploy.
  An admitted boost waits under its own DO storage key (`insights:boost-queue`) until the
  next tick takes it, so a tick in flight, which writes the state when it ends, cannot drop it.
- Days: the first tick of a shard queues the last 90 closed days for the backfill lane (CORE
  grouped by hour + D1-D5 per day, 6 calls; newest first, after hourly catch-up), and the
  hours of today before its first bundle for hourly catch-up, so the launch day's 1d row sums
  every hour. A daily pass missed in hour 0 also moves to that lane. Catch-up of a SETTLE hour
  inside an already compacted day compacts the day again.
- Late rows (PR #1270 review): SETTLE reads each closed hour once, about 2 minutes after it
  closes, and the 1d row was only the sum of the 1h rows, so a row that reached AE later was
  lost from its hour, its day and the 7d/30d/90d numbers. The daily pass now also runs the
  backfill's day query (CORE grouped by hour over the closed UTC day) and writes that day's 1h
  rows and its 1d row from the answer. It still adds the 1h rows into the 1d row first, so the
  day has a row when that call fails. Cost: 6 calls per shard per day instead of 5 (+1 per
  shard in hour 0; at the 33-shard cap the busiest tick of hour 0 plans 75 of the 75 calls). A
  row that reaches AE after the daily pass (about 00:12) is still missed. A day answer is
  about 8 times the rows of a 15-minute CORE read, so it is the first to be too large: when
  the shard cannot split (one prefix wide, or at the shard cap) the day keeps the 1d row added
  up from its 1h rows and counts as done, so the daily pass, a backfilled day and the 30d/90d
  lists still finish (the call shows as failed in the tick report; that day misses its late
  rows).
- Known gaps in backfilled days (documented in the guide, not corrected), by the platform
  version that wrote the rows: before row v2, blob11-15 (country, device, browser, bot label)
  are on view rows only, so bot requests, the bot share and bot 4xx come out low and those
  requests count as human; before 1.15.0 there is no blob16-18, so D1-D4 rows sit under host
  `''` (in all-hosts reports, under no single host) and D4/D5 rows under path `''`, which the
  dashboard and CLI show as `(not recorded)` and which can top a 30d/90d path list; before
  1.14.0 there are no view fields at all (no double5, blob7-15).
- `x-abr-multiplier` > 1 splits a shard only when the answer holds rows of 2+ projects. One
  busy project is sampled however small its shard, so splitting it would only add shards.
  The sampled answer is not written: both halves read again in the same tick, and a later list
  of the same bundle reads the pieces an earlier one split the shard into. A half that is still
  sampled is written and splits for the next tick.
- 7d lists: a closed day without its 1d row yet (before its daily pass, or while the pass
  waits in the backfill lane) is read from its 1h rows (kept 25 h), marked provisional.
- A shard of one prefix that is still too large raises a HAVING floor for that DIMS family and
  scale (×4 from 2); the list is then marked incomplete with that floor.
- Shard cap and merges (PR #1270 review: splits were permanent, so past ~38 shards the plan
  passed the soft cap and past 75 the last shards never got CORE). `maxShards` is the most
  shards for which every count up to it, with the ladder steps a tick takes at that count,
  keeps an ordinary hour within the soft cap and every tick and window of the day (hour 0
  holds the daily pass) within the per-tick cap and the scheduled window: 33 at the hosted
  defaults. The ladder stops at the first step that fits the soft cap, and a less degraded
  step plans more in hour 0 (34 shards stop at CORE 15m and plan 76 calls in one tick), so
  checking only the slowest step allowed 37. A split past it is refused, and the shard is
  handled like one that cannot be cut (a DIMS floor; a sampled answer is written as is). Past
  the cap (an older scheduler, a lower soft cap) the neighbours quiet longest merge before the
  tick; a tie (after an upgrade every shard is quiet since the same tick) goes to the narrowest
  pair by ID prefixes, so the merges spread instead of piling into the first shard. Once a
  day, from the first tick of hour 1, neighbours whose answers stayed small for 7 days (no
  too-large, sampled or slow answer, none over 2 MiB) merge, one level a day; a
  merged shard that is too large splits again on its first answer. A joined shard keeps each
  lane's older watermark and both shards' missed spans, so it reads again what only one of
  them had read (the upserts write the same rows). The unused `shardSize` setting is gone.
- Degrade ladder, on the planned peak of an ordinary hour (the daily pass is not part of it and
  never degrades): 1 fast DIMS → 1h, 2 CORE 5m → 15m, 3 CORE 15m → 30m, 4 bundles over 11
  slots. The tick report carries the step and the tiers used.
- Prune once a UTC day, from the first alarm after midnight, 4 rounds per alarm of 5,000 rows
  per grain until done: core 5m 26 h, 1h 8 d, 1d `coreDailyRetentionDays`; dims 1h 25 h, 1d
  91 d; the lists of a project with no 1d dims row in the last 89 days (the rebuild no longer
  reaches them). It needs no AE call, so it has its own day marker and failure boundary: it
  runs while paused, blocked or held back, and whatever the daily pass or the lists did.
- 30d/90d list rebuilds: a rebuild that throws counts the failure, logs it and goes to the
  back of the queue, so the rebuilds behind it still run. It retries on later ticks until the
  next daily pass queues a new rebuild for its range.
- Minimal mode: each alarm empties pages, sources and paths dims, drops `agent_files` from
  bots and deletes the path and referrer lists, up to 10,000 rows in batches of 1,000, and
  clears up to 10,000 sensitive Tier 2 results, until neither has a backlog left. The read
  path already hides those sets while a backlog waits. It needs no AE call, so it also runs while the scheduler is
  paused, blocked by a 429 or held back. Only a disabled or staged platform skips it.
- SETTLE and D1-D5 trim missed spans at the hour the 24 h horizon falls in, so catch-up
  always reads whole hours.
- 30d/90d lists: rebuilt after each shard's daily pass and after the backfill finishes. They
  hold the 29 or 89 closed days; the read adds today's 1h rows. A list whose body (same
  SHA-256) and `data_through` are unchanged is not written; a new day moves `data_through`
  even when the body is the same. The read uses a list only when `data_through` is today,
  and otherwise merges the 1d rows of the range, so a list of a project gone quiet is never
  served.
- The rebuild and that merge read 1d rows in parts of about 1 MB of stored JSON
  (`dimsParts`), one project and one dim at a time. 89 days of a busy project are many MB of
  JSON; read at once they could outgrow a Worker's 128 MB. Each part is added to a fold that
  keeps every entry, and the list's limit is applied once at the end, so the result is the
  same as one merge: a page split across parts keeps its full count. Only a fold past 10,000
  entries (many one-off paths, or many hosts) is cut early, and is then marked estimated with
  the cut in its bound: a top or whole list to its top 5,000; agent files to their own
  per-host allowance (2,000 pages and 200 assets per host), so assets cannot crowd out pages.
  Crawlers are never cut (their keys are labels, classes and statuses), because the Bots
  report totals every row; the 96 KiB cap every other 30d/90d body gets does not apply to
  them either, so prebuilt and merged 30d totals are equal. A stored list keeps
  the top of the closed days only, so a page that today's hours lift from below that cut
  shows today's views alone, within the list's bound.

## Phase 5 as built

Read path:

```
GET /projects/:id/analytics
  ├─ path set ──▶ live AE SQL, 300 user window, same body as before (unchanged)
  └─ no path ───▶ readInsightsBody: Postgres only, 0 Cloudflare calls
                    ├─ freshness: DO GET /freshness (30 s isolate cache, 2 s timeout)
                    ├─ ?report= absent ─▶ overview (ProjectAnalyticsBody + meta)
                    └─ ?report=<8 names> ─▶ report body (report-types.ts)
GET /projects ──▶ insight_core 5m rows: 20-bucket sparkline, requests5m, health
```

- Visits are human visits everywhere, as in Cloudflare Web Analytics: dispatch sets the visit
  flag (double9) on bot views too, so CORE counts it only where blob15 is empty, like the
  D1/D2 lists a host filter reads.
- Direct or unknown counts arrivals: dispatch stores no referrer (blob10 `''`) for a move
  inside the site, so the D2 `''` row holds every later page of a visit. The read path counts
  that row's visits (one view each) as its views, in Sources and in the overview referrers.
- Effective core rows: 1d wins its UTC day (only for day buckets), 1h wins its hour, 5m
  fills hours without a 1h row. 1d dims rows are spread over smaller buckets in proportion
  to the core weights; those series are estimates.
- One window per range (PR #1270 review): the series, a host's series and the lists count
  the same time. 24h is the last 24 hours; a longer range is N - 1 whole UTC days and today
  (`rangeStart` in read.ts), and `from` says where it starts. Hourly dims are kept 25 h, so
  a part of an older day cannot be split by host or page. The 7d grid of 6 h buckets
  therefore starts at its first whole day and has 25 to 28 buckets; the live read with
  `path` keeps 28.
- Freshness comes from the scheduler DO, not Postgres: `generatedAt` = the last tick that
  committed CORE data, `dataThrough` = the end of the shard's committed data,
  `nextUpdateAt` = next CORE or bundle slot plus the alarm lag. Without the DO (tests, older
  installs) the meta falls back to the capacity tiers and `generatedAt: null`. Gaps carry the
  shard range they were recorded for, and a project sees only the gaps of the range that holds
  it, so one shard's outage does not show on every project. Queued spans not yet filled show
  as pending gaps of that shard.
- `stale` (legacy shape) is set only when the scheduler is held back: a token 429 pause
  (`retryAfterSeconds`), an administrator pause, CORE calls that keep failing, or a degrade
  step above 0. `gaps` include the spans still queued for catch-up.
- `since` is the oldest stored core bucket of the project, not the row v2 rollout date.
- `estimated` is set only when the body holds an estimate: a percentile merged from a
  histogram (performance, deploys), a 1d dims row spread over buckets smaller than a day, or
  a list that is not complete (cut, read with a HAVING floor, or merged from cut buckets).
  Analytics Engine sampling is not tracked in the rollups, so it does not set it. The
  dashboard and the CLI put `≈` on counts only when it is set.
- Minimal mode is checked at read time on every body: path, referrer and file lists come
  back empty with `hidden: 'not_recorded'` even if older stored rows still hold them.
- Analytics off: pages and sources answer `hidden: 'analytics_off'`, traffic sets
  `viewsHidden`. Request-based reports keep counting (decision f).
- The CLI sends `?report=` and refuses a body whose `report` differs (older platform).
  Native Cloudflare targets refuse `--report` before any request; their overview output is
  unchanged.
- Report filters (`INSIGHT_REPORT_FILTERS`, PR #1270 review): core and D5 have no host, D2
  holds human views only and D4 bots only. `host` on errors, performance or deploys, and a
  `traffic` a report does not record (sources: human; bots: bots; traffic, performance,
  deploys: all) answer 400 with the reason. Left out, `traffic` is the report's own and
  `filter.traffic` says which. Two filters apply to part of a report and the body says so:
  `host` on traffic (`requestsWholeProject`) and `traffic` on errors, which narrows the
  failing paths only (`totalsAllTraffic`). The CLI sends `traffic` only with `--traffic`;
  the dashboard sends each tab only the filters it takes.
- Not built in v1: hit vs miss latency split, an AI-referrals series, a crawler operator
  map, and a pre-v2 deploy time split. Change values compare whole hours (24h) or whole UTC
  days (7d, 30d, 90d); 90d change is null unless retention covers 181 days. Both windows end
  where the shard's CORE watermark has written every bucket, and a closed hour whose 1h row
  waits for its shard's bundle (up to :47) is read from its 5m rows, so flat traffic reads 0.
- The project list's 5m window ends at the scheduler's CORE watermark (clamped to 20 min, or
  the CORE tier + 10 min when the ladder slowed it). Without the DO it ends on the newest
  boundary CORE has written by now (boundary + 2 min).

## Phase 8 as built (API, scheduler, CLI)

Tier 2 custom reports. The dashboard pages are described in "Phase 6 and the Phase 8 UI as
built" below.

```
create/edit ─▶ draft ─submit─▶ estimating ─(Tier 2 lane: 1 count+SUM(_sample_interval) read)─▶
   ├─ hosted, fits caps + share ─▶ active (decision auto, row cap 10k)
   ├─ self-hosted, autoApprove off (default) ─▶ pending ─admin approve(revId)─▶ active
   │                                            └─ revId no longer current/pending ─▶ 409
   └─ estimate compile fails (minimal mode) ─▶ draft
active ─5 own failures─▶ paused(failing) · plan downgrade ─▶ newest paused(over_cap)
```

- Tables (migration 0084): `custom_reports` (state, approved tier/window/row cap,
  `approved_revision_id` and `current_revision_id` SET NULL, `next_run_at`),
  `custom_report_revisions` (Void SQL, compiled SQL, columns, sensitive columns, requested
  tier/window, estimate, decision), `custom_report_runs` (kind scheduled/manual/preview/
  estimate, window, status, rows, bytes, `sensitive`, `estimated`, `result` jsonb ≤ 1 MiB).
  All carry `project_id` with CASCADE. `custom_report_owner_events` (owner_id → users
  CASCADE) holds the preview/submit quota, so deleting a report or project does not refill
  it. Max 50 reports per project; 50 revisions kept per report plus current and approved.
- Routes: `/projects/:id/reports` (list, create, `check`), `/:rid` (get, PATCH, DELETE),
  `/:rid/preview|submit|pause|resume`, `/:rid/runs`, `/:rid/runs/latest|:runId`
  (`?format=csv|json` → attachment, `nosniff`, `no-store`). Every lookup is scoped by
  project, report and run. Read = `read` capability; every write = `settings`.
  Create/PATCH refuse SQL that does not compile (422 with line and column per error).
- Preview: compile; then the newest `ok` or `truncated` preview of the same revision and
  window length started under 5 min ago is served again with `reused: true` (no AE call,
  quota or unit). Otherwise the owner's hourly quota, then one `preview` unit: it counts in
  the 300 user window and in a preview share of 100 per window (503 busy when full). At
  most 24h and 100 rows. Kept 24 h for counting; only the newest 3 per report keep
  their rows.
- Caps: `plans:insights-caps` per plan id, field by field over the defaults. Void sets no
  per-owner limits (D16): every plan, hosted or self-hosted, defaults to any number of
  reports, all tiers, and no runs/day, preview or submit limit (0 = no limit), boost on.
  Admins set limits on the Plans page; the platform-wide Tier 2 share, `tier2PerDay` and
  the scheduled window still bound everyone. The deploy boost reads `caps.boost`.
- Tier 2 lane in `runInsightsTick`: after the boost lane, before catch-up. It runs only
  after a poke (submit, resume, admin approve, hourly cron) or when `dueAt` has come, so a
  quiet tick opens no Postgres connection. Share = min(`tier2Per5Min`, window − Insights
  calls − boost cap − 10) per 310 s window. A window holds two ticks, so each tick of the
  day spends at most half of what its busier window leaves, from the Insights calls the
  plan puts in each tick (hour 0 adds the daily pass), and leaves the per-tick cap room for
  its own Insights calls, the boost cap and 10 (`tier2TickShares`). Admission checks the
  same numbers: every tick a report runs in (its offset, once a period) must hold all of
  that tick's planned runs, so an admitted report runs on time (PR #1270 review: comparing
  the average load with the whole window share admitted twice what the lane ran, and
  clustered offsets missed slots). The lane spends at most its tick's share minus this
  boundary's earlier calls, the window share minus Tier 2 calls in the last 310 s,
  `tier2PerDay` − today's calls, and the tick's own room. Runs on their own schedule go
  first, then early first runs, then estimates, each round-robin by owner from a stored
  cursor. A slot missed by more than one period writes one `skipped` run and moves to the
  current slot. Tier 2 calls are kept in
  their own record, not in the Insights call record, so they never count against the
  Insights soft cap.
- Failures (PR #1270 review): every run that reached AE writes a run row and moves
  `next_run_at` and the cursor, so one heavy report never holds the lane. Only the report's
  own failures count toward the 5-failure pause: a compile error, AE refusing the SQL (400,
  422), a too-large or too-much-memory answer, or a query out of time (AE's own "timed out"
  429, or no whole answer within 25 s). A query that heavy fails the same way every run, so it
  pauses instead of taking a call and up to 25 s of the serial lane each period (second review
  round: 24 such reports in one tick filled the 10-minute tick limit). A 5xx, a full queue or a
  transport error is recorded as failed and keeps the count. An estimate that
  meets such trouble stays `estimating` and is tried again on the next tick, up to 6 calls,
  before it goes to review.
- Schedule: `next_run_at = k × period + hash(report id) mod (period / 5 min) × 5 min`.
  A report's first approval sets `next_run_at` to the next 5-minute boundary, so the first
  result comes 2-7 min after approval. The next slot is the first one at least a period after
  that run, so the early run adds no run to the day. Approving a new revision on the same tier
  keeps `next_run_at`; a new tier takes its next slot.
- Retention (hourly cron, 500-row batches): runs whose window ended over 91 days ago;
  failed/skipped/estimate runs after 7 days; scheduled runs past the newest 30 or 5 MiB per
  report; owner events after 2 h. Minimal mode clears `result` of every sensitive run, and
  every route serves a sensitive run as `hidden: 'not_recorded'` (CSV/JSON → 409).
- Admin: `/admin/insights/reports/:rid/revisions/:revId/approve|reject`,
  `/reports/:rid/pause|resume`, `/settings` (`insights:capacity`, strict ranges),
  `/caps`. All audited; the audit target never records SQL or the note. Approve also
  checks the owner's caps and the platform share (422), since enforcement would pause it.
- CLI: `void project reports list|show|create|edit|check|preview|submit|pause|resume|
  delete|export`, by report name. Every platform string goes through cleanLine/cleanBlock;
  `export` writes the file as sent to `--out` or a pipe and cleans it on a terminal.

### AE SQL rules found live

The first scheduled run of a real report failed with `http_422`. A 132-query corpus, compiled
and posted to AE on 2026-12-15, had 57 refusals. All came from the rules below. The compiler
now follows them, and [report-sql.test.ts](../../packages/api/test/unit/report-sql.test.ts) has
a regression test for each. After the fix, the corpus plus 18 more cases compiled 141 queries
and AE ran all of them; the other 9 are refused by the check on purpose.

| AE rule                                                                                                   | Compiler                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GROUP BY` takes only column names or SELECT aliases ("you may only provide column names")                | A selected term is grouped by its `cN` alias, a column that is not selected by its slot. Any other term must be selected first (check error).                             |
| `ORDER BY` refuses an aggregate expression, such as `ORDER BY SUM ( _sample_interval )`                   | ORDER BY writes only `cN` aliases.                                                                                                                                        |
| `toUInt32` on a blob is refused anywhere in `WHERE` ("type error"); SELECT, aggregates and HAVING take it | In WHERE, `status` compared with a code from 100 to 599 becomes the same comparison on `blob4` text. Three digits on both sides keep the order. Any other use is refused. |
| `position` needs the `IN` form ("must include IN keyword")                                                | `position(h, n)` is written `position ( n IN h )`.                                                                                                                        |
| Both `if()` branches need one type: `if(c, _sample_interval * double2, 0)` is Double and Integer          | `sumIf` and `avgIf` gate the weight: `SUM ( ( if ( c , _sample_interval , 0 ) * x ) )`. D3's nav views do the same, and the test fake refuses mixed `if()` branches.      |

No live check has shown that AE takes a SELECT alias in `HAVING` (the DIMS queries write the
aggregate there too), so `HAVING` writes the whole expression of an alias at each use. A short
source can reuse a long alias many times, so the compiled SQL is capped at 64 KiB, a check error.
Without that reuse, the largest reports compile to about 15 KB.

## Phase 6 and the Phase 8 UI as built

```
user dashboard /projects/:slug/analytics?report=<tab>     (one page, one loader)
  loader ─▶ GET /projects/:id/analytics?report=…  ─▶ report body + markers + lists.prebuilt
         ─▶ freshness line computed on the server (no hydration drift)
  tabs: Traffic · Pages · Sources · Audience · Bots & AI · Errors · Performance · Deploys
user dashboard /projects/:slug/reports[?report=&run=]     named actions: check, create, save,
  preview, submit, pause, resume, delete      export: /projects/:slug/reports/export (proxy)
admin /admin/insights          ─▶ Fate `insights` ─▶ DO GET /status (2 s timeout) + saved capacity
admin /admin/insights/reports  ─▶ Fate `insights` ─▶ readTier2Queue + readActiveCustomReports
admin /admin/config/plans      ─▶ `insightsCaps` per plan  ─▶ POST /admin/insights/caps
admin /admin/projects/:id      ─▶ `insights` (data through, rows, reports, owner usage)
```

- The tab lives in `?report=`, not in `/analytics/<tab>` sub-paths: one page and loader,
  the no-JS GET filter form keeps working, and it matches the API parameter. The host and
  count filters show only on the tabs that take them; a hidden field carries their value.
- Two API fields were added for the UI. Every report body (not the overview) has
  `markers`: production deploys inside the range, newest 50, oldest first, read from
  `deployments` in the same Postgres round. `lists.prebuilt` is true only when every list
  came from the daily 30d/90d build, so 30d/90d show "merged from the days stored so far"
  before the first build. The CLI type mirror has both as optional fields.
- Deploy markers are dashed lines on the time charts at the bucket that holds the deploy,
  with the deploy ID and time in a `<title>` and a text list under the chart.
- Empty states use the schedule: "first update at HH:MM UTC" from `nextUpdateAt` /
  `lists.nextUpdateAt`. Analytics off hides Pages, Sources and the view counts in Traffic
  (decision f); minimal mode hides the path, referrer and file lists with "not recorded".
- Errors headline: 5xx rate, 4xx rate excluding 404, and 404s on their own tile with the
  share of 4xx from bots ("mostly bots and scanners").
- Reports tab: list with state badges, editor with Check (compile) and Preview (shows the
  previews left), submit, pause, resume, delete with a confirm box, the latest result with
  truncated/estimated flags, run history, and CSV/JSON downloads through a dashboard route
  that forwards the API attachment with `nosniff` and `no-store`.
- Admin `/admin/insights`: last tick, lag of each watermark, next runs and alarm lag (the
  DO `/status` now also returns `freshness` and `alarmLagMs`), tiers in use, shards and
  bundle slots, splits in the last tick, degrade step with its named steps, drift, gaps,
  backlog, Tier 2 counts, pause state. The meter is an Astryx ProgressBar: Insights plus
  Tier 2 calls of the last 310 s against `scheduledWindow`, with marks at the planned peak
  and the soft cap, a per-lane table of the last tick, and the Ratelimit remaining value or
  "No Ratelimit headers; fixed cap of window/2 calls per tick". The capacity form posts to
  `/admin/insights/settings`. A runtime without the binding shows the saved settings and
  the upgrade command; a slow scheduler shows a warning.
- Admin queue: each pending revision with its ID, SQL, compiled SQL, estimate and owner
  usage, an approve form (tier, window, row cap) and a reject form (note). Approved reports
  list load, last run, next run and state with pause/resume. Pause and resume on a project
  page post `back=project` and return to `/admin/projects/:id#insights`.
- The Plans caps form always posts `boostField=yes`, so unticking "deploy boost" saves
  `false` (an unticked checkbox sends nothing).

## Staging checks still to run

Some phase exit criteria need live Analytics Engine data or a released CLI build, so no
automated test covers them. Run them on staging before release:

- Phase 1: `/analytics`, usage and `/requests` numbers unchanged before and after row v2.
- Phase 3: `insight_core` matches a per-project AE query within sampling error; previews absent.
- Phase 4: lists match AE on staging.
- Phase 5: the current released CLI renders the overview and prints "platform is busy" only
  while held back (the tests check the `stale` field on the API, not a released build).
- Phase 7: a coworker's custom report matches a hand-written AE query.
- Phase 8: one owner with 100 projects cannot pass the per-owner runs/day an admin sets
  (tests set the caps and cover previews, submits, runs/day and admission over the report
  limit; with no setting, every plan has no limit).

## Risks still open

- Shard size and the daily pass at platform scale (check 2), and read-time sampling on busy
  shards (check 4). The split rules and `x-abr-multiplier` cover both, but the numbers belong
  here after the staging run.
- Peak use of the deploy/background share during deploy bursts (check 6, second part).
- One DO is a single point of failure; the hourly poke, the catch-up lane and gap markers
  make a stall visible and recoverable.
- Rollback floor, accepted as for the security scheduler (0095 R2). The class and its
  `insights-v1` tag ship with the feature, not one release earlier. Cloudflare does not roll
  a Worker back across a class change, so a platform that ran this release cannot put an older
  API Worker back: `void platform rollback` refuses a runtime without `insights: 1`, and on Void
  Cloud `worker rollback api` to an older version is refused. Roll forward. The review upload
  of an API Worker changed in the dashboard sends no migrations, since Cloudflare refuses a
  version upload that creates a class; the deploy after it creates the class.
