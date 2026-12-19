---
description: 'See which pages people visit, where they come from, how much traffic comes from bots, how your app answers, and how many signed-in people use it.'
outline: deep
---

# Visit Analytics

Say you just published a post and want to see where readers came from. Open a terminal in the project directory and run this command.

```sh
void project analytics
```

A project hosted on a Void platform starts counting page views when you deploy it. Any project member can see the last seven days in the terminal or on the project's **Insights** page in the dashboard.

```text
Updated 4 min ago · refreshes every 5 min · lists every hour
Views (7d, all hosts)  ≈12,340   human 10,120   AI & bots 2,220
▁▂▃▅▇▆▅▃▂▁▂▃▅▇▆▅▃▂▁▂▃▅▇▆▅▃
Top pages    Views   Referrers             Views   Countries  Views
/            4,210   (direct)              6,001   US         5,120
/blog/hello  1,904   news.ycombinator.com    812   DE         2,010
```

The first line says how old the numbers are. Here, `/blog/hello` had about 1,900 views. The referrers alongside it cover the whole project. To find out how many of _that post's_ views came from Hacker News, narrow the report to its path.

## Choose what to see

```sh
void project analytics --path /blog/hello --range 30d
```

The referrers, countries, devices, and browsers now describe visits to the post over the last month. If the same path exists on two domains, add `--host blog.example.com` to select one. Use `--json` to read the report from a script.

The top lists show human traffic by default. Switch to bots to see which pages crawlers visited this week.

```sh
void project analytics --traffic bots
```

