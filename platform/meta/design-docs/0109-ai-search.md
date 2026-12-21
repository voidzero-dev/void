---
title: AI Search with a namespace per project
status: implemented
created: 2026-12-19
---

# AI Search with a namespace per project

Background: [persistent resource names](./0087-persistent-resource-names.md),
[installation plans](./0090-installation-plans.md), [app test harness](./0100-app-test-harness.md).
Usage is in the [AI Search guide](../../../docs/guide/ai-search.md).

## Decision

Each project that binds `cloudflare.ai_search_namespaces` gets its own AI Search namespace, bound
directly to its Worker. Cloudflare keeps the projects apart: a binding reaches one namespace, fixed
at upload, and the manifest carries only the binding's name.

- The namespace is named after the project (`proj-a1b2c3d4e5f6`), not the binding. Renaming the
  binding keeps the indexes, and a project can't take several of the account's 100 namespaces.
  A platform deploy refuses a second entry.
- The API creates the namespace during the deploy, because Cloudflare refuses to upload a Worker
  that binds a missing one. Apps create indexes at run time, so the platform doesn't track them.
- Project deletion queues an `ai-search-namespace` job. It deletes indexes in bounded steps, then
  the namespace, which Cloudflare refuses to delete while it holds one.
- The feature is off by default, and an older runtime refuses manifest version 12.

## What it costs

- **At most 100 projects.** An account has 100 namespaces on every plan. The deploy that hits the
  limit says so.
- **No plan limits or metering.** Calls go straight to Cloudflare, so nothing can count or refuse
  them. A busy project spends the platform account's allowance, then its money.
- **A project can use any AI Gateway in the account.** `create()` takes a gateway ID, and
  `chatCompletions()` and query rewriting then run models through it, with any provider keys stored
  there. Those calls aren't tagged with the project, so they skip its AI limit, and they work even
  when the platform has AI off. The binding has no setting that prevents it. Accepted: the native
  binding is worth more than closing this, and the credentials page warns operators.
- **A project can publish its own index.** `create()` and `update()` accept a public endpoint. It
  exposes only that project's index, but its address keeps working after a transfer.
- **The account must have no AI Search service token.** `create({ type: 'r2', source })` reads any
  bucket in the account through that token, and the binding can't be limited to built-in storage.
  Without a token Cloudflare refuses the call. Turning the feature on checks for one. Nothing
  stops an administrator from adding one later, so the credentials page warns about it.

## Rejected: one shared namespace behind the proxy

The proxy would hold one binding and put the project ID in front of every index name, as `Images`
does for its binding. That removes the 100-project cap, allows monthly limits, and can refuse
bucket sources. It also makes Void's code the thing that keeps projects apart, across every
method Cloudflare adds. The cap is acceptable for now. A platform
that nears it would need the shared design, and projects would have to index their content again:
Cloudflare can move an instance between namespaces but not rename it.

Also rejected:

- **One index for all projects with a project filter.** One missing filter would show a project's
  content to another.
- **A Void search API.** It would hide Cloudflare's options and need updating with each. Filters
  pass through untouched.

## Local index

Cloudflare has no local simulator, and its dev tools always connect the binding to the account.
`void dev` and `void/testing` bind a Worker with a SQLite Durable Object instead. It implements what
permission tests depend on: items, replacement, deletion, filters and keyword search. Vector search
throws, because invented similarity would pass tests that fail in production.

It copies Cloudflare's failures, with one exception. Above 40 `$in` values a hybrid search on
Cloudflare drops its keyword matches and reports nothing. The local index throws.

## Measured behavior

Measured against the deployed service on 2026-12-19 with made-up text, through the Worker binding
unless noted. One account, one day: treat the times as an order of magnitude.

| What                                                       | Result                                                                                                                                                                                                                                               |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Binding on a Worker in a dispatch namespace                | Accepted. Two Workers bound to two namespaces could not list, open or search each other's instances, by name or by path                                                                                                                              |
| `create({ type: 'r2' })` without a service token           | Refused: `ai_search_instance_invalid_token`                                                                                                                                                                                                          |
| Right after `create()`                                     | `ai_search_not_found` for up to about a second, after a create that takes about 5                                                                                                                                                                    |
| New item found (30 items)                                  | Keyword 24 s median, 28 s at most. Vector 117 to 133 s                                                                                                                                                                                               |
| Old metadata stops matching after a replacement (10 items) | Keyword 22 s median, 23 s at most. Vector 86 s median, 138 s at most                                                                                                                                                                                 |
| Deleted item stops matching (10 items)                     | Keyword 3 s, vector 17 s. The item, its text and its chunks are unreadable at once                                                                                                                                                                   |
| Filters during 1,212 writes and 132 deletes in 7 minutes   | 2,833 searches in all three modes returned about 48,000 hits, none outside the filter                                                                                                                                                                |
| `$in` with 41 values                                       | Keyword refuses it. Hybrid returns vector matches only, without an error, even with `return_on_failure: false` (REST API)                                                                                                                            |
| `create({ ai_gateway_id })`                                | Accepts any name, even one that doesn't exist. `chatCompletions()` then ran a Workers AI model through that gateway and appeared in its logs. A request for an OpenAI model reached the gateway too, and failed only because it held no provider key |
| `create({ namespace })` with another namespace             | Ignored: the index is created in the binding's own namespace                                                                                                                                                                                         |
| `create({ public_endpoint_params })`                       | Accepted: a project can give its own index a public search address                                                                                                                                                                                   |
| `{ field: undefined }` or `null`                           | Cloudflare drops an undefined condition in every mode, and a null one in keyword and hybrid search, so everything matches                                                                                                                            |
| `{ $in: [] }`                                              | Matches nothing in every mode                                                                                                                                                                                                                        |
| Filter values over 64 bytes                                | Refused. A stored longer value matches a filter for its first 64 bytes in vector search                                                                                                                                                              |
| `total_count` of an item list                              | Follows `search`, which is how `deleteSearchItems()` knows it saw every item                                                                                                                                                                         |
| Equality with a number, `{ seq: 5 }`                       | Vector finds the item, keyword finds nothing and reports nothing. `{ seq: '5' }` works in both                                                                                                                                                       |
| Adding to one index                                        | About 9 items a second, then `You are being rate limited.` Four indexes at once took about 20 a second between them                                                                                                                                  |
| Listing while items finish indexing                        | The order changes, so paging can skip an item                                                                                                                                                                                                        |
| Search with 40 `$in` values, one index of 10,300 items     | Keyword 714 ms median, 1,014 ms at p95. Vector 825 and 1,350. Hybrid 673 and 982                                                                                                                                                                     |
| The same across ten indexes, 103,000 items together        | Keyword 2,762 ms median, 3,376 ms at p95. Vector 1,895 and 2,527. Hybrid 1,608 and 1,862. Ten indexes of 1,500 items took 1,292, 2,313 and 1,608 ms                                                                                                  |
| New item found in an index of 10,300 items (15 items)      | Keyword 24 s median, vector 98 s                                                                                                                                                                                                                     |
| Adding 85,000 items to ten indexes                         | 28 minutes to add, then about 38 more until all were indexed                                                                                                                                                                                         |
| Worker with compatibility date 2026-03-24, Void's default  | Created, filled and searched an index. Cloudflare documents 2026-03-27                                                                                                                                                                               |
| AI Gateway logs after the tests                            | No entry for any upload or search                                                                                                                                                                                                                    |
| Metadata values that aren't strings                        | Refused, although the types allow them                                                                                                                                                                                                               |
