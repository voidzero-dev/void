export interface Control {
  name: string;
  label: string;
  value: string;
  options?: Array<{ value: string; label: string }>;
}

export interface Example {
  id: string;
  title: string;
  kind: 'image' | 'text' | 'json';
  description: string;
  file: string;
  code: string;
  checks: Array<string>;
  controls: Array<Control>;
  supportsLivePost?: boolean;
}

export const examples: Array<Example> = [
  {
    id: 'favicon',
    title: 'Prerendered favicon PNG',
    kind: 'image',
    description:
      'A static 64 × 64 PNG drawn with ImageResponse at build time and linked from void.config.ts.',
    file: 'routes/favicon.png.tsx',
    code: 'export const prerender = true;\nexport const GET = () => new ImageResponse(<div>V</div>, { width: 64, height: 64 });',
    checks: [
      'The PNG is 64 × 64 and also appears as this site’s browser tab icon.',
      'In vp preview, X-Rendered-At stays fixed at the build timestamp across reloads.',
      'Query strings like /favicon.png?v=2 still serve the prerendered file.',
    ],
    controls: [],
  },
  {
    id: 'og',
    title: 'Dynamic Open Graph images',
    kind: 'image',
    description:
      'Prebuild popular slugs via getPrerenderPaths() typed with RouteParams while unlisted slugs stay on demand.',
    file: 'routes/og/[slug].tsx',
    code: "export const prerender = true;\nexport function getPrerenderPaths(): RouteParams<'/og/[slug]'>[] { … }",
    checks: [
      'hello and caching are listed in __void/prerendered.json — their X-Rendered-At stays fixed at build time in vp preview.',
      'on-demand is omitted from getPrerenderPaths(), so it renders live on each request.',
      'Open /og/missing to confirm missing slugs still return HTTP 404.',
    ],
    controls: [
      {
        name: 'slug',
        label: 'Article',
        value: 'hello',
        options: [
          { value: 'hello', label: 'hello (prerendered)' },
          { value: 'caching', label: 'caching (prerendered)' },
          { value: 'on-demand', label: 'on-demand (live fallback)' },
        ],
      },
    ],
  },
  {
    id: 'rss',
    title: 'RSS 2.0 feed',
    kind: 'text',
    description: 'Generate an RSS feed once at build time with preserved XML and cache headers.',
    file: 'routes/feed.xml.ts',
    code: "export const prerender = true;\nexport const GET = defineHandler(() => new Response(xml, { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } }));",
    checks: [
      'Content-Type is application/rss+xml; charset=utf-8 and Cache-Control is public, max-age=3600.',
      'Every post from src/posts.ts appears as an <item> element.',
      'In vp preview, <lastBuildDate> and X-Rendered-At stay fixed at build time.',
    ],
    controls: [],
  },
  {
    id: 'sitemap',
    title: 'XML sitemap',
    kind: 'text',
    description: 'Prerender sitemap.xml directly from route and post metadata.',
    file: 'routes/sitemap.xml.ts',
    code: "export const prerender = true;\nexport const GET = defineHandler(() => new Response(sitemap, { headers: { 'Content-Type': 'application/xml; charset=utf-8' } }));",
    checks: [
      'Content-Type is application/xml; charset=utf-8.',
      'Lists the playground home page, example pages, and prerendered asset URLs.',
      'Served from static assets in vp preview without running the handler.',
    ],
    controls: [],
  },
  {
    id: 'llms',
    title: 'llms.txt index',
    kind: 'text',
    description:
      'Ship a plain-text Markdown site overview for AI tools, built once from your content.',
    file: 'routes/llms.txt.ts',
    code: "export const prerender = true;\nexport const GET = defineHandler(() => new Response(doc, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));",
    checks: [
      'Content-Type is text/plain; charset=utf-8 with a custom X-Rendered-At header.',
      'Lists every post and prerendered endpoint in Markdown format.',
      'Served directly from static assets on both GET and HEAD.',
    ],
    controls: [],
  },
  {
    id: 'posts-json',
    title: 'Prerendered GET + live POST',
    kind: 'json',
    description:
      'Prerender a JSON catalog for GET while POST in the exact same route file keeps running live.',
    file: 'routes/api/posts.json.ts',
    code: 'export const prerender = true;\nexport const GET = defineHandler(…); // prerendered\nexport const POST = defineHandler(…); // stays live',
    checks: [
      'In vp preview, GET returns the build-time renderedAt snapshot even when you change the query string.',
      'Click "Send live POST" to verify POST in the same file still runs on demand with a fresh timestamp.',
      'Works even under /api/* because build-time route prerendering is separate from edge ISR.',
    ],
    controls: [
      {
        name: 'tag',
        label: 'Query string (ignored on prerendered GET)',
        value: 'featured',
      },
    ],
    supportsLivePost: true,
  },
];

export function getExample(id: string): Example | undefined {
  return examples.find((example) => example.id === id);
}

export function routePath(id: string, values: Record<string, string>): string {
  switch (id) {
    case 'favicon':
      return '/favicon.png';
    case 'og':
      return `/og/${encodeURIComponent(values.slug ?? 'hello')}`;
    case 'rss':
      return '/feed.xml';
    case 'sitemap':
      return '/sitemap.xml';
    case 'llms':
      return '/llms.txt';
    case 'posts-json': {
      const tag = values.tag?.trim();
      return tag ? `/api/posts.json?tag=${encodeURIComponent(tag)}` : '/api/posts.json';
    }
    default:
      throw new Error(`Unknown example: ${id}`);
  }
}
