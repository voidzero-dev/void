# Feature Flags

Say you're rolling out a new checkout. You want half of your signed-in shoppers to try it, and you want each shopper to see the same checkout when they come back.

Give the new checkout a flag with a fallback of `false`. Shoppers will see the existing checkout until you turn the flag on for them.

```ts
// src/flags.ts
import { defineFlags } from 'void/flags';

export const flags = defineFlags({ 'new-checkout': false });
```

Read the flag in your checkout's server loader. Pass the shopper's ID to keep them in the same rollout group. Include their country if you want to roll out by region.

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

## Read a typed flag

Declare a fallback for each key. `getValue` infers the return type from that fallback. Flags can contain booleans, strings, finite numbers, JSON objects, or arrays. Use the same object shape across variations.

```ts
import { defineFlags } from 'void/flags';

const flags = defineFlags({
  theme: 'light',
  retries: 3,
  layout: { columns: 2, showImages: true },
  sections: ['home', 'search'],
});

const theme = await flags.getValue('theme');
const {
  value: layout,
  variant,
  reason,
  errorCode,
} = await flags.getDetails('layout', {
  targetingKey: 'shopper-123',
});
```

`getDetails` includes the evaluated value and any variant, reason, metadata, or error information the provider supplies. A missing flag or a type mismatch uses the declared fallback. `getBoolean` remains available for boolean flags.

## Roll out the checkout

On a Void platform with feature flags enabled, deploying the Worker sets up feature flags for your project. Then run `void flags set` in the same directory to create the flag with the existing checkout as its live default.

```sh
void deploy
void flags set new-checkout false
```

To choose who gets the new checkout, open your project's **Flagship** app in the Cloudflare dashboard and select `new-checkout`. If your team manages Cloudflare for you, ask a platform admin to set the rule. Here are two ways to roll out the checkout.

- **Half of your shoppers.** Add a rule that serves `on` with a 50% rollout and uses `targetingKey` for bucketing. A shopper who comes back tomorrow stays in the same group. [Percentage rollouts](https://developers.cloudflare.com/flagship/targeting/percentage-rollouts/)
- **Everyone shopping from the EU.** Add a rule that serves `on` when `country` is in the list of EU member country codes. Shoppers elsewhere keep the existing checkout. [Targeting rules](https://developers.cloudflare.com/flagship/targeting/)

When you're ready to make the new checkout the default, run this from the same project.

```sh
void flags set new-checkout true
```

This changes the live default without a redeploy. Existing rules still apply, so a rule that serves `off` will keep those shoppers on the old checkout.

Use a plain string or a JSON value to set other flag types. To store text that looks like a number or boolean, pass a JSON string including the double quotes.

```sh
void flags set theme dark
void flags set retries 5
void flags set layout '{"columns":3,"showImages":false}'
void flags set sections '["home","offers"]'
void flags set release-label '"42"'
```

For an existing flag, `void flags set` selects a variation that already contains the requested value. To add a value, create the variation in the Flagship dashboard or pass `--replace-definition`.

```sh
void flags set theme midnight --replace-definition
```

When it adds a variation, this option replaces the full flag definition. An edit made in the dashboard or by another deploy job at the same time can be lost.

## Try it locally

Local development and prerendering use the fallback from `defineFlags` when the `FLAGS` binding is unavailable. A prerendered checkout keeps the value it was built with. Use a server-rendered page for a per-shopper rollout.

To try your deployed rules locally, sign in and link the project, then run `VOID_REMOTE=1 vite dev` or set `remote: true` in `void.config.ts`. An available native `FLAGS` binding takes precedence. If the linked Void platform doesn't support feature flags, local development uses the fallback. [Remote development](./remote-dev.md)

If you deploy to a Void platform without feature flags, a source deploy stops before the build when your app imports `void/flags`. For a fully prerendered site, build locally and publish the static output with `void deploy --platform void --dir dist/client`.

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
