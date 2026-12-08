import { defineHandler } from 'void';
import { posts } from '../../src/posts.ts';

export const prerender = true;

export const GET = defineHandler(() => {
  const renderedAt = new Date().toISOString();
  return new Response(
    JSON.stringify(
      {
        renderedAt,
        count: posts.length,
        posts,
      },
      null,
      2,
    ),
    {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        'X-Rendered-At': renderedAt,
      },
    },
  );
});

// Non-GET handlers in the same file always stay live on request.
export const POST = defineHandler(async (c) => {
  const payload = (await c.req.json().catch(() => ({}))) as { note?: unknown };
  return c.json({
    live: true,
    receivedAt: new Date().toISOString(),
    note: typeof payload.note === 'string' ? payload.note : 'ping',
  });
});
