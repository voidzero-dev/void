import { defineHandler } from 'void';
import { posts } from '../src/posts.ts';

export const prerender = true;

export const GET = defineHandler(() => {
  const renderedAt = new Date().toISOString();
  const lines = [
    '# Void Route Prerendering Playground',
    '',
    '> Build-time prerendered GET routes served directly from static assets in `output: "server"`.',
    '',
    `Generated at: ${renderedAt}`,
    '',
    '## Prerendered Routes',
    '',
    '- `/favicon.png`: 64x64 PNG rendered with `ImageResponse`',
    '- `/og/hello`, `/og/caching`: 1200x630 Open Graph PNGs from `getPrerenderPaths()`',
    '- `/feed.xml`: RSS 2.0 XML feed',
    '- `/sitemap.xml`: XML sitemap',
    '- `/api/posts.json`: Prerendered GET JSON catalog (POST stays live)',
    '',
    '## Articles',
    '',
    ...posts.map(
      (post) =>
        `- **${post.title}** (\`/og/${post.slug}\`, ${post.prebuilt ? 'prebuilt' : 'on demand'}): ${post.summary}`,
    ),
    '',
  ];

  return new Response(lines.join('\n'), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-Rendered-At': renderedAt,
    },
  });
});
