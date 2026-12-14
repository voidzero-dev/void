---
description: 'See which pages people visit, where they come from, how much traffic comes from bots, and how your app answers.'
outline: deep
---

# Visit Analytics

Say you just published a post and want to see where readers came from. Open a terminal in the project directory and run this command.

```sh
void project analytics
```

A project hosted on a Void platform starts counting page views when you deploy it. Any project member can see the last seven days in the terminal or on the project's **Analytics** page.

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
| `performance` | Server response time by request type, and the slowest paths                           | every 5 min |
| `deploys`     | Requests and errors per production deploy, before and after each cutover              | every 5 min |

The platform builds the reports on a schedule, so reading one never waits on Cloudflare. A self-hosted platform refreshes every 15 minutes by default. When the platform holds the schedule back, the report says so and shows the last update. `--range`, `--host` and `--traffic` work as in the overview. A report covers the whole project, so it does not take `--path`. Use `--json` to read a report from a script and check `generatedAt`, `dataThrough` and `nextUpdateAt`.

Read the labels as follows:

- **By user agent.** Bots and AI are recognized by the `User-Agent` header. A crawler that claims to be a browser counts as human.
- **Server response time.** Performance measures the time until your app sent the response headers, not the time a visitor waited for the page.
- **Visits, not visitors.** A visit is a view whose referrer is missing or names another site. Moving between two of a project's own hosts starts a new visit. Void does not count unique visitors.
- **Estimates.** Counts marked with `≈` come from sampled traffic. Lists keep the top entries and count the rest as one row.
- **Previews excluded.** Requests to preview deployments are not counted in any report.

Data starts when your platform began building reports. A report says how many spans have no data, for example after an outage.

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

## What counts as a page view

Opening `/blog/hello` and reloading it counts as two views. Void counts successful HTML requests, including a browser revalidation that returns `304`. In a [Pages app](/guide/pages-routing/overview), following a link also counts when the browser requests the next page's data.

Void counts views on the server without a tracking script or cookie. It records the path without its query string, host, referring site, country, device, browser, recognized bot name, and the raw user agent up to 512 bytes. It does not store IP addresses or count unique visitors. The `≈` symbol marks estimates from sampled traffic. One reader can account for several views.

The platform also keeps a row for each request your app serves, whether or not analytics is on. Each row holds the host, the path without its query string, and the raw user agent up to 512 bytes for about 90 days. `void project requests` shows them.

## What is not counted

Hovering over a link can prefetch a page. Neither that request nor opening the prefetched copy counts. The same applies when the browser restores a cached page with the Back button or a single-page app changes routes entirely in the browser.

API calls, assets, redirects, errors, `HEAD` requests, uptime monitors, and preview deployments are excluded. If a single-page app serves HTML for every path, requests from scanners can still appear under **Top pages**. If an older deployment counts hover prefetches or counts a navigation twice, redeploy the app.

## Who can see it

Even a project member with the [reader role](/guide/project-collaboration#roles) can see analytics. The overview and the reports come from stored rollups and refresh on the schedule in the table above. `--path` and `--by` stay live: they read the raw requests each time, refresh at most once a minute, and share the platform's Cloudflare read limit. When the platform is busy, a live read shows the age of the last available answer or tells you when to try again.

## Turn analytics off

As the owner or a project administrator, run `void project analytics off` to stop collecting views. Run `void project analytics on` to resume. Allow a couple of minutes for the change to take effect. Previously collected views expire after about 90 days. With analytics off, the `pages` and `sources` reports are empty and `traffic` shows no views. The other reports still count requests.

## Platforms that record no paths

If your platform uses [minimal runtime logs](/guide/platform/installation/cli#runtime-logs), you can still see traffic totals, countries, devices, browsers, and bots. The platform omits paths, referrers, and user agents, so there is no **Top pages** list, `--path` filter, or `--by` list. Reports leave out every path, referrer and file list. Request rows keep no path or user agent either.

## Direct Cloudflare deploys

If you deploy to your own Cloudflare account, the same command reads Cloudflare's zone analytics. Here's how to check the last day of page loads on your blog's custom domain.

```sh
void project analytics --host blog.example.com --range 24h
```

Look for **Cloudflare zone data, page loads only**. The totals include HTML loads from every Worker on the host and can include browser prefetches. Client-side route changes and referrers are unavailable. Zone analytics are always on, including on Workers Free. Choose `24h`, `7d` or `30d` and use `--by` to group loads by path or user agent. `--report` needs a Void platform; open your zone in the Cloudflare dashboard for more.

- **Which deploy target?** The CLI uses the project's saved target. Choose Cloudflare during `void init` or save it with `void connect --platform cloudflare`. A one-off `void deploy --platform cloudflare` keeps your previously saved target.
- **Which hosts?** Use a custom domain or a whole-host route in your Wrangler config, such as `example.com/*` or `https://example.com/*`. A path-specific route, a bare route pattern such as `example.com`, or an HTTP-only route does not qualify. An app served only on `workers.dev` needs a [custom domain](/reference/cli/domains#void-domain-add) to see zone analytics. If a [rollback](/reference/cli/project#void-project-rollback-deployid) restores different routes, run `void deploy` to bring the configured hosts back into sync.
- **Which bots?** The totals include bots verified by Cloudflare and bots Void recognizes among the 1,000 most common user agents. If there are more, the report shows how many were left unchecked. Those count as human unless Cloudflare verified them. The `--traffic` filter on the top lists uses only Cloudflare's verification.
- **Which credentials?** Sign in with `void cloudflare login`, or give your `CLOUDFLARE_API_TOKEN` **Zone → Analytics → Read** and **Zone → Zone → Read** for the app's zones. If an older login is refused, run `void cloudflare logout` and sign in again.
