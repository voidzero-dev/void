import { defineHandler } from 'void';
import { posts } from '../src/posts.ts';

export const prerender = true;

const SITE_ORIGIN = 'https://prerender.void.example';

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export const GET = defineHandler(() => {
  const renderedAt = new Date().toISOString();
  const items = posts
    .map(
      (post) => `    <item>
      <title>${escapeXml(post.title)}</title>
      <link>${SITE_ORIGIN}/examples/og?slug=${encodeURIComponent(post.slug)}</link>
      <guid>${SITE_ORIGIN}/og/${encodeURIComponent(post.slug)}</guid>
      <pubDate>${new Date(post.publishedAt).toUTCString()}</pubDate>
      <description>${escapeXml(post.summary)}</description>
    </item>`,
    )
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Void Route Prerendering Feed</title>
    <link>${SITE_ORIGIN}</link>
    <description>Build-time prerendered RSS 2.0 feed served from static assets.</description>
    <lastBuildDate>${new Date(renderedAt).toUTCString()}</lastBuildDate>
${items}
  </channel>
</rss>
`;

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Rendered-At': renderedAt,
    },
  });
});
