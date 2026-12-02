---
outline: deep
---

# Image Generation

Use `ImageResponse` from `void/image` to generate PNGs for favicons, badges, and banners from your app's data.

Void renders HTML and CSS with [Cloudflare Browser Run](https://developers.cloudflare.com/browser-run/) or Chromium locally.

For social previews, use [`OgImageResponse`](./og-images.md).

## Setup

Importing `void/image` adds a Browser Run binding named `BROWSER` to your app. Direct Cloudflare deployments require `worker.compatibility_date` of `2026-03-24` or later for [Quick Actions](https://developers.cloudflare.com/browser-run/quick-actions/). `void dev`, `vp preview` and build-time [prerendering](./edge/prerendering.md) render with local Chromium.

To use Browser Run in your Cloudflare account during `void dev`, declare the binding in `void.config.ts` and set `remote: true`:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    browser: {
      binding: 'BROWSER',
      remote: true,
    },
  },
});
```

If you haven't connected the project yet, run `void connect --platform cloudflare`.

The binding works with direct Cloudflare deploys and Void platform deploys:

- With `void deploy --platform cloudflare`, rendering uses your own account's [Browser Run limits](https://developers.cloudflare.com/browser-run/limits/) and pricing. When Cloudflare rate limits the account, rendering rejects with `UsageLimit` from `void/limits`.
- On a Void platform, rendering counts toward your account's monthly Browser Run allowance, which the platform's plan sets. Over the allowance, rendering rejects with `UsageLimit` from `void/limits` until the next billing period. The platform's plan also limits how often each app can render; over that limit, `UsageLimit` carries a `retryAt` time. The binding supports Browser Run [Quick Actions](https://developers.cloudflare.com/browser-run/quick-actions/) on the default browser, except `json`. Browser Sessions (Puppeteer, Playwright, and CDP) need a direct Cloudflare deploy. Deploying an app with Browser Run requires a platform release that supports it. On an older platform, `void deploy` stops before building and asks you to upgrade the platform.

### JSX Types

`void/image` uses [Hono JSX](https://hono.dev/docs/guides/jsx) through `void/jsx`. You can write `.tsx` image routes in a project that doesn't use React without installing `react`, `react-dom`, or `@types/react`. React elements and components aren't accepted as image input. If you prefer not to configure JSX, use [HTML templates](#html-templates) in a `.ts` route.

Configure Hono JSX in one of two ways:

- **Per file:** If your app already uses another JSX runtime, keep its settings and add `/** @jsxImportSource void/jsx */` at the top of each `.tsx` file that uses Hono JSX.

- **Project-wide:** If your app doesn't use another JSX runtime, configure `tsconfig.json` as shown below, keeping any existing entries in `compilerOptions.types`. Despite its name, `"jsx": "react-jsx"` enables TypeScript's automatic JSX transform; `"jsxImportSource": "void/jsx"` selects Hono instead of React.

  ```json
  {
    "compilerOptions": {
      "jsx": "react-jsx",
      "jsxImportSource": "void/jsx",
      "types": ["void/jsx"]
    }
  }
  ```

  Match the import source in your [Vite JSX settings](./server-routing.md#jsx-handlers).

The examples below assume the project-wide setup.

## Usage

Return an `ImageResponse` from a `.tsx` route:

```tsx
// routes/favicon.png.tsx
import { defineHandler } from 'void';
import { ImageResponse } from 'void/image';

export const GET = defineHandler(() => {
  return new ImageResponse(
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '100%',
        height: '100%',
        borderRadius: 12,
        background: '#0f172a',
        color: 'white',
        fontSize: 48,
        fontWeight: 700,
      }}
    >
      V
    </div>,
    { width: 64, height: 64 },
  );
});
```

`GET /favicon.png` returns a 64 × 64 PNG. Add a favicon link to your page's `<head>` (with [`head()`](./pages-routing/head.md) in Pages mode):

```html
<link rel="icon" type="image/png" sizes="64x64" href="/favicon.png" />
```

### HTML templates

In a `.ts` route, use the [`html` template tag from `void/html`](../reference/api/html.md). It escapes interpolated text automatically:

```ts
// routes/badge.png.ts
import { defineHandler } from 'void';
import { html } from 'void/html';
import { ImageResponse } from 'void/image';

