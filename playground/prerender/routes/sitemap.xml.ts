import { defineHandler } from 'void';
import { examples } from '../src/examples.ts';
import { getPrebuiltPostSlugs } from '../src/posts.ts';

export const prerender = true;

const SITE_ORIGIN = 'https://prerender.void.example';

export const GET = defineHandler(() => {
  const renderedAt = new Date().toISOString();
  const urls = [
    '/',
    ...examples.map((example) => `/examples/${example.id}`),
    '/favicon.png',
    '/feed.xml',
    '/llms.txt',
    '/api/posts.json',
    ...getPrebuiltPostSlugs().map((slug) => `/og/${slug}`),
  ];

  const entries = urls
    .map(
      (path) => `  <url>
    <loc>${SITE_ORIGIN}${path}</loc>
    <lastmod>${renderedAt}</lastmod>
  </url>`,
    )
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries}
</urlset>
`;

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Rendered-At': renderedAt,
    },
  });
});
