---
description: 'Store files in Cloudflare R2, and upload, download, and read metadata through void/storage.'
outline: deep
---

# Object Storage

Store files in [Cloudflare R2](https://developers.cloudflare.com/r2/) with `storage` from `void/storage`. It gives you the typed R2 API for uploads, downloads, and metadata.

## Basic Operations

```ts
import { storage } from 'void/storage';

await storage.put('uploads/photo.jpg', file, {
  httpMetadata: { contentType: 'image/jpeg' },
});

const object = await storage.get('uploads/photo.jpg');
if (object) {
  const data = await object.arrayBuffer();
}

await storage.delete('uploads/photo.jpg');

const listed = await storage.list({ prefix: 'uploads/' });
for (const obj of listed.objects) {
  console.log(obj.key, obj.size);
}

// Head (metadata only)
const head = await storage.head('uploads/photo.jpg');
```

`storage` supports the full [R2Bucket API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).

## Serving Files

A common pattern is serving uploaded files from an API route:

```ts
// routes/files/[key].ts
import { defineHandler } from 'void';
import { storage } from 'void/storage';

export const GET = defineHandler(async (c) => {
  const object = await storage.get(`uploads/${c.req.param('key')}`);

  if (!object) {
    return c.notFound();
  }

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  // Don't let an uploaded HTML or SVG file run as a page on your site.
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Disposition', 'attachment');

  return new Response(object.body, { headers });
});
```

Files your users upload can contain HTML or scripts. Store them under keys your server picks, and serve them with `nosniff` and `Content-Disposition: attachment`. `<img>` and `<video>` tags still display them; opening the URL directly downloads the file.

## Custom bindings

To use another R2 bucket, add it to `cloudflare.r2_buckets` in `void.config.ts`, for example `{ binding: 'MY_BUCKET', bucket_name: 'uploads' }`. Run `void prepare`, then pass the typed binding to `createStorage()`:

```ts
import { defineHandler } from 'void';
import { createStorage } from 'void/storage';

export const GET = defineHandler((c) => {
  const storage = createStorage(c.env.MY_BUCKET);
  return storage.list();
});
```

## Deleting a Project {#deleting-a-project}

On a Void platform, each project has its own bucket. `void project delete` permanently deletes that bucket and every file in it, so download anything you want to keep first.

The command returns before the files are gone. The platform deletes them in the background, up to 20,000 files every two minutes, then deletes the bucket. If your app left a multipart upload unfinished, the bucket stays until Cloudflare [discards the upload](https://developers.cloudflare.com/r2/buckets/object-lifecycles/), about a week after it started.

On your own Cloudflare account, Void never deletes your buckets. [Remove them in Cloudflare](../integrations/cloudflare.md) when you no longer need them.
