export interface Control {
  name: string;
  label: string;
  value: string;
  options?: Array<{ value: string; label: string }>;
}

interface Example {
  id: string;
  title: string;
  description: string;
  file: string;
  code: string;
  displaySize?: { width: number; height: number };
  checks: Array<string>;
  controls: Array<Control>;
}

export const examples: Array<Example> = [
  {
    id: 'article',
    title: 'JSX article card',
    description: 'A reusable JSX component, route data, and an absolute og:image in the page head.',
    file: 'routes/og/article/[slug].tsx',
    code: 'return new ImageResponse(<Card>…{post.title}…</Card>);',
    checks: [
      'The PNG is 1200 × 630 and includes a byline.',
      'Choose the long title to check wrapping. Open the missing article URL to check its 404.',
      'View page source for og:image and twitter:card; the image URL includes the selected slug.',
    ],
    controls: [
      {
        name: 'slug',
        label: 'Article',
        value: 'hello',
        options: [
          { value: 'hello', label: 'Short title' },
          { value: 'long', label: 'Long title' },
        ],
      },
    ],
  },
  {
    id: 'html',
    title: 'HTML with request input',
    description: 'Framework-independent markup with an escaped title from the query string.',
    file: 'routes/og/html.ts',
    code: 'new ImageResponse(html`<div …>${title}</div>`);',
    checks: [
      'The title appears literally, including <b>, &, and quotes; it must not become markup.',
      'Edit the title, then leave the field or press Enter. A long title should wrap without leaving the card.',
    ],
    controls: [{ name: 'title', label: 'Title', value: 'Void <b>is not HTML</b> & "friends"' }],
  },
  {
    id: 'layout',
    title: 'Inline CSS and debug borders',
    description: 'A gradient and a two-column layout using inline CSS.',
    file: 'routes/og/layout.tsx',
    code: "new ImageResponse(<div style={{ display: 'flex' }}>…</div>, { debug });",
    checks: [
      'The card has two columns, rounded boxes, and a gradient background.',
      'Enable debug to see borders around the layout boxes; disable it to compare.',
    ],
    controls: [
      {
        name: 'debug',
        label: 'Debug borders',
        value: 'off',
        options: [
          { value: 'off', label: 'Off' },
          { value: 'on', label: 'On' },
        ],
      },
    ],
  },
  {
    id: 'square',
    title: 'Square image and response headers',
    description: 'A 600 × 600 social card with an explicit cache policy and a custom header.',
    file: 'routes/og/square.tsx',
    code: "new ImageResponse(card, { width: 600, height: 600, headers: { 'Cache-Control': 'no-store', 'X-OG-Demo': 'square' } });",
    checks: [
      'The actual PNG dimensions are 600 × 600, not just a square browser crop.',
      'The response shows Content-Type image/png, Cache-Control no-store, and X-OG-Demo square.',
    ],
    controls: [],
  },
  {
    id: 'scale',
    title: 'High-DPI render scale',
    description:
      'Lay out a 320 × 64 badge in CSS pixels and multiply the encoded PNG pixels with scale.',
    file: 'routes/og/scale.ts',
    code: 'new ImageResponse(badge, { width: 320, height: 64, scale: 2 });',
    displaySize: { width: 320, height: 64 },
    checks: [
      'At scale 2, the PNG is 640 × 128 while displayed at its 320 × 64 badge layout size.',
      'Switch between 1, 1.5, 2, 3, and 4 to compare natural PNG dimensions, file size, and sharpness.',
    ],
    controls: [
      {
        name: 'scale',
        label: 'Scale',
        value: '2',
        options: [
          { value: '2', label: '2x (640 × 128)' },
          { value: '1.5', label: '1.5x (480 × 96)' },
          { value: '1', label: '1x (320 × 64)' },
          { value: '3', label: '3x (960 × 192)' },
          { value: '4', label: '4x (1280 × 256)' },
        ],
      },
    ],
  },
  {
    id: 'fonts',
    title: 'Load a custom font',
    description: 'Compare the default typeface with Caveat, a custom WOFF2 font from Google Fonts.',
    file: 'routes/og/fonts.tsx',
    code: "new ImageResponse(card, { width: 1200, height: 630, font: 'Caveat', fonts: [{ name: 'Caveat', data: { url } }] });",
    checks: [
      'The same text switches from a sans-serif face to handwriting.',
      'Only Caveat needs a font download.',
    ],
    controls: [
      {
        name: 'font',
        label: 'Typeface',
        value: 'roboto',
        options: [
          { value: 'roboto', label: 'Roboto (default)' },
          { value: 'caveat', label: 'Caveat (custom)' },
        ],
      },
    ],
  },
  {
    id: 'languages',
    title: 'Multilingual fallback fonts',
    description: 'Use an ordered font stack to render multiple writing systems in one image.',
    file: 'routes/og/languages.tsx',
    code: "new ImageResponse(card, { font: ['Bitstream Vera Sans', 'Noto Sans CJK JP', 'KacstBook', 'Garuda'] });",
    checks: [
      'Look for accented Latin, Cyrillic, Greek, Japanese, Arabic, and Thai in the same card.',
      'Chromium tries the listed fonts in order, then falls back to system fonts for missing glyphs.',
    ],
    controls: [],
  },
  {
    id: 'emoji',
    title: 'Emoji in text',
    description: 'Put emoji directly in JSX and let Chromium render them.',
    file: 'routes/og/emoji.tsx',
    code: '<div>Ship something great 🚀</div>',
    checks: [
      'Emoji appear alongside the text without loading any artwork.',
      'The technologist 👩‍💻 should appear as one emoji, not as a person and a separate laptop.',
    ],
    controls: [],
  },
];

export function getExample(id: string) {
  return examples.find((example) => example.id === id);
}

export function imagePath(id: string, values: Record<string, string>) {
  const params = new URLSearchParams(values);
  const path =
    id === 'article'
      ? `/og/article/${encodeURIComponent(params.get('slug') ?? 'hello')}`
      : `/og/${id}`;
  if (id === 'article') {
    params.delete('slug');
  }
  return `${path}${params.size ? `?${params}` : ''}`;
}
