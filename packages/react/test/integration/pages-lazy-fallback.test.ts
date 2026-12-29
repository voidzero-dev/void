import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, assert, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

// Adapter packages typecheck their tests without Void's Worker types, so load the test app at
// runtime instead of importing its types.
const { createTestApp } = (await import(
  join(import.meta.dirname, '../../../void/src/testing/index.ts')
)) as {
  createTestApp: (options: {
    root: string;
  }) => Promise<AsyncDisposable & { url: URL; fetch: (path: string) => Promise<Response> }>;
};

function suspensePage(directory: string) {
  return `import { lazy, Suspense } from 'react';

const Content = lazy(() => import('../src/${directory}/Content.tsx'));
const Skeleton = lazy(() => import('../src/${directory}/Skeleton.tsx'));

export default function SuspensePage() {
  return <main><Suspense fallback={<Skeleton />}><Content /></Suspense></main>;
}
`;
}

const CONTENT = `import '../content.css';

export default function Content() {
  return <p className="content-marker">the content</p>;
}
`;
const SKELETON = `export default function Skeleton() {
  return <p>the skeleton</p>;
}
`;

const files = {
  'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { voidPlugin } from 'void';
export default { plugins: [voidPlugin(), voidReact()] };
`,
  'pages/index.tsx': `export default function IndexPage() {
  return <main>index</main>;
}
`,
  'src/content.css': '.content-marker { color: rgb(1, 2, 3); }\n',
  // Both load in the same time.
  'pages/plain.tsx': suspensePage('plain'),
  'src/plain/Content.tsx': CONTENT,
  'src/plain/Skeleton.tsx': SKELETON,
  // The fallback finishes loading after the content.
  'pages/slower.tsx': suspensePage('slower'),
  'src/slower/Content.tsx': CONTENT,
  'src/slower/Skeleton.tsx': `await import('./Content.tsx');

${SKELETON}`,
};

const routes = ['/plain', '/slower'];

// Pages that a static build can't finish or shouldn't wait for.
const serverFiles = {
  // Its data takes 20 seconds, so the head must not wait for the whole render.
  'pages/streamed.tsx': `import { lazy, Suspense, use } from 'react';

const Content = lazy(() => import('../src/streamed/Content.tsx'));

function Later({ later }: { later: Promise<string> }) {
  return <p>{use(later)}</p>;
}

export default function StreamedPage() {
  const later = new Promise<string>((resolve) => setTimeout(resolve, 20_000, 'later'));
  return (
    <main>
      <Content />
      <Suspense fallback={<p>loading</p>}><Later later={later} /></Suspense>
    </main>
  );
}
`,
  'src/streamed/Content.tsx': CONTENT,
  'pages/failing.tsx': suspensePage('failing'),
  'src/failing/Content.tsx': `throw new Error('broken module');
export default function Content() {
  return null;
}
`,
  'src/failing/Skeleton.tsx': `await import('../plain/Skeleton.tsx');

${SKELETON}`,
};

async function createApp(appFiles: Record<string, string>) {
  const app = await createIsolatedPlayground(
    fileURLToPath(new URL('../../../..', import.meta.url)),
    'playground/react-pages',
  );
  await Promise.all(
    ['db', 'middleware', 'pages', 'public', 'routes', 'src', 'void.config.ts'].map(async (path) => {
      await rm(join(app.root, path), { recursive: true, force: true });
    }),
  );
  await Promise.all(
    Object.entries(appFiles).map(async ([path, contents]) => {
      await mkdir(dirname(join(app.root, path)), { recursive: true });
      await writeFile(join(app.root, path), contents);
    }),
  );
  return app;
}

function expectContent(html: string) {
  expect(html).toContain('the content');
  expect(html).not.toContain('the skeleton');
}

describe('a lazy component as a Suspense fallback', () => {
  let root: string;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    ({ root, cleanup } = await createApp({ ...files, ...serverFiles }));
    await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  }, 120_000);

  afterAll(async () => {
    await cleanup?.();
  });

  it.each(routes)('renders the content on the first request of %s in a Worker', async (path) => {
    await using app = await createTestApp({ root });
    const response = await app.fetch(path);
    const html = await response.text();
    expect(response.status, html).toBe(200);
    expectContent(html);
    expect(html.slice(0, html.indexOf('</head>'))).toMatch(/<link rel="stylesheet"/);
  });

  it.each(['/streamed', '/failing'])('sends the head of %s without waiting', async (path) => {
    await using app = await createTestApp({ root });
    // Compression would hold the head back until more of the page follows.
    const response = await fetch(new URL(path, app.url), {
      headers: { 'Accept-Encoding': 'identity' },
      signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBe(200);
    const body = response.body?.pipeThrough(new TextDecoderStream());
    assert(body, 'the page has a body');
    const reader = body.getReader();
    let html = '';
    while (!html.includes('</head>')) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      html += value;
    }
    await reader.cancel();
  });

  it('renders the content on the first request in vp dev', async () => {
    let child: ReturnType<typeof spawnFixtureServer> | undefined;
    try {
      const server = await startServer(
        (port) => (child = spawnFixtureServer(root, 'dev', port)),
        60_000,
      );
      for (const path of routes) {
        const response = await fetch(`${server.base}${path}`);
        const html = await response.text();
        expect(response.status, html).toBe(200);
        expectContent(html);
      }
    } finally {
      if (child) {
        await killChild(child);
      }
    }
  }, 90_000);

  it('renders the content in a static build', async () => {
    const app = await createApp({
      ...files,
      'void.config.ts': `export default { output: 'static' };\n`,
    });
    try {
      await execFileAsync('vp', ['build'], { cwd: app.root, stdio: 'pipe' });
      const output = join(app.root, 'dist');
      const pages = (await readdir(output, { recursive: true, encoding: 'utf8' })).filter((file) =>
        /(plain|slower)(\.html|[\\/]index\.html)$/.test(file),
      );
      expect(pages).toHaveLength(routes.length);
      for (const page of pages) {
        expectContent(await readFile(join(output, page), 'utf8'));
      }
    } finally {
      await app.cleanup();
    }
  }, 120_000);
});
