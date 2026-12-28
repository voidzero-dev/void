---
description: 'Send a strict, nonce-based Content Security Policy from every page Void renders.'
outline: deep
---

# Content Security Policy

A Content Security Policy tells the browser which scripts and styles your pages may run. If someone gets markup into a page, through a comment or a profile field your sanitizer missed, the browser refuses the scripts and styles it adds. To turn on a strict policy for every page, set `csp` in `void.config.ts`:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  csp: { reportOnly: true },
});
```

Void now makes a nonce for each page request and adds it to the inline scripts and styles it renders, and to those React, Vue, Svelte and Solid render. Start in report-only mode: the browser blocks nothing and reports what it would have blocked. Run `void dev`, click through your app, and read the reports in the terminal.

## The default policy

`csp: true`, or an object without `directives`, sends this policy. It stops injected markup from running scripts or loading styles, and a fresh Void app in any of the four frameworks renders under it with no violations.

| Directive         | Sources                                        | Why                                                                                                                                                                                                                                                                              |
| ----------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default-src`     | `'self'`                                       | Anything not listed below loads only from the app.                                                                                                                                                                                                                               |
| `script-src`      | `'self' 'nonce-…' 'strict-dynamic' 'sha256-…'` | Only tags carrying this response's nonce run. `'strict-dynamic'` lets a trusted script load others, such as Vite's dynamic imports or a third-party loader, so you rarely list script hosts. The hash is the Markdown copy button's, added only when the app has Markdown pages. |
| `style-src`       | `'self' 'nonce-…'`                             | The app's CSS files load, and an inline `<style>` needs the nonce.                                                                                                                                                                                                               |
| `style-src-attr`  | `'unsafe-inline'`                              | A nonce can't cover `style=""` attributes, which Markdown code colors, React `style` props and UI kits use. An attribute holds declarations, not selectors, and what it loads is still held to `img-src` and `font-src`.                                                         |
| `img-src`         | `'self' data: blob:`                           | Markdown images, inline SVG icons, and previews of an upload before it's sent.                                                                                                                                                                                                   |
| `font-src`        | `'self'`                                       | Fonts from the app.                                                                                                                                                                                                                                                              |
| `connect-src`     | `'self'`                                       | Page data, actions, prefetching, `void/ws` and server-sent events are same-origin. `'self'` covers `ws:` and `wss:` on the page's host.                                                                                                                                          |
| `object-src`      | `'none'`                                       | No plugins.                                                                                                                                                                                                                                                                      |
| `base-uri`        | `'none'`                                       | An injected `<base>` can't redirect relative script URLs.                                                                                                                                                                                                                        |
| `frame-ancestors` | `'self'`                                       | Other sites can't frame the app, but the app can still frame its own pages. Set `["'none'"]` to forbid that too.                                                                                                                                                                 |
| `report-uri`      | `/_void/csp-report`                            | The built-in [report endpoint](#read-reports). Left out with `report: false`.                                                                                                                                                                                                    |

There is no `'unsafe-inline'` for scripts or styles, no `'unsafe-eval'` and no `blob:` scripts. `form-action` is left unset, because social sign-in redirects off-site after a form post.

`void dev` also allows the Vite dev server's HMR socket (`ws://localhost:*`) and its reconnect worker (`worker-src blob:`). They never reach a build.

## Allow a host

Each report names the directive to change. To allow GitHub avatars, add the host to `imgSrc`, keeping `'self'`: a directive you list replaces the default one. A directive set to `undefined` keeps the default.

```ts
// void.config.ts
csp: {
  reportOnly: true,
  directives: {
    imgSrc: ["'self'", 'data:', 'blob:', 'https://avatars.githubusercontent.com'],
  },
},
```

Directives use the camelCase names and quoting of Hono's [`secureHeaders`](https://hono.dev/docs/middleware/builtin/secure-headers), so a policy written for Hono moves over unchanged. Unknown directives, such as `requireTrustedTypesFor`, pass through. Void only adds three things: the nonce in `script-src` and `style-src`, the Markdown copy button's hash, and the dev server's sources in `void dev`. A source with whitespace, `;` or `,`, or Hono's `NONCE`, fails the build.

## Enforce the policy

When a deployed app's logs have stopped showing new reports, remove `reportOnly` to enforce the policy.

To enforce part of a policy while you trial the rest, add the enforced part as a [header rule](../edge/headers.md). Browsers apply every policy a response carries:

```ts
// void.config.ts
csp: { reportOnly: true },
routing: {
  headers: {
    '/*': ["Content-Security-Policy: frame-ancestors 'none'; frame-src 'none'"],
  },
},
```

Only HTML responses get the policy. JSON, page data, assets and the report endpoint don't. Void appends its header, so a policy from `routing.headers` or your middleware stays.

## Read reports

Browsers send reports to `POST /_void/csp-report`. Void handles it before your middleware, so a signed-out page's reports still arrive, and always answers `204`. Each report becomes one log line with the directive, the blocked origin (or `inline`, `eval`, or just the scheme for `data:`, `blob:` and extensions) and the route pattern. It never logs the page URL or the full blocked URL, which can name a person.

In `void dev`, reports print in the terminal with what to change:

```
CSP would block style-src-elem https://fonts.googleapis.com on /users/[id]
  → add it to csp.directives.styleSrc in void.config.ts
```

Deployed, they're warnings in your logs:

```
CSP report (report-only): style-src-elem blocked https://fonts.googleapis.com on /users/[id]
CSP reports: 112 more in the last minute, not logged (limit 50/min)
```

| Where you deploy   | Where reports appear                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Cloudflare         | Workers Logs and `wrangler tail`                                                                                     |
| Void platform      | `void project logs --filter "CSP report"`, with [full runtime logs](../platform/installation/cli.md#runtime-logs) on |
| Node.js, Bun, Deno | The server's output                                                                                                  |

Each violation is logged once a minute per directive, origin and route, and at most 50 lines a minute per isolate, then one summary line. Bodies over 16 KB, and reports past 20 in one batch, are dropped. The limits are kept in memory, so the endpoint needs no binding and runs on Workers Free.

To send reports to your own collector instead, set `report` to its path or URL. `report: false` sends none.

## Change it for a section

Middleware reads this request's policy with `c.get('csp')`: the config with the default policy filled in. `c.set('csp', …)` replaces it, and `false` sends no policy for that request. This lets one partner frame `/embed/*`:

```ts
// middleware/01.csp-embed.ts
import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  const csp = c.get('csp');
  if (csp && c.req.path.startsWith('/embed/')) {
    c.set('csp', {
      ...csp,
      directives: { ...csp.directives, frameAncestors: ['https://partner.example'] },
    });
  }
  await next();
});
```

When a [rewrite](../edge/rewrites.md) serves `/new` at `/old`, the browser gets the policy your middleware sets for `/new`. If that is `false`, the page has no policy at `/old` either, unless middleware for `/old` sends a copy of the page, such as `c.html(await response.text())`.

Middleware can also add sources read at request time, such as embed domains from your settings. A source with whitespace, `;` or `,` is dropped with a warning, so a stored value can't end the directive and start another:

```ts
// middleware/02.csp-frames.ts
import { defineMiddleware } from 'void';
import { embedDomains } from '../src/settings.server';

export default defineMiddleware(async (c, next) => {
  const csp = c.get('csp');
  if (csp) {
    const frameSrc = (await embedDomains()).map((domain) => `https://${domain}`);
    c.set('csp', { ...csp, directives: { ...csp.directives, frameSrc } });
  }
  await next();
});
```

To send a policy on only one section, set `csp` in the config and set `false` for every other path.

## Inline styles and scripts {#use-nonce}

Void's own tags get the nonce automatically. A `<style>` or `<script>` your component renders needs it too, or the policy blocks it. Read it with `useNonce()`. Here an avatar draws a ring in the user's color:

::: code-group

```tsx [React]
// components/AvatarRing.tsx
import { useNonce } from '@void/react';

