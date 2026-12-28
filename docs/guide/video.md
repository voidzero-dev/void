---
description: 'Make thumbnails, short clips and audio tracks from uploaded videos with Cloudflare Media Transformations.'
---

# Video Transformations

Suppose someone uploads a video and your app needs a picture for its preview. A Void route can take the upload and return a frame, a shorter clip or only the sound. It uses Cloudflare's [Media Transformations](https://developers.cloudflare.com/stream/transform-videos/bindings/), so the original video can stay private.

## Add the binding {#setup}

```ts
// void.config.ts
import { defineConfig } from 'void/config';

export default defineConfig({
  cloudflare: {
    media: { binding: 'MEDIA' },
  },
});
```

Run `void prepare` or start the dev server to generate the type for `c.env.MEDIA`.

## Make a thumbnail {#usage}

This route returns the frame two seconds into an uploaded video:

```ts
// routes/api/thumbnail.ts
import { defineHandler } from 'void';

export const POST = defineHandler(async (c) => {
  const { video } = await c.req.parseBody();
  if (!(video instanceof File) || video.size === 0) {
    return c.json({ error: 'Upload a video.' }, 400);
  }
  return await c.env.MEDIA.input(video.stream())
    .transform({ width: 640 })
    .output({ mode: 'frame', time: '2s', format: 'jpg' })
    .response();
});
```

Change `mode` to `video` for a clip, `spritesheet` for several frames in one image or `audio` for the sound. `duration` sets how long a clip is. To save the result, use `media()`, which returns a stream, instead of `response()`. See the [binding reference](https://developers.cloudflare.com/stream/transform-videos/bindings/#methods) for every option.

A video can be up to 100 MB and 10 minutes long. Each call transforms it again, so store a result you'll serve more than once.

## Development {#development}

Cloudflare has no local version. The dev server connects this binding to your own Cloudflare account and needs a login. In tests, calling it throws.

## Deployment {#deployment}

`void deploy --platform cloudflare` adds the binding to your Worker. While the binding is in beta, Cloudflare doesn't charge for it. After that, it has said it will [bill transformations like Images](https://developers.cloudflare.com/stream/transform-videos/#pricing).

## Void platform {#void-platform}

A Void platform binds the same setting once its administrator [turns Media Transformations on](/reference/cli/platform-installation#lifecycle-commands). Deploys to a platform without it fail before building. [`void platform status`](/reference/cli/platform#platform-features) shows whether yours has it.

Your code doesn't change. Plans set no limit on transformations.
