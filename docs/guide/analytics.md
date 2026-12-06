---
description: 'See page views, top pages, referrers, countries, devices, and AI & bot traffic for a project hosted on a Void platform.'
outline: deep
---

# Visit Analytics

A Void platform counts page views as it serves your app. There is no script to add and no cookie: the count happens on the server. Analytics is on by default for every hosted project.

```sh
void project analytics
```

```
Views (7d, all hosts)  ≈12,340   human 10,120   AI & bots 2,220
▁▂▃▅▇▆▅▃▂▁▂▃▅▇▆▅▃▂▁▂▃▅▇▆▅▃
Top pages    Views   Referrers             Views   Countries  Views
/            4,210   (direct)              6,001   US         5,120
/blog/hello  1,904   news.ycombinator.com    812   DE         2,010
Devices: desktop 7,010 · mobile 2,950 · tablet 160
Browsers: Chrome 6,120 · Safari 2,440 · Firefox 830
AI & bots: GPTBot 900 · Googlebot 700 · ClaudeBot 300 · other 320
```

Counts are estimates, marked with `≈`: on busy projects the platform samples requests. Views are not unique visitors; Void does not track who a visitor is.

If your platform runs the dashboard, the project's Analytics page shows the same numbers.

## Choose what to see

```sh
void project analytics --range 30d                 # 24h, 7d (default), 30d or 90d
void project analytics --host shop.example.com     # one of the project's hosts
void project analytics --path /pricing             # one page
void project analytics --traffic bots              # top lists for bots only
void project analytics --json                      # the raw data, for scripts
```

`--traffic` changes what the top lists count: `human` (default), `bots`, or `all`. The totals and trend line always show both humans and AI & bots. See [`void project analytics`](/reference/cli/project#void-project-analytics) for every flag.

## What counts as a page view

- A page load: a successful `GET` that returns a page's HTML, including a browser check that the page has not changed (`304`).
- A client-side move in a [Pages](/guide/pages-routing/overview) app that asks the server for the next page's data.

Each view records the page path (without the query string), the host, the referring site, the country, the device type, the browser, and the bot name for bots. Void stores no IP address, no full user agent, and no cookie.

## What is not counted

- **Prefetches.** Links prefetched on hover, and pages the browser prerenders ahead of time, are not views. When the visitor then opens such a page, it shows from the prefetched copy and is not counted either.
- **Client-side moves served from cache.** Going back or forward to a page the app already has, and routes that a single-page app handles in the browser, send nothing to the server.
- **Everything that is not a page:** API calls, images, scripts, styles, redirects, errors, and `HEAD` requests.
- **Uptime monitors**, and preview deployments.
- **Bots are shown apart.** Crawlers and AI agents, such as GPTBot, ClaudeBot, and Googlebot, are counted under "AI & bots", matched by their user agent. A bot that presents itself as a browser counts as a human.

A single-page app answers every path with its page, so paths that scanners try can show up under top pages.

Apps deployed with an earlier Void version can count hover prefetches as views, and some client-side moves twice. Redeploy them to stop that.

## Who can see it

Every project member can read analytics, readers included. See [Project Collaboration](/guide/project-collaboration#roles) for roles.

## Turn analytics off

The owner or a project administrator can stop collecting page views:

```sh
void project analytics off
void project analytics on
```

The change takes effect within a couple of minutes. Turning analytics off does not delete what was already collected: page views are kept for about 90 days and then age out.

## Platforms that record no paths

A platform installed with [minimal runtime logs](/guide/platform/installation/setup#runtime-logs) still counts page views, countries, devices, browsers, and AI & bots, but records no page paths or referrers. On such a platform, top pages and referrers are not shown and `--path` is not available.

## Direct Cloudflare deploys

`void project analytics` reads a Void platform's data. It does not cover apps deployed with `void deploy --platform cloudflare`.
