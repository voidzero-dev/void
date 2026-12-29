---
description: 'Resize, crop, and convert uploaded images with the Cloudflare Images binding.'
outline: deep
---

# Image Transformations

Suppose someone uploads a photo to use as a custom emoji. A Void route can take the upload, crop it to a square and return a small WebP. The same [Cloudflare Images binding](https://developers.cloudflare.com/images/transform-images/bindings/) accepts streams from `void/storage` or `fetch()`, so the original image can stay private.

## Add the binding {#setup}

Declare the binding in `void.config.ts`:

```ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    images: { binding: 'IMAGES' },
  },
});
```

Run `void prepare` or start the dev server to generate the type for `c.env.IMAGES`. If you deploy to a [Void platform](#void-platform), ask an administrator to enable Images before deploying the route.

## Resize an upload {#usage}

This route turns an uploaded image into a 128 × 128 WebP:

```ts
// routes/api/emoji.ts
import { defineHandler } from 'void';

export const POST = defineHandler(async (c) => {
  const body = await c.req.parseBody();
  const file = body['image'];
  if (!(file instanceof File) || file.size === 0) {
    return c.json({ error: 'Upload an image.' }, 400);
  }
  const result = await c.env.IMAGES.input(file.stream())
    .transform({ width: 128, height: 128, fit: 'cover' })
    .output({ format: 'image/webp' });
  return await result.response();
});
```

`output()` requires a `format`. Chain `transform()` to set the order of operations, and use `draw()` for overlays. `c.env.IMAGES.info(stream)` reads the format, size, and dimensions without transforming. See the [binding reference](https://developers.cloudflare.com/images/transform-images/bindings/) for every option.

If you’ll serve the emoji more than once, transform it on upload and store the result. To let the browser cache a response, pass a `Cache-Control` header to `result.response({ headers })`. Each uncached transformation decodes and re-encodes the image.

For uploaded videos, see [Video Transformations](./video.md).

## Development {#development}

The dev server uses Cloudflare's local Images simulator, so local calls cost nothing. It supports `info()`, resizing, rotation, `fit`, `gravity`, `background`, and format conversion. Other options, such as `blur` and `draw()`, work only after you deploy.

## Deployment {#deployment}

`void deploy --platform cloudflare` adds the binding to your Worker. Every account starts on Images Free, which includes 5,000 unique transformations a month. Each pairing of a source image and its options counts once a month, however often it runs. Past the allowance, new transformations fail with error `9422`, and Cloudflare does not bill you. To keep transforming, [upgrade to Images Paid](https://developers.cloudflare.com/images/pricing/).

## Void platform {#void-platform}

A Void platform binds the same `cloudflare.images` key once its administrator [turns Images on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without Images fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

To use the same route on both targets, chain `input()` and `transform()` directly, then await `output()` and whichever result method you use. On a Void platform, `info()`, `output()`, `response()`, `image()` and `contentType()` return promises. For example, await the content type before assigning it to a header. Use `VoidImagesBinding` for a helper that accepts the generated binding.

```ts
const result = await c.env.IMAGES.input(file.stream())
  .transform({ width: 128 })
  .output({ format: 'image/webp' });
return new Response(await result.image(), {
  headers: { 'Content-Type': await result.contentType() },
});
```

Platform bindings support resizing and format conversion. Overlays with `draw()`, text rendering with `text()`, and `hosted` require a direct Cloudflare binding.

Each `output()` call counts as one transformation, even for an image transformed before. Your plan sets a monthly limit for each account. Past it, `output()` and `info()` throw an error whose message starts with `Cloudflare Images usage limit exceeded`, until the next billing month. Other errors keep Cloudflare's error code in the message, such as `Cloudflare Images error 9412: …`.
