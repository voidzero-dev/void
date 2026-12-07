# Feature Flags

Use `void/flags` in server code to read Boolean flags from Cloudflare Flagship. Declare each flag with the value your app should use when evaluation falls back.

```ts
import { defineFlags } from 'void/flags';

export const flags = defineFlags({
  'new-checkout': false,
});
```

Call `getBoolean` from a route or server handler. You can pass JSON attributes for targeting rules.

```ts
const enabled = await flags.getBoolean('new-checkout', { plan: 'pro' });
```

Keys can contain 1–64 letters, digits, underscores, or hyphens. Each call uses a key declared in its flag map and returns a `Promise<boolean>`.

## Deploy and set a flag

On a Void platform with Flagship enabled, `void deploy` provisions the project's Flagship app when your Worker imports `void/flags`. The project needs a Worker deployment before you can set its flags.

On a Void platform without Flagship, `void deploy` stops before building an app that imports `void/flags`, including a fully prerendered site. To publish only the static site, build it locally and run `void deploy --platform void --dir dist/client`.

For `void deploy --platform cloudflare`, [create a Flagship app in the deployment account](https://developers.cloudflare.com/flagship/get-started/) and add its ID to `void.config.ts`.

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    flagship: [{ binding: 'FLAGS', app_id: 'your-app-id' }],
  },
});
```

Grant the deploy token Flagship Read or Flagship App Read. To set flags with that token, grant Flagship Write or Flagship App Write. [Flagship token permissions](https://developers.cloudflare.com/flagship/api-tokens/)

Run this in the project directory to set the default on the saved deployment destination.

```bash
void flags set new-checkout true
```

The first set creates a Boolean flag. Later updates keep existing targeting rules, which can still select a different value.

## Development and prerendering

When no Flagship binding is available, reads use the defaults declared in `defineFlags`. This applies to prerendering and to local preview without a native binding.

A linked, signed-in Void project can use `remote: true` or `VOID_REMOTE=1` with the native Void dev server to read flags from its managed app. If the platform does not support Flagship, reads use the declared defaults. An available native `FLAGS` binding takes precedence. For a direct Cloudflare project, `remote: true` on the `cloudflare.flagship` entry uses the configured Cloudflare app.