The totals and trend still include everyone. The **AI & bots** breakdown names recognized crawlers such as GPTBot and Googlebot. A crawler that identifies itself as an ordinary browser can appear under human traffic. [CLI options](/reference/cli/project#void-project-analytics)

## Reports

The overview shows how many people came. Eight reports go deeper. To see which paths failed in the last day, run this command.

```sh
void project analytics --report errors --range 24h
```

| Report        | What it shows                                                                         | Refreshes   |
| ------------- | ------------------------------------------------------------------------------------- | ----------- |
| `traffic`     | Requests, views, visits and bandwidth over time, with the change from the last range  | every 5 min |
| `pages`       | Top pages and landing pages                                                           | every hour  |
| `sources`     | Referrers grouped as AI, search, social, other and direct, with the pages they led to | every hour  |
| `audience`    | Countries, devices and browsers                                                       | every hour  |
| `bots`        | Crawlers by name, the files they read, and `llms.txt` and `robots.txt` reads          | every hour  |
| `errors`      | 5xx and 4xx rates, 404s, and the paths that failed most                               | every 5 min |
| `performance` | Server response time by request type, and the slowest of the busiest paths            | every 5 min |
| `deploys`     | Requests and errors per production deploy, before and after each cutover              | every 5 min |

A ninth report, [`people`](#people), counts the people who sign in to your app through Cloudflare Access. It is off until you turn it on.

In the dashboard, each report is a tab on the **Insights** page. Time charts mark each production deploy with a dashed line, and a new project shows when its first update is due. The **Errors** tab keeps 404s apart from the 4xx rate, because most 404s come from bots and scanners.

The platform builds the reports on a schedule, so reading one never waits on Cloudflare. A self-hosted platform refreshes every 15 minutes by default. When the platform holds the schedule back, the report says so and shows the last update. Use `--json` to read a report from a script and check `generatedAt`, `dataThrough` and `nextUpdateAt`.

Every report takes `--range`; `people` takes only `7d`, `30d` or `90d`. A report covers the whole project, so it does not take `--path`. `--host` and `--traffic` work only where the report has the data to split them. Leave out `--traffic` to get the report's own default.

| Report        | `--host`                                        | `--traffic`                                       |
| ------------- | ----------------------------------------------- | ------------------------------------------------- |
| `traffic`     | Views and visits only; requests cover all hosts | Not taken: shows humans and bots with a bot share |
| `pages`       | Yes                                             | `human` (default), `bots` or `all`                |
| `sources`     | Yes                                             | `human` only: referrers are kept for humans only  |
| `audience`    | Yes                                             | `human` (default), `bots` or `all`                |
| `bots`        | Yes                                             | `bots` only                                       |
| `errors`      | No: covers all hosts                            | Failing paths only; the rates count every request |
| `performance` | No: covers all hosts                            | Not taken: counts humans and bots                 |
| `deploys`     | No: covers all hosts                            | Not taken: counts humans and bots                 |
| `people`      | No: covers all hosts                            | `human` only: counts signed-in people             |

The platform refuses a filter the report cannot apply and says why, so a report never shows numbers that ignore a filter. On the **Insights** page, the **Host** and **Count** choices show only on the tabs that take them.

Read the labels as follows:

- **By user agent.** Bots and AI are recognized by the `User-Agent` header. A crawler that claims to be a browser counts as human.
- **Server response time.** Performance measures the time until your app sent the response headers, not the time a visitor waited for the page.
- **Slowest of the busiest paths.** Performance keeps the SSR, ISR and API paths with the most requests and ranks them by p95. A slow path with little traffic may be missing, and paths with fewer than 20 requests are left out.
- **Direct counts arrivals.** In `sources`, direct or unknown counts one view per visit that came with no referrer. The pages a visitor opens after arriving are not counted there, because the browser sends your own site as their referrer.
- **Visits, not visitors.** A visit is a human view whose referrer is missing or names another site. Views by bots and AI never start a visit. Moving between two of a project's own hosts starts a new visit. Void does not count anonymous visitors. [People analytics](#people), off by default, counts signed-in people on projects behind Cloudflare Access.
- **Estimates.** `≈` marks a report that holds estimates: percentiles merged from a histogram, a day of list data spread over the 6-hour buckets of `7d`, or a list that keeps only its top entries and counts the rest as one row. Cloudflare can also sample a very busy project. Its counts are then scaled up from the sample, and they are not marked.
- **Whole UTC days.** On a Void platform without `--path`, `7d`, `30d` and `90d` cover the earlier whole UTC days and today, so `7d` is 6 days and today. `24h` covers the last 24 hours. The totals, a host's numbers and the lists all count the same days. Within the current hour, totals can run ahead, because they refresh every 5 minutes and host numbers and lists every hour.
- **Previews excluded.** Requests to preview deployments are not counted in any report.
- **Served from cache or storage.** In `traffic`, this share counts requests answered from the cache, fresh or stale, and static files read from storage after a cache miss. It is not a cache hit rate. The **Cache** chart shows each status on its own.
- **Bandwidth from `Content-Length`.** Bytes come from the response's `Content-Length` header, so a streamed response without one counts as 0 bytes.

When your platform starts building reports, it fills in the last 90 days. Older platform versions recorded less, and the missing data is not filled in later:

| Days before your platform's upgrade to | What those days are missing                                                                                                                                                                                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Insights                               | Visit, cache, content and deploy data. Countries, devices, browsers and bot labels are on page views only, so bot requests, the bot share and bot 4xx answers come out low. Requests to preview deployments are counted.                                               |
| Platform version 1.15.0                | Also the request host and path. Their views and requests count when a report covers all hosts, and under no single host. In the **Errors**, **Performance** and **Bots & AI** path lists they add up to one `(not recorded)` row, which can top a `30d` or `90d` list. |
| Platform version 1.14.0                | Also every page view and label: all requests count as human.                                                                                                                                                                                                           |

A report says how many spans have no data, for example after an outage.

## Views per page and user agent

To see which clients read your post, group its views by path and user agent:

```sh
void project analytics --by path,ua --path /blog/hello --traffic all
```

```text
Views by path and user agent (7d, all hosts, /blog/hello)
The table below counts humans and AI & bots.
 Views  Path         User agent
≈1,230  /blog/hello  Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 …
  ≈120  /blog/hello  curl/8.7.1
```

Use `--by path` or `--by ua` for a single grouping. The default is 100 rows. Raise `--limit` to see up to 1,000. `(not recorded)` means the platform has no user agent for those views.

To see single requests with their path and user agent, including assets and API calls, run `void project requests`.

## Custom reports

When the reports don't answer your question, save your own SQL and let the platform run it on a schedule. Say you want to know which crawlers read your docs pages, without counting images and scripts. Write the query in a file.

```sql [agent-files.sql]
SELECT path, user_agent, count() AS hits
FROM requests
WHERE host = 'docs.example.com' AND status = 200 AND content != 'asset'
GROUP BY path, user_agent
ORDER BY hits DESC
LIMIT 10000
```

Save it as a draft, try it on the last hour, then submit it.

```sh
void project reports create agent-files --file agent-files.sql
void project reports preview agent-files
void project reports submit agent-files
```

The preview prints at most 100 rows. Run the same preview again within 5 minutes, without editing the report or changing `--window`, and you get the stored answer and its age. It makes no new read and doesn't count toward a preview limit. The whole platform runs at most 100 previews every 5 minutes. When they are used up, the preview tells you when to try again.

After you submit, the platform estimates how much data the query reads, then starts it, by default every hour over the last 7 days. Add `--tier` (`5m`, `15m`, `30m`, `1h` or `1d`) and `--window` (up to `90d`) to `create` or `edit` to change that. On a self-hosted platform an administrator approves each report first, unless they turned on auto-approval. When the platform starts a report on its own, the first result arrives within about 10 minutes of submitting. After an administrator approves it, the first result arrives within about 7 minutes. Later runs follow the tier. A new revision of a running report keeps its schedule.

Read the newest result, or save it for a spreadsheet:

```sh
void project reports show agent-files
void project reports export agent-files --out agent-files.csv
```

A report is one `SELECT` from the `requests` table, with `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY` and `LIMIT` (up to 10,000 rows). The platform adds your project and the time window; a `time` condition can only narrow it. Run `void project reports check --file agent-files.sql` to compile a query and list its columns without reading data. Errors name the line and column.

| Columns                                              | What they hold                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `time`                                               | When the request arrived (UTC)                                                                     |
| `host`, `path`, `method`, `status`                   | The request and its answer; `path` has no query string                                             |
| `type`, `content`, `cache`                           | Request type; `content` is `page`, `markdown`, `llms`, `robots`, `api`, `data`, `asset` or `other` |
| `duration_ms`, `bytes`                               | Server response time and response size                                                             |
| `user_agent`, `bot`, `bot_group`                     | The raw user agent and the recognized crawler                                                      |
| `country`, `device`, `browser`                       | Where the request came from                                                                        |
| `is_view`, `view_kind`, `page_path`, `referrer_host` | Page views and where they came from                                                                |
| `is_visit`, `deploy`, `is_preview`                   | The visit flag, the deploy that answered, preview requests (left out unless you read `is_preview`) |

Requests from before your platform's upgrade to Insights have the `content` value `old`, so `content != 'asset'` still includes their assets. Requests from before platform version 1.15.0 have an empty `host`, `path` and `user_agent`.

Use `count()`, `countIf`, `sum`, `sumIf`, `avg`, `avgIf`, `min` and `max` of a number or time, and `quantile(0.95, duration_ms)`, and string and time functions such as `lower`, `startsWith` and `toStartOfHour`. Grouped numbers are estimates from sampled traffic. String values can't contain a quote or a backslash.

`GROUP BY` takes column names and the names you give with `AS`. To group by an expression, select it with a name and group by that name: `SELECT toStartOfHour(time) AS hour, count() AS hits FROM requests GROUP BY hour`. In `WHERE`, compare `status` with a whole number from 100 to 599, such as `status >= 400`, `status BETWEEN 500 AND 599` or `status IN (404, 410)`. Other uses of `status`, such as `status + 1` or `countIf(status >= 500)`, work in `SELECT` and `HAVING`. A query is at most 8 KiB and compiles to at most 64 KiB. Each name from `AS` that `HAVING` uses is compiled to its whole expression, so a long expression used many times in `HAVING` can pass that limit.

A query copied from Cloudflare's analytics uses other column names. The check names the column to use instead:

| Cloudflare name                       | Void column                                                |
| ------------------------------------- | ---------------------------------------------------------- |
| `datetime`                            | `time`                                                     |
| `clientRequestHTTPHost`               | `host`                                                     |
| `clientRequestPath`                   | `path`                                                     |
| `clientRequestMethod`                 | `method`                                                   |
| `edgeResponseStatus`                  | `status`                                                   |
| `edgeResponseBytes`                   | `bytes`                                                    |
| `edgeResponseContentTypeName`         | `content`                                                  |
| `userAgent`, `clientRequestUserAgent` | `user_agent`                                               |
| `clientCountryName`                   | `country`                                                  |
| `clientDeviceType`                    | `device`                                                   |
| `sampleInterval`                      | Leave it out: counts and sums already account for sampling |

The dashboard's **Reports** tab does the same: write the query, check and preview it, submit it, then read the latest result and download it as CSV or JSON.

Void sets no limits on custom reports. A platform administrator can limit, for each plan, how many reports may run across all your projects, how often, and how many previews and submits you get each hour. `void project reports` lists your reports with these limits, or "no limit" when none is set. A report whose query fails 5 runs in a row pauses: Analytics Engine refuses it, or its result is too large or too slow. Run `void project reports resume <name>` after fixing it. Results are kept for 91 days. Editing a report saves a new draft. The approved version keeps running until you submit the new one. [CLI options](/reference/cli/project#void-project-reports)

Members with the reader role can see and export reports. Creating, editing, previewing, submitting, pausing and deleting need the settings permission, which the owner and [project administrators](/guide/project-collaboration#roles) have. On a platform with [minimal runtime logs](#platforms-that-record-no-paths), queries can't read `path`, `page_path`, `referrer_host` or `user_agent`, and earlier results that used them are hidden.

## People

Say your team's internal tool sits behind [Project Zero Trust](/guide/platform/administration/zero-trust), and you want to know how many colleagues use it each week and whether new ones come back. Page views can't tell you: one person loads many pages. As the owner or a project administrator, turn on People analytics:

```sh
void project analytics people on
```

From then on, the platform counts each person who signs in to the project through Cloudflare Access. The counts appear after the next hourly update. New people per week, weekly return and areas appear after 01:00 UTC on the next UTC day. Read the report:

```sh
void project analytics --report people
```

```text
People (7d)
Updated 6 min ago · refreshes every hour · lists every day
On since 2026-11-23. Only people who sign in through Cloudflare Access are counted.
People active on 2026-12-15: 9 that day, 19 in 7 days, 31 in 30 days
▅▇█▆▂▁▄
New people per week: 2026-11-23 12 · 2026-11-30 7 · 2026-12-07 9

First week  People  W1  W2  W3  W4  W5  W6  W7  W8
2026-11-23      12   9  <5
2026-11-30       7   5
2026-12-07       9
W1 is the week after the first week. <5 is a group under 5.

Area         People
/docs            14
/blog/:slug       6
2 areas with fewer than 5 people are hidden.
Counts are exact. Times are UTC.
```

Of the 12 people who first came in the week of November 23, 9 came back the next week. On the **Insights** page, the **People** tab shows the same report, and the owner and project administrators get a checkbox to turn it on or off. While it is on, `void project analytics` adds a line such as `People (signed in)  daily 9   weekly 19   monthly 31`. Any project member can read People counts.

- **Active.** A person is active on a UTC day when any request they make to the project carries their Access sign-in: a page, an API call or a file. Weekly counts the 7 days and monthly the 30 days that end on that day. Today's counts grow until midnight UTC. A visit that reaches the platform late, up to 4 days, still counts on its own day after the next hourly update, and in the lists after the next daily update.
- **New.** A person is new on the first day the platform sees them after People was turned on. Right after you turn it on, everyone is new. Weeks start on Monday, UTC. The weekly return table groups people by their first week and shows how many were active in each of the next 8 weeks. Weeks that are not over yet are left out.
- **Areas.** A successful `GET` for a page also records its area. In a [Pages app](/guide/pages-routing/overview), that is the route that matched, such as `/blog/:slug`. A page under a catch-all route, and every page of a framework app such as Astro or TanStack Start, records no area, so no part of a path is stored. A person keeps up to 20 areas a day. The report keeps the 50 areas with the most people; the terminal prints the first 10, and `--json` and the dashboard show all 50.
- **Small groups.** Areas and weekly return cells with fewer than 5 people are hidden. Everything else is shown as it is, down to 1: daily, weekly and monthly actives, new people per day and per week, and the number of people in each first week of the weekly return table. A project with 3 users shows 3.
- **Ranges.** `--range` takes `7d` (the default), `30d` or `90d`. People are counted per UTC day, so `24h` is refused.

A project that is not protected by Project Zero Trust counts no one; the report and the **People** tab say so. Some people are not counted: visitors of a public project, of a custom domain with an Access application you manage yourself, and of preview deployments; service tokens; and requests made in the first minute or two after you turn People on. If the platform could not save some visits, for example while its database was slow, the report says how many days in the range may miss some people. In JSON output these days are in `gaps`. A person removed from and added back to your Zero Trust organization gets a new Access user ID and counts as a new person.

### What is stored

The platform turns each person's Access user ID (the `sub` claim) into a one-way code that is different in every project. It does not store their email, name, user ID or IP address.

| Data                 | What it holds                                                          | Kept                         |
| -------------------- | ---------------------------------------------------------------------- | ---------------------------- |
| One row per day      | The code, the UTC day and up to 20 areas                               | 120 days                     |
| First and last day   | The code and the first and last day the person used the app            | 13 months after the last day |
| Totals and the lists | Counts per day, new people per week, weekly return and areas; no codes | 13 months                    |
| After an erase       | The code and the time of the erase                                     | 15 days                      |

The code is not anonymous. A platform administrator can make it again from a user ID, which is how they [erase one person](#erase-one-person). The codes never go into the request rows that the other reports and custom reports read, nor into logs. Custom reports cannot read People data.

### Turn People off

```sh
void project analytics people off
```

The platform stops storing new activity at once and deletes the totals. Each person's rows are deleted in the background by the platform's hourly maintenance. Turning People on again starts new codes, so everyone counts as new. People has its own switch: `void project analytics off` does not change it, and People keeps counting while page views are off.

### Erase one person

When someone asks you to erase their records, pass the request to your platform administrator with their Access user ID. They run [`void platform people erase`](/guide/platform/administration/projects#erase-people-data), which deletes that person's rows in every project. Totals hold no person, so they stay. Visits from before the erase that are still on their way to the platform add nothing: for 15 days, the platform keeps the person's code with the time of the erase. Use of the app from about a minute after the erase is recorded again.

### Tell your users

Paste this notice into your app's privacy page, and replace `<contact>`:

> This app counts how many signed-in people use it each day, week and month. Your Cloudflare Access user ID is turned into a one-way code that is different in every app. Your email and name are not stored. For each day you use the app, the code and the app sections you opened are kept about 120 days. The code with the first and last day you used the app is kept until 13 months after your last visit. Totals with no person in them are kept 13 months. After an erase, the code and the time of the erase are kept 15 days. Reports hide app sections and weekly return counts with fewer than 5 people. Totals of people per day, week and month, and of new people, are shown even when they are small. To have your records erased, ask `<contact>`. They pass the request to the platform administrator. Use after the erase is recorded again.

People analytics needs a project hosted on a Void platform with [Project Zero Trust](/guide/platform/administration/zero-trust). A platform with [minimal runtime logs](#platforms-that-record-no-paths) does not offer it.

## What counts as a page view

Opening `/blog/hello` and reloading it counts as two views. Void counts successful HTML requests, including a browser revalidation that returns `304`. In a [Pages app](/guide/pages-routing/overview), following a link also counts when the browser requests the next page's data.

Void counts views on the server without a tracking script or cookie. It records the path without its query string, host, referring site, country, device, browser, recognized bot name, and the raw user agent up to 512 bytes. It does not store IP addresses or count unique visitors; only [People analytics](#people), off by default, counts signed-in people. The `≈` symbol marks estimates from sampled traffic. One reader can account for several views.

The platform also keeps a row for each request your app serves, whether or not analytics is on. Each row holds the host, the path without its query string, and the raw user agent up to 512 bytes for about 90 days. `void project requests` shows them.

## What is not counted

Hovering over a link can prefetch a page. Neither that request nor opening the prefetched copy counts. The same applies when the browser restores a cached page with the Back button or a single-page app changes routes entirely in the browser.

API calls, assets, redirects, errors, `HEAD` requests, uptime monitors, and preview deployments are excluded. If a single-page app serves HTML for every path, requests from scanners can still appear under **Top pages**. If an older deployment counts hover prefetches or counts a navigation twice, redeploy the app.

## Who can see it

Even a project member with the [reader role](/guide/project-collaboration#roles) can see analytics. The overview and the reports come from stored rollups and refresh on the schedule in the table above. `--path` and `--by` stay live: they read the raw requests each time, refresh at most once a minute, and share the platform's Cloudflare read limit. When the platform is busy, a live read shows the age of the last available answer or tells you when to try again.

## Turn analytics off

As the owner or a project administrator, run `void project analytics off` to stop collecting views. Run `void project analytics on` to resume. Allow a couple of minutes for the change to take effect. Previously collected views expire after about 90 days. With analytics off, the `pages` and `sources` reports are empty and `traffic` shows no views. The other reports still count requests. People analytics has [its own switch](#turn-people-off).

## Platforms that record no paths

If your platform uses [minimal runtime logs](/guide/platform/installation/cli#runtime-logs), you can still see traffic totals, countries, devices, browsers, and bots. The platform omits paths, referrers, and user agents, so there is no **Top pages** list, `--path` filter, or `--by` list. Reports leave out every path, referrer and file list. Request rows keep no path or user agent either. People analytics is not offered.

## Direct Cloudflare deploys

If you deploy to your own Cloudflare account, the same command reads Cloudflare's zone analytics. Here's how to check the last day of page loads on your blog's custom domain.

```sh
void project analytics --host blog.example.com --range 24h
```

Look for **Cloudflare zone data, page loads only**. The totals include HTML loads from every Worker on the host and can include browser prefetches. Client-side route changes and referrers are unavailable. Zone analytics are always on, including on Workers Free. Choose `24h`, `7d` or `30d` and use `--by` to group loads by path or user agent. `--report` and People analytics need a Void platform; open your zone in the Cloudflare dashboard for more.

- **Which deploy target?** The CLI uses the project's saved target. Choose Cloudflare during `void init` or save it with `void connect --platform cloudflare`. A one-off `void deploy --platform cloudflare` keeps your previously saved target.
- **Which hosts?** Use a custom domain or a whole-host route in your Wrangler config, such as `example.com/*` or `https://example.com/*`. A path-specific route, a bare route pattern such as `example.com`, or an HTTP-only route does not qualify. An app served only on `workers.dev` needs a [custom domain](/reference/cli/domains#void-domain-add) to see zone analytics. If a [rollback](/reference/cli/project#void-project-rollback-deployid) restores different routes, run `void deploy` to bring the configured hosts back into sync.
- **Which bots?** The totals include bots verified by Cloudflare and bots Void recognizes among the 1,000 most common user agents. If there are more, the report shows how many were left unchecked. Those count as human unless Cloudflare verified them. The `--traffic` filter on the top lists uses only Cloudflare's verification.
- **Which credentials?** Sign in with `void cloudflare login`, or give your `CLOUDFLARE_API_TOKEN` **Zone → Analytics → Read** and **Zone → Zone → Read** for the app's zones. If an older login is refused, run `void cloudflare logout` and sign in again.
