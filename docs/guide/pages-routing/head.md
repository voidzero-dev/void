---
description: 'Set a page title and metadata with head(), middleware, or site-wide defaults.'
outline: deep
---

# Head Management

Set page titles and metadata with `head()`, middleware, or site-wide defaults. Page values take precedence over middleware and config.

## Page titles and metadata

Export a `head()` function from your `.server.ts` file. It receives the Hono context and the resolved loader props, and returns a `HeadConfig`: the [head fields](#headdescriptor) plus an optional [`titleTemplate`](#page-title-templates):

```ts
// pages/posts/[slug].server.ts
import { defineHandler, defineHead } from 'void';
import type { PageParams } from 'void/routes';

export interface Props {
  post: { title: string; excerpt: string; slug: string };
}

export const loader = defineHandler<Props>(async (c) => {
  const { slug } = c.req.param() as PageParams<'/posts/[slug]'>;
  const post = await getPost(slug);
  return { post };
});

export const head = defineHead<Props>((c, props) => {
  // [!code highlight]
  return {
    title: props.post.title,
    meta: [
      { name: 'description', content: props.post.excerpt },
      { property: 'og:title', content: props.post.title },
    ],
  };
});
```

`head()` runs server-side only, after the loader resolves. To give each post a preview with its own title and author, see [Open Graph Images](../og-images.md).

## Site defaults

Set site-wide head defaults in `void.config.ts`:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  head: {
    title: 'My Site',
    titleTemplate: '%s | My Site',
    htmlAttrs: { lang: 'en' },
    meta: [
      { charset: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
    ],
  },
});
```

`titleTemplate` wraps the page title. `%s` is replaced with whatever `head()` returns as `title`. A page returning `{ title: "About" }` with the template above produces `<title>About | My Site</title>`.

`title` is the default for pages that don't set one, and it is used as written. A page without a title produces `<title>My Site</title>`, not `My Site | My Site`.

## Middleware defaults

Set `headDefaults` in middleware to apply defaults to every page. For example, a theme script can run before first paint:

```ts
// middleware/01.head.ts
import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  c.set('headDefaults', {
    script: [
      {
        innerHTML: `const t = localStorage.getItem("theme");
        if (t) document.documentElement.dataset.theme = t;`,
      },
    ],
  });
  await next();
});
```

`headDefaults` also accepts `titleTemplate`, which replaces the config's template for the requests the middleware runs on. Use it to give one section of the site its own title suffix:

```ts
// middleware/admin.ts
import { defineMiddleware } from 'void';

export default defineMiddleware(async (c, next) => {
  if (c.req.path.startsWith('/admin')) {
    c.set('headDefaults', { ...c.get('headDefaults'), titleTemplate: '%s | Admin' });
  }
  await next();
});
```

A page returning `{ title: "Users" }` under `/admin` produces `<title>Users | Admin</title>`. Other pages keep the config's template.

To drop the suffix entirely for a section, including the config's, set the template to an empty string: `c.set('headDefaults', { ...c.get('headDefaults'), titleTemplate: '' })`. A page returning `{ title: "Users" }` under `/admin` then produces `<title>Users</title>`.

## Page title templates

Our title template adds the site name to every page. The home page already includes it, so we can skip the suffix on that page by returning an empty `titleTemplate` from `head()`.

```ts
// pages/index.server.ts
import { defineHead } from 'void';

export const head = defineHead(() => ({
  title: 'My Site | Guides and Tutorials',
  titleTemplate: '', // [!code highlight]
}));
```

The browser tab now reads `My Site | Guides and Tutorials`. Other pages still use `%s | My Site`. You can also give a page its own template, such as `%s - Docs`, to override both the middleware and site defaults.

## Precedence

When multiple layers provide head data, they merge with this precedence:

| Field       | Behavior                                                                                                                                                            |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`     | Page wins, wrapped by `titleTemplate` from the page, or else middleware, or else config. Without a page title, the middleware or config `title` is used as written. |
| `meta`      | Deduplicates by `name` or `property`. Page entries override matching keys, and non-conflicting entries are appended.                                                |
| `link`      | Concatenated: config first, then middleware, then page.                                                                                                             |
| `script`    | Concatenated: config first, then middleware, then page.                                                                                                             |
| `htmlAttrs` | Shallow merge, page wins conflicts.                                                                                                                                 |
| `bodyAttrs` | Shallow merge, page wins conflicts.                                                                                                                                 |

A default `title` from config or middleware used to be wrapped by the template too. If you relied on that, write the full title in the default, such as `title: 'Dashboard | My Site'`.

## Social Preview URLs {#absolute-crawler-urls}

