---
description: 'See which pages people visit, where they come from, and how much traffic comes from bots.'
outline: deep
---

# Visit Analytics

Say you just published a post and want to see where readers came from. Open a terminal in the project directory and run this command.

```sh
void project analytics
```

A project hosted on a Void platform starts counting page views when you deploy it. Any project member can see the last seven days in the terminal or on the project's **Analytics** page.

```text
Views (7d, all hosts)  ≈12,340   human 10,120   AI & bots 2,220
▁▂▃▅▇▆▅▃▂▁▂▃▅▇▆▅▃▂▁▂▃▅▇▆▅▃
Top pages    Views   Referrers             Views   Countries  Views
/            4,210   (direct)              6,001   US         5,120
/blog/hello  1,904   news.ycombinator.com    812   DE         2,010
```

Here, `/blog/hello` had about 1,900 views. The referrers alongside it cover the whole project. To find out how many of _that post's_ views came from Hacker News, narrow the report to its path.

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

## Views per page and user agent

To see which pages were read the most this week and by which clients, list views by path and user agent.

```sh
void project analytics --by path,ua --traffic all
```

```text
Views by path and user agent (7d, all hosts)
The table below counts humans and AI & bots.
 Views  Path         User agent
≈4,210  /docs/guide  Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 …
≈1,904  /            curl/8.7.1
```

Use `--by path` or `--by ua` to group on one of them. The list shows the top 100 rows; set `--limit` for up to 1,000. Views with no stored user agent, such as views from before your platform kept them, show `(not recorded)`.

To see single requests with their path and user agent, including assets and API calls, run `void project requests`.

## What counts as a page view

Opening `/blog/hello` and reloading it counts as two views. Void counts successful HTML requests, including a browser revalidation that returns `304`. In a [Pages app](/guide/pages-routing/overview), following a link also counts when the browser requests the next page's data.

Void counts views on the server without a tracking script or cookie. It records the path without its query string, host, referring site, country, device, browser, recognized bot name, and the raw user agent up to 512 bytes. It does not store IP addresses or count unique visitors. The `≈` symbol marks estimates from sampled traffic. One reader can account for several views.

The platform also keeps a row for each request your app serves, whether or not analytics is on. Each row holds the host, the path without its query string, and the raw user agent up to 512 bytes for about 90 days. `void project requests` shows them.

## What is not counted

Hovering over a link can prefetch a page. Neither that request nor opening the prefetched copy counts. The same applies when the browser restores a cached page with the Back button or a single-page app changes routes entirely in the browser.

API calls, assets, redirects, errors, `HEAD` requests, uptime monitors, and preview deployments are excluded. If a single-page app serves HTML for every path, requests from scanners can still appear under **Top pages**. If an older deployment counts hover prefetches or counts a navigation twice, redeploy the app.

## Who can see it

Even a project member with the [reader role](/guide/project-collaboration#roles) can see analytics. Reports refresh at most once a minute. When the platform is busy, Void shows the age of the last available report or tells you when to try again.

## Turn analytics off

As the owner or a project administrator, run `void project analytics off` to stop collecting views. Run `void project analytics on` to resume. Allow a couple of minutes for the change to take effect. Previously collected views expire after about 90 days.

## Platforms that record no paths

If your platform uses [minimal runtime logs](/guide/platform/installation/setup#runtime-logs), you can still see traffic totals, countries, devices, browsers, and bots. The platform omits paths, referrers, and user agents, so there is no **Top pages** list, `--path` filter, or `--by` list. Request rows keep no path or user agent either.

## Direct Cloudflare deploys

If you deploy to your own Cloudflare account, the same command reads Cloudflare's zone analytics. Here's how to check the last day of page loads on your blog's custom domain.

```sh
void project analytics --host blog.example.com --range 24h
```

The report says **Cloudflare zone data, page loads only**. It counts HTML loads across the whole host, including pages served by another Worker. Browser prefetches can count. Client-side navigations are omitted. Zone analytics are always on, including on Workers Free. You can request `24h`, `7d`, or `30d` of data. Referrers are unavailable. `--by` groups page loads by the zone's path and user agent.

- **Which deploy target?** The CLI uses the project's saved target. Choose Cloudflare during `void init` or save it with `void connect --platform cloudflare`. A one-off `void deploy --platform cloudflare` keeps your previously saved target.
- **Which hosts?** Use a custom domain or a whole-host route in your Wrangler config, such as `example.com/*` or `https://example.com/*`. A path-specific route, a bare route pattern such as `example.com`, or an HTTP-only route does not qualify. An app served only on `workers.dev` needs a [custom domain](/reference/cli/domains#void-domain-add) to see zone analytics. If a [rollback](/reference/cli/project#void-project-rollback-deployid) restores different routes, run `void deploy` to bring the configured hosts back into sync.
- **Which bots?** The totals include bots verified by Cloudflare and bots Void recognizes among the 1,000 most common user agents. If there are more, the report shows how many were left unchecked. Those count as human unless Cloudflare verified them. The `--traffic` filter on the top lists uses only Cloudflare's verification.
- **Which credentials?** Sign in with `void cloudflare login`, or give your `CLOUDFLARE_API_TOKEN` **Zone → Analytics → Read** and **Zone → Zone → Read** for the app's zones. If an older login is refused, run `void cloudflare logout` and sign in again.