export const GET = defineHandler((c) => {
  const label = c.req.query('label') ?? 'Built with Void';
  return new ImageResponse(
    html`<div style="padding: 16px; background: #0f172a; color: white; font-size: 24px">
      ${label}
    </div>`,
    { width: 320, height: 64 },
  );
});
```

The image APIs accept Hono JSX and escaped HTML templates, including asynchronous templates without an extra `await`. Use `ImageInput` from `void/image` to type reusable content. Plain strings are not accepted.

### CSS and images

Use inline styles or a `<style>` block. JavaScript does not run in the screenshot page. Use public HTTPS URLs or data URLs for image assets. Keep the markup trusted: interpolate request text as text, and validate any request values used as asset URLs.

Chromium renders emoji with its system fonts. To use specific artwork, put an SVG or PNG in the markup with an `<img>` element.

## Await rendering

Use `renderImage(content, options)` for PNG bytes or to catch rendering failures before sending an HTTP response:

```ts
import { defineHandler } from 'void';
import { html } from 'void/html';
import { renderImage } from 'void/image';

export const GET = defineHandler(async (c) => {
  try {
    const png = await renderImage(html`<div>Built with Void</div>`, {
      width: 800,
      height: 400,
    });
    return new Response(png, { headers: { 'Content-Type': 'image/png' } });
  } catch {
    return c.text('Image generation failed', 500);
  }
});
```

`renderImage` returns a `Promise<Uint8Array>` and sets no HTTP headers. In Void route handlers and Pages actions, an uncaught `UsageLimit` returns a structured HTTP 429. For social previews with default dimensions, use [`renderOgImage`](./og-images.md#await-rendering).

`ImageResponse` and `OgImageResponse` start rendering when their body is read. Rendering failures reject body consumption. Cancelling an unread body prevents rendering; cancelling after rendering starts discards the result without interrupting the render.

## Options

Use `RenderImageOptions` for rendering options and `ImageResponseOptions` for rendering and HTTP response options. Both types are exported by `void/image`.

| Option                            | Default            | Description                                                        |
| --------------------------------- | ------------------ | ------------------------------------------------------------------ |
| `width`, `height`                 | Required           | Positive integer dimensions in pixels.                             |
| `font`                            | Roboto, sans-serif | A font family or an ordered list of families. See [Fonts](#fonts). |
| `fonts`                           |                    | Custom font faces.                                                 |
| `lang`                            |                    | Document language, such as `'ja'` or `'zh-TW'`.                    |
| `debug`                           | `false`            | Draws outlines around elements.                                    |
| `status`, `statusText`, `headers` |                    | HTTP options for `ImageResponse`.                                  |

`ImageResponse` sets `Content-Type: image/png` unless you override it.

## Fonts

Text uses Roboto by default. Use `font` to choose a [family installed in Browser Run](https://developers.cloudflare.com/browser-run/reference/supported-fonts/) or provide an ordered list. Chromium looks for each glyph in that order, then uses system fallback:

```ts
import { html } from 'void/html';
import { ImageResponse } from 'void/image';

export const GET = () =>
  new ImageResponse(html`<div>Hello, 世界</div>`, {
    width: 800,
    height: 400,
    lang: 'ja',
    font: ['Roboto', 'Noto Sans CJK JP', 'sans-serif'],
  });
```

For a custom font, add a named face to `fonts` and select its name in `font` or in your markup's CSS. `data` accepts an `ArrayBuffer`, a `Uint8Array`, or `{ url: string }` pointing to an HTTPS font file. If you use Google Fonts, pass the font file URL, not the stylesheet URL.

```ts
import { html } from 'void/html';
import { ImageResponse } from 'void/image';

export const GET = () =>
  new ImageResponse(html`<div>Built with Void</div>`, {
    width: 800,
    height: 400,
    fonts: [{ name: 'Brand', data: { url: 'https://example.com/fonts/brand.woff2' } }],
    font: ['Brand', 'Roboto'],
  });
```

Set `weight` (1–1000) for a single weight or omit it for a variable face. Set `style: 'italic'` to register an italic face.

## Cache generated images

Each request that reaches your handler renders a new image. To reuse renders at the edge, configure [revalidation](./edge/revalidation.md):

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  routing: {
    revalidate: {
      '/favicon.png': 86400,
    },
  },
});
```

Add this setting to your existing `void.config.ts`. Void doesn't cache paths under `/api`. If query parameters affect the image, list them in [`routing.revalidateQueryAllowlist`](../reference/config.md#routing-revalidatequeryallowlist) or put those values in the path.

## Third-party renderer

See [void-image-takumi](https://github.com/yangshun/void-image-takumi) for browser-free rendering.

If every image in your app uses a third-party renderer, turn off the Browser Run binding:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  inference: { bindings: { browser: false } },
});
```
