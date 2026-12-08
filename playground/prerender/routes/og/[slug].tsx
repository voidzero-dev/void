/** @jsxImportSource void/jsx */
import { defineHandler } from 'void';
import { OgImageResponse } from 'void/image';
import type { RouteParams } from 'void/routes';
import { Card } from '../../src/card.tsx';
import { getPost, getPrebuiltPostSlugs } from '../../src/posts.ts';

export const prerender = true;

export function getPrerenderPaths(): Array<RouteParams<'/og/[slug]'>> {
  return getPrebuiltPostSlugs().map((slug) => ({ slug }));
}

export const GET = defineHandler((c) => {
  const post = getPost(c.req.param('slug') ?? '');
  if (!post) {
    return c.notFound();
  }
  const renderedAt = new Date().toISOString();
  return new OgImageResponse(
    <Card>
      <div style={{ fontSize: 28, color: '#38bdf8' }}>{post.category}</div>
      <div style={{ fontSize: 64, fontWeight: 700, lineHeight: 1.15 }}>{post.title}</div>
      <div style={{ fontSize: 28, color: '#cbd5e1' }}>
        {post.author} · {renderedAt}
      </div>
    </Card>,
    {
      headers: {
        'X-Rendered-At': renderedAt,
        'X-Post-Slug': post.slug,
      },
    },
  );
});
