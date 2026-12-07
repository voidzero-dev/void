# ImageResponse Playground

Run the [`void/image`](https://void.cloud/guide/image-generation) examples from the repository root:

```sh
vp run --filter ./playground/image-gen dev
```

Open `/examples/article` and switch between the short and long titles to see how the card wraps. `/og/article/hello` serves the PNG itself. Open `/examples/scale` to inspect a 320 × 64 badge rendered at `scale: 2` (640 × 128 PNG). The dev server uses local Chromium, so fonts and emoji can look different on Cloudflare Browser Run.

## Prerendering

Build the playground to render a PNG before serving a request:

```sh
vp run --filter ./playground/image-gen build
```

Open `playground/image-gen/dist/client/prerendered.html` to see the embedded PNG and the build time. In dev and preview, visiting `/prerendered` runs the loader again.
