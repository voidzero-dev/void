# Prerender playground

Two GET routes export `prerender = true`: [`/cover.png`](./routes/cover.png.ts) draws the cover with `ImageResponse` using local Chromium, and [`/rss.xml`](./routes/rss.xml.ts) publishes the cover in an RSS feed.

From the repository root:

```sh
vp run --filter ./playground/prerender build
vp run --filter ./playground/prerender preview
```

Open `/` at the printed URL to view the cover and feed. Refresh `/rss.xml`: its `lastBuildDate` stays fixed until the next build. To edit the handlers and see live responses, run `vp run --filter ./playground/prerender dev`.
