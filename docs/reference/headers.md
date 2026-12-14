---
description: 'The HTTP headers Void sets and reads, what each prefix says about who may send it, and which headers Void removes.'
---

# HTTP Headers

Void sets and reads a few HTTP headers of its own. Your app reads its own headers as usual, with `c.req.header()` or `request.headers`. Nothing on this page changes that.

## Trust Levels

The prefix of a Void header says who may send it and what Void does with it:

| Prefix         | Who may send it                                       | What Void does                                                                   |
| -------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| `Void-`        | Only Void, after it checks the fact the header states | Deletes every copy a client sends before your code runs                          |
| `X-Void-Auth-` | A caller holding the matching secret                  | Verifies the secret before it acts on the request, and deletes client copies     |
| `X-Void-`      | Anyone, including Void's own browser code and its CLI | Passes it through unchanged. Void treats it as input, never as proof of anything |

Headers Void didn't name, such as `Purpose`, keep their names and are listed under [Standard Headers](#standard-headers).

### Where Void Deletes Them

- **On a Void platform**, dispatch deletes every `Void-*` and `X-Void-Auth-*` header a client sends, then adds the ones it verified. It also deletes every `Void-*` header your app's response carries before the response leaves the platform.
- **Anywhere else** (Cloudflare without a Void platform, Node, Bun, Deno, the dev server and build-time prerendering), your Void app deletes the client's `Void-*` and `X-Void-Auth-*` headers itself before your code runs.

A framework app, such as Astro or TanStack Start, deployed to Cloudflare without a Void platform receives these headers unchanged. Void doesn't own its request entry, so don't trust a `Void-*` header there.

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
