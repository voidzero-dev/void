---
description: 'Limit how often each user can call a route with a Cloudflare rate limiter, on Cloudflare or a Void platform.'
---

# Rate Limiting

Limit how often someone can call a route, so one person can't use up a costly feature. This example lets each signed-in user summarize 10 documents a minute. It uses Cloudflare's [rate limiter](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) and works the same on your own Cloudflare account and on a Void platform.

## Add a limiter {#setup}

Declare it in `void.config.ts`:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    ratelimits: [
      {
        name: 'SUMMARIZE_LIMITER',
        namespace_id: '1001',
        simple: { limit: 10, period: 60 },
      },
    ],
  },
});
```

`namespace_id` is a whole number you choose, as a string. `period` is `10` or `60` seconds. Run `void prepare` or start the dev server to generate the type for `c.env.SUMMARIZE_LIMITER`.

## Check it in a route {#check}

Call `limit()` before the work you want to protect:

```ts
// routes/api/summarize.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const POST = defineHandler(async (c) => {
  const user = requireAuth(c);
  const { success } = await c.env.SUMMARIZE_LIMITER.limit({ key: user.id });
  if (!success) {
    return c.json({ error: 'Try again in a minute.' }, 429);
  }
  // …summarize the document
  return { ok: true };
});
```

To check it, start the dev server and send the request 11 times. The last one returns `429`. The dev server starts a new count when the minute on the clock changes, so send them all within the same minute. A deployed app can let a few more through before it refuses, as [How exact it is](#accuracy) explains.

Each `key` has its own count. Use the ID of a user, team or API key. Avoid IP addresses, because many people can share one.

## Use several limits {#several}

Give each limit its own `namespace_id`. Limiters with the same ID and key add to the same count, even under different names.

```ts
ratelimits: [
  { name: 'SUMMARIZE_LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } },
  { name: 'UPLOAD_LIMITER', namespace_id: '1002', simple: { limit: 3, period: 10 } },
],
```

Changing an ID starts its counts again. Deploying, rolling back or renaming the binding doesn't.

## How exact it is {#accuracy}

Cloudflare counts in each of its locations and updates the count in the background. A quick burst can pass the limit by a few requests, and someone whose requests reach two locations gets a separate count in each. Add `scope: 'global'` to a limiter to count across all locations.

Don't use a rate limiter for billing or for anything that must never go over. Keep that count in a [Durable Object](./durable-state.md) or your [database](./database.md).

## Void platform {#void-platform}

Rate limiters work on every Void platform that has been upgraded to a release that supports them. There's nothing to turn on. Deploys to an older platform stop before building.

Your `namespace_id` is private to your project. Two projects that both choose `1001` don't affect each other, so they also can't share a limit on purpose. All deployments of one project share its counts. A [private preview](./platform/administration/connected-apps.md#private-previews) is a project of its own, so it has separate counts. On your own Cloudflare account, every Worker that uses `1001` shares its counts.
