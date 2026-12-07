# Feature Flags

Say you're rolling out a new checkout. You want half of your signed-in shoppers to try it, and you want each shopper to see the same checkout when they come back.

Start by giving the checkout a flag. The value you declare here is the fallback. With `false`, shoppers see the existing checkout before you've even created the flag in Cloudflare Flagship.

```ts
// src/flags.ts
import { defineFlags } from 'void/flags';

export const flags = defineFlags({ 'new-checkout': false });
```

Read the flag in your checkout's server loader. Pass the shopper's ID so Flagship can keep them in the same group, and their country if you want to roll out by region.

```ts
// pages/checkout.server.ts
import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';
import { flags } from '../src/flags.ts';

export const loader = defineHandler(async (c) => {
  const shopper = requireAuth(c, { throwRedirect: '/login' });
  const showNewCheckout = await flags.getBoolean('new-checkout', {
    targetingKey: shopper.id,
    country: c.req.header('CF-IPCountry') ?? 'XX',
  });

  return { showNewCheckout };
});
```

Use `showNewCheckout` in the page to render either checkout. Both versions ship together. The server chooses one each time it loads the page.

## Roll out the checkout

On a Void platform with Flagship enabled, deploy the Worker once so Void can create the project's Flagship app. Then create the flag with the existing checkout as the default. Run both commands from your project directory.

```sh
void deploy
void flags set new-checkout false
```

In the Cloudflare dashboard, open `new-checkout` in your project's Flagship app. If your team manages Cloudflare for you, ask a platform admin to set the rule. Here are two ways to roll out the checkout.

- **Half of your shoppers.** Add a rule that serves `on` with a 50% rollout and uses `targetingKey` for bucketing. A shopper who comes back tomorrow stays in the same group. [Percentage rollouts](https://developers.cloudflare.com/flagship/targeting/percentage-rollouts/)
- **Everyone shopping from the EU.** Add a rule that serves `on` when `country` is in the list of EU member country codes. Shoppers elsewhere keep the existing checkout. [Targeting rules](https://developers.cloudflare.com/flagship/targeting/)

When you're ready to make the new checkout the default, run this from the same project.

```sh
void flags set new-checkout true
```

This changes the live default without a redeploy. Existing rules still apply, so a rule that serves `off` will keep those shoppers on the old checkout.

## Try it locally

Without a Flagship binding, local development and prerendering use the fallback from `defineFlags`. A prerendered checkout keeps the value it was built with. Use a server-rendered page for a per-shopper rollout.

To try your deployed rules locally, sign in and link the project, then run `VOID_REMOTE=1 vite dev` or set `remote: true` in `void.config.ts`. An available native `FLAGS` binding takes precedence. If the linked Void platform doesn't support Flagship, local development uses the fallback. [Remote development](./remote-dev.md)

If you deploy to a Void platform without Flagship, a source deploy stops before the build when your app imports `void/flags`. For a fully prerendered site, build locally and publish the static output with `void deploy --platform void --dir dist/client`.

## Deploy directly to Cloudflare

If you use `void deploy --platform cloudflare`, create a Flagship app in your Cloudflare account and add its ID to `void.config.ts`. [Create a Flagship app](https://developers.cloudflare.com/flagship/get-started/)

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    flagship: [{ binding: 'FLAGS', app_id: 'your-app-id' }],
  },
});
```

Grant your deploy token Flagship Read or Flagship App Read. To run `void flags set` with the same token, also grant Flagship Write or Flagship App Write. To use that app during local development, add `remote: true` to the `FLAGS` entry. [Flagship token permissions](https://developers.cloudflare.com/flagship/api-tokens/)
