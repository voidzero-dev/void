export const prerender = true;

// Feed readers need absolute links. Use the site's published URL here.
const site = 'https://example.com';

export function GET() {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Void Field Notes</title>
    <link>${site}/</link>
    <description>Images from the latest build.</description>
    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
    <item>
      <title>The build edition</title>
      <link>${site}/cover.png</link>
      <guid>${site}/cover.png</guid>
      <description>This edition's cover, rendered as a PNG.</description>
    </item>
  </channel>
</rss>`,
    { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } },
  );
}
