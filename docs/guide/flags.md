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

Now suppose you want to try three columns in the new checkout and hide the product images. Put both settings in a single layout flag so you can roll them out together.

```ts
import { defineFlags } from 'void/flags';

export const flags = defineFlags({
  'new-checkout': false,
  layout: { columns: 2, showImages: true },
});
```

In the checkout loader, pass the same shopper ID when you read the layout. TypeScript gets the types of `columns` and `showImages` from the fallback.

```ts
const { columns, showImages } = await flags.getValue('layout', { targetingKey: shopper.id });
```

If a shopper sees an unexpected layout, call `flags.getDetails('layout', { targetingKey: shopper.id })`. It returns the value and any available variant, reason, metadata, or error details. A missing flag or a mismatched value type uses the fallback.

Flags also accept strings, finite numbers, booleans, and arrays. For an object flag, use the same shape in every variation.

## Roll out the checkout

Your Void platform must support feature flags. Platforms created with `void platform install` have them disabled, and [`void platform status`](/reference/cli/platform#platform-features) shows it. On a platform without flag support, importing `void/flags` stops a source deploy before the build. If the whole site is prerendered, you can still build locally and publish it with `void deploy --platform void --dir dist/client`.

On a platform with flags enabled, deploy to set up your project’s flags. Then create `new-checkout` with the existing checkout as its live default.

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

To try a three-column checkout without product images, set the layout flag to a JSON object.

```sh
void flags set layout '{"columns":3,"showImages":false}'
```

Plain text such as `dark` sets a string. For text that looks like a JSON value, include the double quotes, as in `void flags set release-label '"42"'`.

When the flag already has the value, Void selects that variation. To try a value the flag doesn't have yet, such as four columns, add the variation in the Flagship dashboard or pass `--replace-definition`.

```sh
void flags set layout '{"columns":4,"showImages":false}' --replace-definition
```

The option replaces the whole flag when it adds a variation, so an edit made at the same time in the dashboard or by another deploy job can be lost. [`void flags set`](../reference/cli/flags.md#add-a-value)

## Try it locally

Open the checkout locally without a `FLAGS` binding and you'll see the original checkout. Both dev and prerendering use the fallback you declared in `defineFlags`. A prerendered checkout keeps that choice until the next build. Serve the page on demand to give each shopper their own rollout decision.

To see which checkout your linked project's rules would give you, sign in, link the project, and start the dev server in remote mode.

```sh
VOID_REMOTE=1 vite dev
```

You can also set `remote: true` in `void.config.ts`. Void uses a native `FLAGS` binding first when available. Otherwise it asks the linked platform, or uses the fallback if that platform doesn't support flags. [Remote development](./remote-dev.md)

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
