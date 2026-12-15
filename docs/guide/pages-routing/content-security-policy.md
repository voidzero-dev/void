---
description: 'Send a nonce-based Content Security Policy with secureHeaders, and pass the nonce to inline tags with useNonce().'
outline: deep
---

# Content Security Policy

A Content Security Policy tells the browser which scripts and styles your pages may run. If someone gets markup into a page, through a comment or a profile field your sanitizer missed, the browser refuses the scripts and styles it adds.

Send a nonce-based policy with Hono's `secureHeaders` middleware. List its `NONCE` in `scriptSrc` and `styleSrc`, and Void adds the request's nonce to the inline scripts and styles it renders per request: `head.script` entries, deferred props, the framework's streaming and hydration scripts, React's hoisted styles (React 19.2 and later), dev server styles, and error pages.

```ts
// middleware/01.csp.ts
import { NONCE, secureHeaders } from 'hono/secure-headers';

export default secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", NONCE],
    styleSrc: ["'self'", NONCE],
    // Page data, actions, prefetching, `void/ws` and the dev server's HMR socket.
    connectSrc: ["'self'"],
    // Markdown code blocks color tokens with `style` attributes and can embed `data:` images.
    styleSrcAttr: ["'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    objectSrc: ["'none'"],
    baseUri: ["'none'"],
  },
});
```

Void needs neither `'unsafe-eval'` nor `blob:`. Module scripts and preloads also carry the nonce, so you can add `'strict-dynamic'` to `scriptSrc`.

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
</script>

<!-- a top-level <style> becomes component CSS, and text children are escaped -->
{@html `<style nonce="${nonce}">.ring-${id} { box-shadow: 0 0 0 3px ${color}; }</style>`}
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

Each pattern writes the CSS as is, so selectors with `>` and nesting with `&` work. Vue and Svelte escape text children, which would break them, hence `:innerHTML` and `{@html}`. Since nothing is escaped, check values that come from users before they reach the CSS: a `color` containing `</style>` would end the tag early.

`useNonce()` returns the same value on the server and in the browser, so the tag hydrates without a mismatch, and a style the component adds later in the browser is allowed too. One page load has one nonce: client navigation keeps the page's policy, so the nonce stays valid until the next full load. Without a nonce policy, `useNonce()` returns `undefined` and the attribute is left out. Call it where your framework allows context reads: in a component's body, `setup`, or initialization.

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

## Markdown code blocks

The copy button on Markdown code blocks uses an inline script that is built into the page, so it can't carry the nonce. Add its hash to `scriptSrc`, or the button won't copy. Open a Markdown page with a code block in Chrome: the console error for the blocked script names the `'sha256-…'` source to add. The hash changes only when a Void update changes the script.

```ts
scriptSrc: ["'self'", NONCE, "'sha256-…'"],
```

## Cached and static pages {#cached-and-static-pages}

[ISR](../edge/revalidation.md) and [edge prerendering](../edge/prerendering.md) don't store a page whose policy uses a nonce, since every visitor would get the same one. Those pages, including Markdown pages, render on every request. To keep a page cached, send it a policy with hashes instead of a nonce.

A missing path with a file extension, such as `/old.html`, gets the `404.html` the build writes. Void's default page gets the request's nonce, but one built from `pages/_not-found` or your own `public/404.html` has none, so its scripts don't run under the policy.

## Write the header yourself

If your middleware writes the header itself, generate a nonce for each request and set it as `secureHeadersNonce`, the key `secureHeaders` uses, before calling `next()`. Void and `useNonce()` use that value:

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
