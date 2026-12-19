---
title: People analytics
status: accepted
created: 2026-12-15
---

# People analytics

People analytics counts the people who sign in to a project through Cloudflare Access: daily,
weekly and monthly actives, new people per week, weekly return (W1-W8) and app areas. It is off
by default per project, and only for projects on a Void platform with Project Zero Trust.

- Background: [Void Insights](./0107-void-insights.md) (the scheduler, the 5 tiers, the report
  shape), [Zero Trust protection](./0083-project-zero-trust.md) (where the verified `sub` comes
  from), [usage enforcement](./0024-event-driven-usage-enforcement.md) (the usage queue).
- User docs: [People](../../../docs/guide/analytics.md#people),
  [erase one person](../../../docs/guide/platform/administration/projects.md#erase-people-data).

## Contract (short)

- Only signed-in people: the Access `sub` that dispatch already verifies. No cookie, no script,
  no anonymous visitor count.
- The `sub` never leaves dispatch (apart from the existing `Void-Access-Sub` header to the
  tenant Worker). Dispatch sends a one-way code, the actor, per project and generation.
- The actor never goes into Analytics Engine, a log line or custom report SQL. It travels only
  on signed usage queue messages into Postgres. After an API-only rollback, the old consumer
  passes it on to the usage counter, which ignores it and stores nothing.
- Analytics Engine stays the only raw per-request store. People keeps one row per person per
  UTC day in Postgres, for 120 days.
- Viewers read Postgres only. No viewer causes a Cloudflare call or a KV read.
- Refresh: the 1h tier, plus a daily part after 01:00 UTC. No new tier.
- No `track()`, events or funnels. Custom SQL is unchanged. No per-plan caps.

## Data flow

```
 owner/admin ── PUT /projects/:id/analytics/people {enabled} ──▶ API
   on : ensurePeopleRoot (KV, else 503) ─▶ erase key shared, lock project row, check caller
        again ─▶ UPDATE projects (enabled, gen+1 if it was off, since)
   off: erase key shared, lock project row, check caller again
        ─▶ UPDATE projects (enabled=false, since=NULL) + DELETE people_stats   (one transaction)
   then best effort: read the row again FOR SHARE ─▶ put project-people:<id> = gen while on,
        else delete it (one retry, 1 s later)

 request ─▶ Access ─▶ dispatch (verify JWT, sub) ─▶ meter()
              recordRequest ─▶ AE void_requests          unchanged: no actor, no area
              waitUntil(sendUsageEvent)                  only with sub, not preview, not minimal,
                ┌ readUsageSigningKey                    and routing.userId
                └ peopleFields: marker + root + HMAC, 1 s deadline, never rejects
                sign {billing…, actor?, peopleGeneration?, area?} ─▶ usage queue

 API usage consumer (batch ≤ 100)
   parse the People part apart (a bad part drops only itself)
   strip it ─▶ UsageCounter /record (billing unchanged) ─▶ ack / retry per owner
   recordPeople: one transaction, the batch's erase keys shared, 2 s wait:
     drop visits queued at or before an erase (people_erased) ─▶ one upsert JOIN projects
     (active, on, same generation)
     fail ─▶ mark the days in people_stats.incomplete_days (1 s wait), log code + project + day

 InsightsScheduler alarm: tick (AE) ─▶ finally peopleLane (Postgres only, own try/catch, 20 s)
   people_days (today and the 6 days before) ─▶ people_first_seen ─▶ people_stats.body
   (small areas and cells hidden; statement timeout 10 s, lock timeout 5 s)

 hourly cron: prunePeople (minimal off · marker fix-up · clean-up · retention, 60 s budget)
 viewers: GET /analytics?report=people, overview `people`, dashboard tab ─▶ people_stats only
 operator: POST /operator/v1/people/erase {sub, project?, dryRun?} ─▶ the project's erase key
   exclusive, or across every project the platform-wide key
   ─▶ read generations ─▶ delete by key prefix
   + store the erase time + 60 s per actor (people_erased, 15 days)
```

## Decisions

| #   | Decision                                                                                                                                                                                           | Why                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Dispatch makes the actor. The raw `sub` never goes on the queue.                                                                                                                                   | Dispatch holds the verified identity.                                                                                                                           |
| D2  | The root is its own KV value, `__void:people-root:v1`, made like the usage signing key with its own context string.                                                                                | A future usage key `v2` must not change the codes.                                                                                                              |
| D3  | The switch lives in `projects.people_enabled` and `people_generation`. Dispatch reads the ROUTING marker `project-people:<id>`, whose value is the generation; no marker means off.                | Same shape as the visit analytics marker.                                                                                                                       |
| D4  | Active = any metered request with a `sub`. An area is set only for a page: a GET with a page-view status (`isCountedStatus`) answered with HTML, Void Pages page data, or a static page-data file. | The usage message already goes out for every metered request; page views already use `isCountedStatus`.                                                         |
| D5  | The consumer writes People rows after its ack loop: one transaction, one try, a 2 s wait. On failure it marks the days and logs only an error code, the project and the day.                       | The queue handler awaits usage inline, so billing latency comes first. A database error detail can hold the failing row.                                        |
| D6  | The lane runs in `InsightsScheduler.alarm()` after the tick has set its alarm, on every exit path, in its own try/catch with a 20 s budget.                                                        | A People failure must not hold up or break the Insights tick.                                                                                                   |
| D7  | Retention, "off" clean-up, marker fix-up and minimal mode run in the hourly cron under a 60 s budget.                                                                                              | The hourly tier already prunes Postgres-only data.                                                                                                              |
| D8  | New route `PUT /projects/:id/analytics/people {enabled}`. The analytics settings route is unchanged.                                                                                               | Old CLIs keep sending `{enabled}` to `/analytics/settings`.                                                                                                     |
| D9  | `--report people` takes 7d, 30d and 90d. 24h and `host` get a 400. `traffic` takes only `human`.                                                                                                   | People rows are per project and UTC day. People joins `INSIGHT_REPORT_FILTERS` as `{ host: false, traffic: ['human'] }`.                                        |
| D10 | Areas and weekly return cells under 5 are hidden when the lane builds the body.                                                                                                                    | Every stored body is then already safe to show or export.                                                                                                       |
| D11 | "Off" deletes the totals row at once and the person rows in the background. The next "on" bumps the generation.                                                                                    | A re-enable starts with new codes.                                                                                                                              |
| D12 | Erase is an operator API and CLI only. The `sub` goes in the body. The audit target is `{project: <id> or 'all'}`, never the `sub`.                                                                | The `sub` names a person; the audit log must not.                                                                                                               |
| D13 | People does not depend on the visit analytics switch.                                                                                                                                              | Its counts come from the usage queue, not AE.                                                                                                                   |
| D14 | People can be on for a project that is not behind Access. It then counts no one. The People body's optional `people.accessProtected` (while on) lets the CLI and dashboard say so.                 | The dashboard loader has no Zero Trust data, so one boolean on the body serves both clients.                                                                    |
| D15 | The People body extends `InsightsReportBase`. `enabled` and `settingPending` keep their visit analytics meaning. People state is in `people: {enabled, startedAt}`.                                | The dashboard draws the visit switch from `report.enabled`; the CLI heading reads `filter.host`.                                                                |
| D16 | An unknown project role has no rights (`hasProjectCapability` checks `Object.hasOwn`).                                                                                                             | The analyst role ships in a later release. A rollback below it must not throw on an `analyst` row, including in member removal.                                 |
| D17 | An area comes only from a declared route: the first `routing.pages` pattern that matches and is not a broad catch-all. Otherwise there is no area.                                                 | A path can hold a name, an email or an ID. Framework apps declare no routes yet, so they get no area.                                                           |
| D18 | Erase stores its time plus 60 s per actor in `people_erased` for 15 days. The consumer drops visits queued at or before it, under its projects' erase keys held shared.                            | A queue keeps a message at most 14 days (4 by default). The keys put each write before the erase deletes, or after it commits. The queue's clock can run ahead. |
| D19 | Each lane pass reads today and the 6 days before again (`PEOPLE_RECHECK_DAYS`).                                                                                                                    | A queued visit can land late on the 4th day, after its day's last pass; the rest covers a late lane. The daily part reads its whole range each day.             |

## Identity and hashing

`platform/packages/api/src/people-actor.ts`, also exported as `@voidcloud/api/people-actor`.

```
root       = KV __void:people-root:v1
             = base64url(HMAC-SHA256(JWT_SECRET, "void-platform:people-actor:v1"))  when first written
projectKey = HKDF(root, salt "void-people-actor", info "v1:<projectId>:<generation>")  (hkdfHmacKey)
actor      = base64url(first 16 bytes of HMAC-SHA256(projectKey, "access:" + sub))   22 characters
```

- `ensurePeopleRoot` (API only) reads the KV value and writes it only when it is missing. The
  switch calls it before its update ("on"), erase calls it, and the hourly fix-up calls it while
  any project is on. A KV error throws, so the switch answers 503 and changes nothing.
- `readPeopleRoot` (dispatch) reads with `cacheTtl: 60`, and dispatch keeps the answer 60 s per
  isolate, so a counted request makes no KV read after the first. No root means no People fields.
- Service tokens carry an empty `sub`. Dispatch maps it to no identity, and `peopleActor('')`
  throws as a second guard.
- All protected projects share one Access application, so a person has the same `sub`
  everywhere. The project ID in `info` gives a different actor per project. The generation is
  the last part of `info` and a whole number, so no two projects and generations give the same
  `info`.
- Dispatch keeps two caches of up to 1,024 entries each: markers for 60 s, and project keys by
  `projectId:generation` together with the root they came from, so a new root makes new keys.
  The root is one more cached value, also for 60 s. A failed marker or root read is not cached.
- `isPeopleActor` checks the shape on the consumer side: 22 base64url characters whose last one
  is `A`, `Q`, `g` or `w`, so each actor has one spelling.

**JWT_SECRET.** The root is a fixed function of `JWT_SECRET`, but it is read from KV first and
never rewritten. So:

| What happens                               | Codes                                                                                                                                     |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| KV value lost, same `JWT_SECRET`           | The same root comes back. Nothing changes.                                                                                                |
| `JWT_SECRET` changed, KV value kept        | Nothing changes.                                                                                                                          |
| `JWT_SECRET` changed and the KV value lost | A new root: every person gets a new code and counts as new. Erase cannot find rows made before; they expire after 120 days and 13 months. |

The header comment in `people-actor.ts` says "Rotating JWT_SECRET starts new codes"; that holds
only in the last row. The credentials guide already tells admins to keep the original key.

**Not anonymous.** Anyone who can read ROUTING and Postgres can make the actor for a known
`sub` and find that person's rows. That is how erase works. The docs say "a one-way code per
app", never "anonymous". A generation bump unlinks old rows.

## Usage message

**Producer (dispatch).** `meter()` starts `peopleFields(env, projectId, {sub, area})` only when
there is a `sub`, the request is not a preview and runtime logs are not minimal; the message
itself still needs `routing.userId`. `sendUsageEvent(env, data, people)` awaits the signing key
read and the People fields together, keeps the fail-closed key check, and signs
`{...data, ...fields}`. The signature covers the People fields. It runs in `waitUntil`, so the
response never waits.

- `peopleFields` never rejects and settles within 1 s. A failed or slow marker or root read gives
  `{}`. Its logs name the project only.
- The marker read runs for every protected request with a `sub`, whether People is on or off.
  It is cached as above, so billing waits on it only on a cache miss, at most 1 s, and never
  fails because of it.
- `peopleArea`: the first `routing.pages` pattern that matches, unless it is a broad catch-all
  (`*` or `{.+}`); else no area, so no path text is stored (D17). Cut to 128 bytes with
  `truncateUtf8`. Framework apps have no `pages` in their manifest, so they get no area.

**Consumer (`usage-queue.ts`).**

- `parsePeopleFields` is for `dispatch` messages only: the actor shape, a generation that is a
  safe whole number of 1 or more, and an area that is not empty, at most 128 bytes, with no NUL
  and no lone surrogate (Postgres would refuse the whole batch). A bad part drops only the People
  part. It is not part of `validSignedEvent`, where a `null` would drop billing too.
- `withoutPeopleFields` strips the keys from every message before `/record`.
- After the ack loop, minimal mode skips. Records whose project is `active`, People on and the
  same generation go to `recordPeople`. Day = UTC day of the enqueue time.
- `recordPeople` runs one transaction that takes the erase keys of the batch's projects shared
  (see Erase), reads the
  `people_erased` times of the batch's actors and drops each visit queued (message timestamp) at
  or before its person's erase. It merges the rest per `(project, generation, actor, day)` with up
  to 20 areas, sorts the keys so every consumer takes locks in one order, and runs one
  `INSERT … SELECT … FROM jsonb_to_recordset … JOIN projects … ON CONFLICT DO UPDATE`. The JOIN
  checks the switch again at insert time.

**Honest limits.** A day's set is exact under redelivery, because the upsert absorbs repeats. A
person can still be missed when the dispatch send fails (billing is lost too), the write and the
mark both fail, an old consumer runs during a rollout, the token has no `sub`, or the marker is
late: up to about 2 minutes of cache after "on", or up to an hour when the marker write failed.
A late "off" marker stores nothing, because the consumer checks Postgres.

## Postgres and retention

`drizzle/0085_people.sql` only adds. `src/analytics/people/schema.ts` holds the only per-person
tables; each one cascades with its project.

| Table               | Holds                                                                                                                        | Kept                                                          |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `projects` (+3)     | `people_enabled`, `people_generation` (0 = never on), `people_since`                                                         |                                                               |
| `people_days`       | PK `(project_id, generation, actor, day)`, `areas text[]` (≤ 20); index `(project_id, day)`                                  | 120 days                                                      |
| `people_first_seen` | PK `(project_id, generation, actor)`, `first_day`, `last_day`; indexes `(last_day)`, `(project_id, generation, first_day)`   | 396 days after `last_day`                                     |
| `people_erased`     | PK `(project_id, generation, actor)`, `erased_at`; index `(erased_at)`                                                       | 15 days                                                       |
| `people_stats`      | PK `project_id`, `generation`, `body`, `body_hash`, `generated_at`, `daily_through`, `first_seen_through`, `incomplete_days` | Deleted on "off"; series 396 days; `incomplete_days` 120 days |

The PK lets erase find `(project, generation, actor)` by prefix and the prune find
`generation < current` by range. `body_hash` and `generated_at` can be `NULL`: the consumer can
make a row to mark a day before the lane's first pass.

**`prunePeople`** (hourly, after `pruneCustomReports`), in order:

1. Minimal runtime logs: `UPDATE projects SET people_enabled = false, people_since = NULL`.
2. One check: if no project has `people_generation > 0`, stop. Installs that never used People
   see no KV traffic.
3. Marker fix-up, both ways, at most 100 KV operations a run. It lists `project-people:` keys,
   reads values only for projects that are on (a different window each hour when they don't
   fit), removes orphan markers, and calls `ensurePeopleRoot` while any project is on. Each write
   is decided on a read of the project row `FOR SHARE`, held until the KV write is done: a switch
   that commits later waits, and its own marker write comes after the fix-up's.
4. Clean-up: every row of a project that is off, and rows of older generations. One
   `CROSS JOIN LATERAL` statement over projects, so each project is an index seek.
5. Retention: day rows after 120 days, first-seen rows 396 days after `last_day`, erase times
   after 15 days (the longest queue retention, 14 days, plus a day), `incomplete_days` trimmed to 120 days.

Deletes run in batches of 5,000 until the 60 s budget is used; the rest waits for the next hour.
Logs carry counts only. Project teardown also deletes the marker (`lateKeys`).

## Lane

`src/analytics/people/stats.ts`, run by `InsightsScheduler.alarm()` as
`try { tick } finally { peopleLane }`. It runs while Insights is paused, without Cloudflare
credentials and under a 429, because it only reads Postgres. A disabled or staged platform runs
neither.

- DO state `insights:people = {hour, more, failed?}`. A later alarm in the same hour with no
  `more` opens no Postgres. Minimal mode skips the lane.
- A pause or a 429 can set the tick's alarm hours ahead. After each pass the lane pulls it back
  to its own next pass: 5 minutes while `more`, else the first alarm of the next hour. A tick that
  is not paused always sets an earlier alarm, and a paused tick that wakes reads nothing from
  Analytics Engine.
- Each pass takes up to 50 due projects (on, active, and stats missing, of another generation,
  or older than this hour) within 20 s, oldest stats first, so a backlog that outlasts the hour
  still reaches every project. A full page or a used-up budget sets `more`. A project that
  fails is listed in `failed` and waits for the next hour, so a slow failure cannot use up
  every pass. The state is saved with the project in `failed` before its build starts, so an
  alarm the runtime kills during a build leaves that project for the next hour.
- The budget is checked only between projects, so every lane transaction (the due query, the
  merge, the reads and the write) sets `statement_timeout` 10 s and `lock_timeout` 5 s.
- The merge and the per-day counts (actives and new people) read at most 7 days per statement. A failed build never moves
  its range on, so one statement over the whole range would grow with the days a project fell
  behind (the lane stopped, or builds failed) until it passed the timeout on every pass. A
  project behind runs more statements instead, each the size of a current project's; its build
  can outlast the 20 s budget once while it catches up.
- Per project: merge `people_first_seen` from `people_days` in a transaction per 7 days that
  holds the project's erase key shared (see Erase); then, in one REPEATABLE READ transaction, count daily,
  7-day and 30-day actives and new people per day, and run the daily part, so an erase that
  commits meanwhile cannot make two counts disagree; keep 396 days of series. Once current, a
  pass reads today and the 6 days before again (`PEOPLE_RECHECK_DAYS = 7`, D19), so a visit the
  queue delivers up to 4 days late reaches its own day, `people_first_seen` and new people. The upsert takes
  `FOR SHARE` on the project row and writes only while People is still on with the same generation, so an "off"
  that commits meanwhile leaves no row. `body` is rewritten only when its hash changed.
- Daily part, on the first pass at or after 01:00 UTC once `daily_through` is before yesterday
  and People started before today: areas over 7, 30 and 90 days (top 50 each), new people per
  ISO week (12 finished weeks, from the week People started), cohorts (12 weeks × W1-W8; W1 is
  the week after the first week; unfinished weeks left out; cohorts of 0 left out). A week is
  named by its Monday. It reads its whole range from `people_days` and `people_first_seen` each
  time, so late visits reach it on the next day.
- `hideSmall` (threshold 5): areas under 5 are dropped and counted in `areasHidden`; cohort cells
  under 5 become `null` (`<5`). Actives, new people per day and per week, and cohort sizes are
  shown as they are, down to 1.

## Read, switch and erase

- **Read.** The `people` branch comes before `readVisitScope`: no hosts query, no KV read, no
  Cloudflare call, one `people_stats` select that also reads whether Project Zero Trust protects
  the project (`people.accessProtected`, from `desired_protected`; none while off or minimal). The read itself refuses
  a range other than 7d, 30d and 90d (`PeopleRangeError`, which the route answers with a 400).
  `tier: '1h'`; `nextUpdateAt` = the lane's next pass that builds the project: this hour's first
  alarm while it is still ahead, else the next hour's; `lists: {tier: '1d', nextUpdateAt: 01:05
  UTC}`, tomorrow once today's part ran or when People started today; `gaps` = one day per `incomplete_days`
  entry; `estimated: false`; `active` = the newest stored day, which is today and partial.
  `Cache-Control: private, max-age=60`. The overview gains `people?`: absent in minimal mode,
  `{enabled: false}` while off (no query), counts while on.
- **Switch.** `settings` capability (owner and admin). Minimal → 409. "On" ensures the root
  first (KV failure → 503, nothing changed). The save transaction takes the project's erase key
  shared, then locks the project row `FOR UPDATE` and checks the capability again, as the analytics setting does; member changes
  take the same lock, so an admin removed after the first check gets 403 and changes nothing.
  One UPDATE bumps the generation only on off → on;
  "on" twice keeps the generation and start time. "Off" also deletes the stats row. Then the
  marker, best effort, decided on a fresh read of the project row `FOR SHARE` held
  until the KV write is done, as the hourly fix-up does: when "off" and "on" race, the last
  marker write matches the last commit. A failed write is tried once more 1 s later: KV takes
  one write per key per second and answers 429 inside it, which an "on" right after an "off" hits. Answers `{projectId, enabled, startedAt}`, the name the report uses in `people.startedAt`.
- **Erase.** `POST /operator/v1/people/erase {sub, project?, dryRun?}` behind `operatorAuth`
  and `operatorAudit`. The `sub` must be 1-320 printable characters without spaces. Projects =
  the one given (404 if unknown) or all with `people_generation > 0`. For each generation
  1…N it makes the actor (no scan), then deletes from `people_days` and `people_first_seen` by
  key, 500 actors per statement, in one transaction. Each project has its own erase key
  (`pg_advisory_xact_lock` on `hashtextextended('void:people-erase:<id>', 0)`), and there is
  one platform-wide key (`'void:people-erase'`) that every holder takes first. The erase reads the people root
  first (no KV call under the keys), takes its project's key exclusive, or across every project
  the platform-wide key exclusive, with `lock_timeout` 10 s, and only then reads the generations
  and makes the codes. Across every project it takes one lock rather than one per project that
  ever had People: a transaction can hold only about 15,000 locks with PostgreSQL's defaults.
  The same transaction stores the erase time (Worker clock plus 60 s, taken under the keys, as
  the queue's clock can run ahead) in `people_erased` for each project with People on, in its
  current generation (D18). Only those can take new rows. The switch, the lane's first-seen
  merge and the consumer's write hold the platform-wide key and their projects' keys shared, in
  one statement, the platform-wide key first and then in project ID order: a switch cannot start a generation the erase does not cover, a merge that read
  a person's day row cannot write their first-seen row back after the erase, and a write either
  commits before the erase deletes or reads its time after it commits (these races have
  PostgreSQL tests in the concurrency job). Shared holders never wait for each other.
  Returns `{projects, rows}`, where `projects` counts projects that held rows. `dryRun` only counts and is not audited. Totals stay. A failed query answers
  503 `people_erase_failed` and logs only its code, because Drizzle puts the actors in its
  error message. A failed erase changes nothing; running it again does all of it.

## Rollout, install and upgrade

| Situation                                     | Result                                                                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosted deploy: dispatch, then the API         | No marker exists until the new API writes one. Billing unchanged.                                                                                       |
| Self-hosted upgrade: API first, dispatch last | A marker written mid-upgrade is ignored by the old dispatch.                                                                                            |
| API rolled back, markers left                 | New dispatch keeps sending the fields. The old consumer passes the extra keys to the usage counter, which ignores them. No People rows for that window. |
| Dispatch rolled back                          | No People fields.                                                                                                                                       |
| Usage protocol version                        | Not bumped: old consumers reject unknown versions.                                                                                                      |

Self-hosted: no new secrets (the root comes from `JWT_SECRET` and lives in ROUTING), no new
bindings (the scheduler shares the API Worker's env), the same queue consumer config, and
migration `0085_people` only adds. Minimal runtime logs: the switch answers 409, dispatch and
the consumer skip, and the hourly cron turns People off and cleans up. People counts no one
without Project Zero Trust.

`drizzle/compatibility.json` has no entry for this release yet: the release version is not
known. Add it, with the schema digest, before release.

## As built: differences from the build plan

- **Area for Void Pages navigations.** The plan's page rule missed SSR client navigations, which
  get JSON at the page URL. `isPageDataAnswer` (an `X-VoidPages` request answered with
  `X-VoidPages`) counts them as pages.
- **Billing wait.** The People fields go in the same signed message, so billing can wait up to
  1 s for them on a marker cache miss. `sendUsageEvent` takes the `peopleFields` promise,
  started in `meter()`, which also avoids an import loop with `truncateUtf8`.
- **Marker fix-up budget.** The plan said to read every project that was ever on. The build
  lists keys, reads only "on" projects, caps a run at 100 KV operations and moves its window
  each hour. The prune also exits early when People was never used.
- **Lane.** The upsert takes `FOR SHARE`, and the first-seen merge is guarded too. The daily part
  waits until the UTC day after People started, so a project turned on mid-day does not get
  empty lists at once. `people_since` uses the Worker clock so it compares with `generated_at`.
- **Read.** Gaps are one per incomplete day. The CLI and dashboard drop them from the freshness
  line on the People tab and say "N days in this range may miss some people" instead.
- **Overview.** The CLI prints the People line after the views trend, or after "No page views",
  whenever People is on.
- **Not in this PR.** The `compatibility.json` entry (above).

## Risks still open

| Risk                                                                                                                                          | Answer                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Whether hosted Void Cloud has Project Zero Trust configured is not in the repo.                                                               | Check before announcing. Without it, People counts no one there.                                                                                                                                                |
| Hourly distinct counts and background deletes at 100k daily actives are not measured.                                                         | Accept for v1; measure. Areas and cohorts run once a day. Raise the 50-per-pass limit if a backlog shows. A project whose 7-day count passes the 10 s statement timeout fails every pass (logged with `57014`). |
| The two-connection race between the lane and the switch is not tested (PGlite has one connection).                                            | `FOR SHARE` and the guarded upsert cover it by design; only "off between build and write" is tested. The erase races and the lane timeouts run on PostgreSQL in the concurrency job.                            |
| One try for the People write.                                                                                                                 | Days are marked instead. Move People to its own queue if failures show up.                                                                                                                                      |
| Anyone with ROUTING and Postgres can test known `sub`s.                                                                                       | Docs say "one-way code per app". A generation bump unlinks.                                                                                                                                                     |
| Erase cannot stop later use. Its cutoff covers any queue retention (at most 14 days).                                                         | The CLI prints a line about later use; the docs say so. The late-visit re-check (7 days) covers the default 4-day retention only.                                                                               |
| A person removed and re-added to Zero Trust gets a new `sub`.                                                                                 | Counts as new; erase each ID. Documented.                                                                                                                                                                       |
| Until the [token replay](./0102-cross-project-access-token-replay.md) fix ships, a replayed token counts as that person in the other project. | Same trust limit as the identity headers.                                                                                                                                                                       |
| The 128-byte area limit is defined in both dispatch `people.ts` and API `usage-queue.ts`.                                                     | Move it to `people-actor.ts` later.                                                                                                                                                                             |
| In the dashboard, the People switch is hidden when the People read fails.                                                                     | Accept; the CLI switch still works.                                                                                                                                                                             |
| Migration number clash if `main` gains another 0085 before this merges.                                                                       | Regenerate, then add the compatibility entry.                                                                                                                                                                   |

## Later

- The analyst role ships in a later release, after the unknown-role guard (D16) has shipped.
  That release drops compatibility entries for releases without the guard and adds a hosted
  rollback note to the operations guide.
- Route patterns for framework apps, so they get areas. Today they record none (D17).
- Measure the lane and the prune at scale.