Use a relative path for a social preview image. Void turns it into an absolute URL using the incoming request:

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  head: {
    meta: [{ property: 'og:image', content: '/og-image.jpg' }], // [!code highlight]
  },
});
```

A request to `https://example.com/posts/hello` produces:

```html
<meta property="og:image" content="https://example.com/og-image.jpg" />
```

This works in config, middleware, and page head data, including client-side navigation. Void resolves the following tags:

- `og:image`, `og:image:url`, `og:image:secure_url`
- `og:video`, `og:video:url`, `og:video:secure_url`
- `og:audio`, `og:audio:url`, `og:audio:secure_url`
- `og:url` and `twitter:image`

Absolute URLs and other tags keep the values you provide. For prerendered pages, provide an absolute URL such as `https://example.com/og-image.jpg`: the build does not know your site's origin and leaves relative paths as written.

## Content Security Policy

To block injected markup from running scripts or adding styles, send a nonce-based policy with Hono's `secureHeaders` middleware. List its `NONCE` in `scriptSrc` and `styleSrc`, and Void adds the request's nonce to the inline scripts and styles it renders per request: `head.script` entries, deferred props, the framework's streaming and hydration scripts, dev server styles, and error pages.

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

Void needs neither `'unsafe-eval'` nor `blob:`. Module scripts and preloads also carry the nonce, so you can add `'strict-dynamic'` to `scriptSrc`. Don't set `nonce` on `head.script` entries yourself: Void adds it, and leaves it out of the page data sent to the browser.

The copy button on Markdown code blocks uses an inline script that is built into the page, so it can't carry the nonce. Add its hash to `scriptSrc`, or the button won't copy. Open a Markdown page with a code block in Chrome: the console error for the blocked script names the `'sha256-…'` source to add. The hash changes only when a Void update changes the script.

```ts
scriptSrc: ["'self'", NONCE, "'sha256-…'"],
```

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

To read the nonce where there's no `c`, such as in a component, keep it in a [request local](../request-state.md#a-csp-nonce) and set `secureHeadersNonce` from it.

[ISR](../edge/revalidation.md) and [edge prerendering](../edge/prerendering.md) don't store a page whose policy uses a nonce, since every visitor would get the same one. Those pages, including Markdown pages, render on every request. To keep a page cached, send it a policy with hashes instead of a nonce.

A missing path with a file extension, such as `/old.html`, gets the `404.html` the build writes. Void's default page gets the request's nonce, but one built from `pages/_not-found` or your own `public/404.html` has none, so its scripts don't run under the policy.

## HeadDescriptor

Page `head()`, middleware `headDefaults` and the `head` config also accept `titleTemplate?: string` (the `HeadConfig` type).

```ts
interface HeadDescriptor {
  title?: string;
  meta?: Array<{
    name?: string;
    property?: string;
    content?: string;
    charset?: string;
  }>;
  link?: Array<{ rel: string; href: string; [key: string]: string | undefined }>;
  script?: Array<{ src?: string; innerHTML?: string; [key: string]: string | undefined }>;
  htmlAttrs?: Record<string, string>;
  bodyAttrs?: Record<string, string>;
}
```

## Markdown pages

Markdown pages (`.md` files) generate head tags from frontmatter:

```md
---
title: Getting Started
description: Learn how to use Void
---

Your content here...
```

This produces `<title>Getting Started</title>` and `<meta name="description" content="Learn how to use Void">`, with `titleTemplate` applied if configured.

## Client-side updates

Titles, meta tags, and links update automatically on client-side navigation.

`script`, `htmlAttrs`, and `bodyAttrs` are SSR-only.

### Setting the head from a component {#use-head}

Some head content is only known once the page renders in the browser, such as a name read from a client-side cache. Call `useHead()` to set the title, meta tags, or links while the component is mounted. In Vue, Svelte, and Solid, pass a function so the head follows your reactive state:

::: code-group

```tsx [React]
// pages/users/[id].tsx
import { useHead } from '@void/react';

export default function Profile() {
  const user = useCachedUser(); // { handle, name, avatarUrl } once loaded

  useHead({
    title: user ? `~${user.handle} · ${user.name}` : undefined,
    link: user ? [{ rel: 'icon', href: user.avatarUrl }] : [],
  });

  return <h1>{user?.name}</h1>;
}
```

```vue [Vue]
<!-- pages/users/[id].vue -->
<script setup lang="ts">
import { useHead } from '@void/vue';

const user = useCachedUser(); // a ref to { handle, name, avatarUrl } once loaded

useHead(() => ({
  title: user.value ? `~${user.value.handle} · ${user.value.name}` : undefined,
  link: user.value ? [{ rel: 'icon', href: user.value.avatarUrl }] : [],
}));
</script>

<template>
  <h1>{{ user?.name }}</h1>
</template>
```