export function AvatarRing({ id, color }: { id: string; color: string }) {
  const nonce = useNonce();
  return (
    <>
      <style href={`ring-${id}`} precedence="avatar" nonce={nonce}>
        {`.ring-${id} { box-shadow: 0 0 0 3px ${color}; }`}
      </style>
      <img className={`ring-${id}`} src={`/avatars/${id}.png`} alt="" />
    </>
  );
}
```

```vue [Vue]
<!-- components/AvatarRing.vue -->
<script setup lang="ts">
import { useNonce } from '@void/vue';
import { computed } from 'vue';

const { id, color } = defineProps<{ id: string; color: string }>();
const nonce = useNonce();
const css = computed(() => `.ring-${id} { box-shadow: 0 0 0 3px ${color}; }`);
</script>

<template>
  <!-- templates can't hold a literal <style>, and text children are escaped -->
  <component is="style" :nonce="nonce" :innerHTML="css" />
  <img :class="`ring-${id}`" :src="`/avatars/${id}.png`" alt="" />
</template>
```

```svelte [Svelte]
<!-- components/AvatarRing.svelte -->
<script lang="ts">
  import { useNonce } from '@void/svelte';

  let { id, color }: { id: string; color: string } = $props();
  const nonce = useNonce();
  // Without a policy there is no nonce, so leave the attribute out.
  const nonceAttr = nonce ? ` nonce="${nonce}"` : '';
</script>

<!-- a top-level <style> becomes component CSS, and text children are escaped -->
{@html `<style${nonceAttr}>.ring-${id} { box-shadow: 0 0 0 3px ${color}; }</style>`}
<img class="ring-{id}" src="/avatars/{id}.png" alt="" />
```

```tsx [Solid]
// components/AvatarRing.tsx
import { useNonce } from '@void/solid';

