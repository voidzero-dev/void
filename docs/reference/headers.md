---
description: 'The HTTP headers Void sets and reads, what each prefix says about who may send it, and which headers Void removes.'
---

# HTTP Headers

Void sets and reads a few HTTP headers of its own. Your app reads its own headers as usual, with `c.req.header()` or `request.headers`. Nothing on this page changes that.

## Trust Levels

The prefix of a Void header says who may send it and what Void does with it:

| Prefix         | Who may send it                                       | What Void does                                                                                                                                                                                                                                                                              |
| -------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Void-`        | Only Void, after it checks the fact the header states | Deletes every copy a client sends before your code runs, and every one your app sets before the response leaves. A Void platform from before Void deleted every `Void-` header only deletes the ones Void itself uses                                                                       |
| `X-Void-Auth-` | A caller holding the matching secret                  | Checks the secret, then deletes the header before your code runs, along with every other header that carries a Void secret                                                                                                                                                                  |
| `X-Void-`      | Anyone, including Void's own browser code and its CLI | Treats it as input, never as proof of anything. Passes it through, except the older names of `Void-` headers: `X-Void-Original-URL` on requests, and `X-Void-No-Match` and `X-Void-Asset-Miss` on responses. A Void platform also removes the `X-Void-` headers it uses for its own routing |

Void deletes `Void-` headers in these places:

- **On a Void platform**, dispatch deletes them for every project, Void and framework apps alike.
- **A Void app deployed directly to Cloudflare, the dev server and a Node server** delete them in the Void runtime.
- **A framework app deployed directly to Cloudflare**, such as Astro or TanStack Start, receives `Void-` headers unchanged, because no Void code deletes them there. Don't trust them.

Void treats the older names of these headers, such as `X-Void-Original-URL`, the same way. To read the visitor's identity, use [`getAccessIdentity()`](../guide/platform/administration/zero-trust.md#what-your-app-receives) rather than reading `Void-Access-*` yourself. It returns `null` outside a Void platform.

Void deletes every `X-Void-Auth-` header and the [headers that carry a secret](#headers-that-carry-a-secret) in the same places, after it checks them and before your app's middleware runs. A framework app deployed directly to Cloudflare is again the exception, unless it has jobs, queues or database migrations. Then Void runs in front of it and deletes them from every request.

Headers Void didn't name, such as `Purpose`, keep their names and are listed under [Standard Headers](#standard-headers).

## Headers Your App Can Read

On a Void platform, dispatch verifies the visitor's Cloudflare Access token and passes the identity in these headers. [`getAccessIdentity()`](../guide/platform/administration/zero-trust.md#what-your-app-receives) reads them for you.

| Header                 | Value                                                               |
| ---------------------- | ------------------------------------------------------------------- |
| `Void-Access-Email`    | The email address from the visitor's token                          |
| `Void-Access-Sub`      | The visitor's Access user ID (`sub` claim)                          |
| `Void-Access-Name`     | The `name` from the token, percent-encoded. Absent when it has none |
| `Void-Access-Project`  | The ID of the project Void verified the token for                   |
| `Void-Access-Audience` | The AUD tag of the Void-managed application that verified it        |

## Headers Void Sends

| Header             | Where                                           | Meaning                                                                                                                       |
| ------------------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `X-Void-Routing`   | Responses from the dev server                   | The routing rule that matched. See [Debugging with `X-Void-Routing`](../guide/edge/rewrites.md#debugging-with-x-void-routing) |
| `X-Void-Event`     | [Security webhooks](./cli/platform-security.md) | The event, such as `security.findings`                                                                                        |
| `X-Void-Delivery`  | Security webhooks                               | The same value on every retry of one delivery                                                                                 |
| `X-Void-Signature` | Security webhooks                               | `t=<seconds>,v1=<hex>`, an HMAC-SHA256 over `<t>.<body>` with the webhook's signing secret                                    |

## Pages Navigation Headers

During a client navigation, Void's Pages client asks for page data with `X-VoidPages` and `X-VoidPages-Version`, and the server answers with JSON instead of HTML. Those responses list both headers in `Vary`.

If you put a CDN or another cache in front of an app deployed directly to Cloudflare, make it vary on `X-VoidPages` and `X-VoidPages-Version`. Otherwise it can serve page JSON to a browser that asked for the HTML page. A Void platform already handles this.

## Headers That Carry a Secret

These headers carry a secret under their current names. Void checks the value, then deletes the header before your app's middleware runs. Keep the secret out of logs and client code.

| Header               | Secret                                                                                             | Sent to                                                                                                                                                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `x-void-internal`    | Your `CRON_SECRET`                                                                                 | A POST to `/__void/scheduled` that [triggers a job](../guide/jobs.md#deployment-behavior) on a direct Cloudflare deployment                                                                                                                      |
| `x-void-dev-trigger` | The dev server's token, stored in `.void/dev-trigger-token` and included in the commands it prints | The dev server, to trigger [jobs](../guide/jobs.md#local-development) and [queue consumers](../guide/queues.md#local-development) or open the [local email inbox](../guide/email/sending.md#local-development). Requests without it return `401` |

## Headers You Send to Void

| Header                          | Meaning                                                                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `X-Void-Deploy-Idempotency-Key` | Retries of one deployment. [Connected apps](../guide/platform/administration/connected-apps.md) set it to the `approval_id` |

## Standard Headers

| Header                    | What Void does with it                                                                                                                                                                               |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Purpose`                 | Void's client sends `prefetch` when it prefetches page data. [`c.isPrefetch()`](../guide/pages-routing/loaders.md#client-navigations-and-prefetches) reads it, and the response adds `Vary: Purpose` |
| `Cf-Access-Jwt-Assertion` | Cloudflare Access's token. Void verifies its signature and audience wherever it reads it. Requests with it [bypass the ISR cache](../guide/edge/revalidation.md#cache-bypass)                        |
| `x-revalidate`            | A response header your app sets to change how long [ISR](../guide/edge/revalidation.md) caches the response                                                                                          |
