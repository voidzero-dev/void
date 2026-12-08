# Route Prerendering Playground

Run the build-time route prerendering examples from the repository root:

```sh
vp run --filter ./playground/prerender dev
```

In development (`vp dev`), every route handler runs on demand.

## Build and preview

Build the playground to prerender all flagged `GET` routes — even though `void.config.ts` uses the default `output: "server"` mode:

```sh
vp run --filter ./playground/prerender build
vp run --filter ./playground/prerender preview
```

Inspect `playground/prerender/dist/client/__void/prerendered.json` to see the generated manifest and content-addressed files under `dist/client/__void/prerendered/`:

- `/favicon.png` — static 64 × 64 PNG generated with `ImageResponse`.
- `/og/hello` and `/og/caching` — dynamic 1200 × 630 Open Graph PNGs prebuilt from `getPrerenderPaths()`; `/og/on-demand` stays live on request and `/og/missing` returns `404`.
- `/feed.xml` — static RSS 2.0 XML feed.
- `/sitemap.xml` — static XML sitemap.
- `/llms.txt` — static Markdown/plain-text index for LLMs.
- `/api/posts.json` — prerendered `GET` JSON catalog (query strings ignored) paired with a live `POST` handler in the same file.