export function AvatarRing(props: { id: string; color: string }) {
  const nonce = useNonce();
  return (
    <>
      <style nonce={nonce}>{`.ring-${props.id} { box-shadow: 0 0 0 3px ${props.color}; }`}</style>
      <img class={`ring-${props.id}`} src={`/avatars/${props.id}.png`} alt="" />
    </>
  );
}
```

:::

Each pattern writes the CSS as is, so selectors with `>` and nesting with `&` work. Vue and Svelte escape text children, which would break them, hence `:innerHTML` and `{@html}`. Since nothing is escaped, check values that come from users before they reach the CSS: a `color` containing `</style>` would end the tag early. In Svelte that also happens in the browser, each time `{@html}` renders the tag again with a new value.

`useNonce()` returns the same value on the server and in the browser, so the tag hydrates without a mismatch, and a style the component adds later in the browser is allowed too. One page load has one nonce: client navigation keeps the page's policy, so the nonce stays valid until the next full load. Without a policy, `useNonce()` returns `undefined` and the attribute is left out. Call it while the component renders: in its body, `setup`, or initialization.

In React, a `<style>` with `precedence` must carry the nonce: React hoists it into the head and drops a style whose nonce doesn't match the page's. React stamps a nonce on the styles it hoists from React 19.2 on. React 19.0 and 19.1 hoist them without one, so the policy blocks them: on those versions, leave out `precedence` or move the CSS into a stylesheet file.

Don't set `nonce` on `head.script` entries yourself: Void adds it, and leaves it out of the page data sent to the browser.

## Libraries that inject styles

CSS-in-JS libraries and UI kits that add `<style>` tags at runtime take the same value:

```tsx
const nonce = useNonce();

// Mantine
<MantineProvider getStyleNonce={() => nonce} />;
// Emotion
const cache = createCache({ key: 'css', nonce });
// styled-components
<StyleSheetManager nonce={nonce}>…</StyleSheetManager>;
```

## Third-party scripts

A script loaded through `head.script` with `src`, such as analytics or a chat widget, gets the nonce, and `'strict-dynamic'` trusts the scripts it loads. Its beacons and images still need their hosts in `connectSrc` and `imgSrc`; the reports name them. A `<script>` in a component takes `nonce={useNonce()}`.

A stylesheet or font on another host, from `head.link` or `useHead()`, needs its host in `styleSrc` or `fontSrc`.

## Cached and static pages {#cached-and-static-pages}

A nonce changes on every request, so it can't be cached. Pages with [`revalidate`](../edge/revalidation.md) or [edge prerendering](../edge/prerendering.md), including Markdown pages, render on every request under a policy, and `void build` lists them.

A page can still be cached when middleware calls `c.set('csp', false)` before `next()`. Turning it off later, or in a loader or handler, is too late. Only responses without a nonce in their policy use the cached page. If your middleware turns `csp` off and then adds its own policy with a nonce, Void serves the request again to render the page, so your middleware runs twice. To avoid that, keep `csp` on and change its policy with `c.set('csp', { ...csp, … })`, as in the [example for a section](#change-it-for-a-section).

HTML served from assets, such as `output: 'static'` builds and `public/*.html`, has no nonce, so it gets no policy from `csp`, even when the request passes through the Worker. Send one with a [header rule](../edge/headers.md) that lists hashes if you need it.

For a missing path, `pages/_not-found` and Void's default page get the request's nonce. Your own `public/404.html` has none, so its scripts don't run under the policy.

## Use Hono's secureHeaders instead {#use-hono-s-secureheaders-instead}

`csp` covers what most apps need. To build the header yourself, leave `csp` unset and use Hono's `secureHeaders` middleware. List its `NONCE` in `scriptSrc` and `styleSrc`, and Void adds the request's nonce to the inline scripts and styles it renders, and `useNonce()` returns it.

```ts
// middleware/01.csp.ts
import { NONCE, secureHeaders } from 'hono/secure-headers';

export default secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", NONCE, "'strict-dynamic'"],
    styleSrc: ["'self'", NONCE],
    styleSrcAttr: ["'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    connectSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
  },
});
```

The Markdown copy button's inline script can't carry the nonce, so add its hash to `scriptSrc` yourself. Open a Markdown page with a code block in Chrome: the console error for the blocked script names the `'sha256-…'` source to add.

If your middleware writes the header itself, generate a nonce for each request and set it as `secureHeadersNonce`, the key `secureHeaders` uses, before calling `next()`:

```ts
// middleware/01.csp.ts
import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  c.set('secureHeadersNonce', nonce);
  c.header(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'nonce-${nonce}'`,
  );
  await next();
});
```

If your middleware sets the header after `next()`, reuse a nonce that is already set: `const nonce = c.get('secureHeadersNonce') ?? …`. Otherwise the header and the page get different nonces after a [rewrite](../edge/rewrites.md), and the browser blocks the page's scripts.

Use one or the other. With `csp` set, a `secureHeaders` policy built with `NONCE`, or middleware that sets its own `secureHeadersNonce`, is an error in `void dev` and a warning in production, and `void build` warns about middleware that sets `contentSecurityPolicy`. `c.get('secureHeadersNonce')` keeps returning Void's nonce under `csp`.
