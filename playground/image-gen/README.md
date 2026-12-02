# ImageResponse Playground

Live examples for the built-in [`void/image`](https://void.cloud/guide/image-generation) renderer.
The dev server uses local Chromium, so system fonts and emoji may look different from Cloudflare Browser Run.

From the repository root:

```sh
vp run --filter ./playground/image-gen dev
```

## Prerendering

The playground uses `output: 'static'`, so `/prerendered` renders an image during the build. To check it:

```sh
vp run --filter ./playground/image-gen build
```

The build logs `[void] prerender prerendered.html` and fails if the page can't render. `dist/client/prerendered.html` contains the image as a `data:image/png` URL and the build time. Pages with a loader still run in the Worker, so `/prerendered` in dev and preview renders again on each request.