```svelte [Svelte]
<!-- pages/users/[id].svelte -->
<script lang="ts">
  import { useHead } from '@void/svelte';

  const cache = useCachedUser(); // cache.user is { handle, name, avatarUrl } once loaded

  useHead(() => ({
    title: cache.user ? `~${cache.user.handle} · ${cache.user.name}` : undefined,
    link: cache.user ? [{ rel: 'icon', href: cache.user.avatarUrl }] : [],
  }));
</script>

<h1>{cache.user?.name}</h1>
```

```tsx [Solid]
// pages/users/[id].tsx
import { useHead } from '@void/solid';

export default function Profile() {
  const user = useCachedUser(); // an accessor for { handle, name, avatarUrl } once loaded

  useHead(() => {
    const current = user();
    return {
      title: current ? `~${current.handle} · ${current.name}` : undefined,
      link: current ? [{ rel: 'icon', href: current.avatarUrl }] : [],
    };
  });

  return <h1>{user()?.name}</h1>;
}
```

:::

A `useHead()` override lasts until its component unmounts. Put it in a shared layout to keep the override as you navigate between the layout’s pages.

`useHead()` changes the page's head as follows:

- `title` replaces the page title, wrapped by the same [`titleTemplate`](#page-title-templates) as the page's own. Pass `titleTemplate` with it to use another one, or `''` to use the title as written.
- `titleTemplate` without a `title` wraps the page's current title, outside the page's own template. See [prefixing every title](#title-prefix).
- `meta` entries replace the ones with the same `name` or `property`.
- An `icon` link replaces every icon from config, middleware, or `head()`, so the icon above replaces both a `.ico` and an `.svg`. It leaves `apple-touch-icon` alone. An `apple-touch-icon`, `mask-icon`, `canonical`, or `manifest` link replaces the one with the same `rel`, and an `alternate` link replaces the one with the same `hreflang`, `type`, and `media`. Any other link, such as a `stylesheet` or `preconnect`, is added alongside the page's links.

If several components call `useHead()`, a child wins over its parent, and a component that mounts later wins over those already on the page. Calls with only a `titleTemplate` nest instead: a child's or later call's template wraps outside the others. In Vue, a component cached by `<KeepAlive>` removes its changes while it is inactive.

### Prefixing every title {#title-prefix}

To show an unread count in the browser tab, call `useHead()` with only a `titleTemplate` in a layout. It wraps whatever title the current page has:

::: code-group

```tsx [React]
// pages/layout.tsx
import { useHead } from '@void/react';
import type { ReactNode } from 'react';

export default function Layout({ children }: { children: ReactNode }) {
  const unread = useUnreadCount(); // a number from your client-side state

  useHead({ titleTemplate: unread > 0 ? `(${unread}) %s` : undefined });

  return <main>{children}</main>;
}
```

```vue [Vue]
<!-- pages/layout.vue -->
<script setup lang="ts">
import { useHead } from '@void/vue';

const unread = useUnreadCount(); // a ref to a number from your client-side state

useHead(() => ({ titleTemplate: unread.value > 0 ? `(${unread.value}) %s` : undefined }));
</script>

<template>
  <main><slot /></main>
</template>
```

```svelte [Svelte]
<!-- pages/layout.svelte -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { useHead } from '@void/svelte';

  let { children }: { children: Snippet } = $props();
  const inbox = useUnreadCount(); // inbox.unread is a number from your client-side state

  useHead(() => ({ titleTemplate: inbox.unread > 0 ? `(${inbox.unread}) %s` : undefined }));
</script>

<main>{@render children()}</main>
```

```tsx [Solid]
// pages/layout.tsx
import { useHead } from '@void/solid';
import type { JSX } from 'solid-js';

export default function Layout(props: { children: JSX.Element }) {
  const unread = useUnreadCount(); // an accessor for a number from your client-side state

  useHead(() => ({ titleTemplate: unread() > 0 ? `(${unread()}) %s` : undefined }));

  return <main>{props.children}</main>;
}
```

:::

With the [site defaults](#site-defaults) above and 3 unread messages, the About page reads `(3) About | My Site`, and a page without a title reads `(3) My Site`. The prefix follows you as you navigate between the layout's pages and disappears when the count drops to zero.

Set titles and metadata that crawlers should see in `head()`. `useHead()` applies after hydration on pages with client-side navigation. Island pages use the server-rendered head.
