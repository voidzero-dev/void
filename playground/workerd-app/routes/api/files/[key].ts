import { object, string } from 'valibot';
import { defineHandler } from 'void';
import { storage } from 'void/storage';

const params = object({ key: string() });

export const GET = defineHandler.withValidator({ params })(async (c, { params }) => {
  const stored = await storage.get(params.key);
  if (!stored) {
    return c.json({ key: params.key, found: false }, 404);
  }
  const headers = new Headers();
  stored.writeHttpMetadata(headers);
  headers.set('etag', stored.httpEtag);
  headers.set('x-stored-by', stored.customMetadata?.storedBy ?? '');
  return new Response(stored.body, { headers });
});

export const PUT = defineHandler.withValidator({ params })(async (c, { params }) => {
  const stored = await storage.put(params.key, await c.req.arrayBuffer(), {
    httpMetadata: { contentType: c.req.header('content-type') ?? 'application/octet-stream' },
    customMetadata: { storedBy: 'workerd-app' },
  });
  return { key: stored.key, size: stored.size, etag: stored.etag };
});

export const DELETE = defineHandler.withValidator({ params })(async (_c, { params }) => {
  await storage.delete(params.key);
  return { key: params.key, deleted: true };
});
