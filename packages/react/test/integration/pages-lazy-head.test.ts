import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const NAMES = ['Dropped', 'Element', 'First', 'Late', 'Main', 'Slow', 'Stuck', 'Thrown', 'Wait'];

/** Each lazy component comes from a glob and links `.<name>-marker` as `lazy-<name>` renders. */
const parts = Object.fromEntries(
  NAMES.flatMap((name) => [
    [`src/parts/${name}.css`, `.${name}-marker { color: rgb(1, 2, 3); }\n`],
    [
      `src/parts/${name}.tsx`,
      `import './${name}.css';\nexport default function ${name}() {\n  return <p className="${name}-marker">lazy-${name}</p>;\n}\n`,
    ],
  ]),
);

function page(declarations: string, body: string): string {
  return `import { lazy, Suspense } from 'react';
const files = import.meta.glob('../src/parts/*.tsx');
const load = (name) => files[\`../src/parts/\${name}.tsx\`]();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
${declarations}
export default function Page() {
  return <main>page content${body}</main>;
}
`;
}

/** Keeps the response open for a while after the head is sent. */
const DEFER = `import { defineHandler, defer } from 'void';

export const loader = defineHandler(() => ({
  later: defer(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    return 'later';
  }),
}));
`;

const WAITS = `const Wait = lazy(async () => {
  await sleep(40);
  return import('../src/parts/Wait.tsx');
});`;

/** Takes longer than the head waits for it. */
const SLOW = `const Slow = lazy(async () => {
  await sleep(1500);
  return load('Slow');
});`;

const FILES = {
  'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { voidPlugin } from 'void';
export default { plugins: [voidPlugin(), voidReact()] };
`,
  ...parts,
  'pages/index.tsx': `export default function Index() {\n  return <main>index</main>;\n}\n`,
  // React drops the fallback without an error when \`First\` renders before it has loaded.
  'pages/dropped.tsx': page(
    `const First = lazy(() => load('First'));
const Dropped = lazy(async () => {
  const module = await load('Dropped');
  await sleep(100);
  return module;
});`,
    `<Suspense fallback={<Dropped />}><First /></Suspense>`,
  ),
  'pages/stuck.tsx': page(
    `const Stuck = lazy(async () => (await Promise.all([load('Stuck'), new Promise(() => {})]))[0]);`,
    `<Suspense fallback={<p>stuck fallback</p>}><Stuck /></Suspense>`,
  ),
  'pages/wait.tsx': page(WAITS, `<Suspense fallback={<p>waiting</p>}><Wait /></Suspense>`),
  'pages/wait-deferred.tsx': page(WAITS, `<Suspense fallback={<p>waiting</p>}><Wait /></Suspense>`),
  'pages/wait-deferred.server.ts': DEFER,
  // \`Late\` starts to load after the component did, while the response is still open.
  'pages/late.tsx': page(
    `const Main = lazy(() => {
  const main = load('Main');
  void main.then(() => sleep(100)).then(() => load('Late'));
  return main;
});`,
    `<Main />`,
  ),
  'pages/late.server.ts': DEFER,
  // Each has its own component, since the first request decides how it loads.
  'pages/checked.tsx': page(SLOW, `<Suspense fallback={<p>waiting</p>}><Slow /></Suspense>`),
  'pages/left.tsx': page(SLOW, `<Suspense fallback={<p>waiting</p>}><Slow /></Suspense>`),
  'pages/stored.tsx': page(SLOW, `<Suspense fallback={<p>waiting</p>}><Slow /></Suspense>`),
  'pages/stored.server.ts': `export const revalidate = 60;\n`,
  'pages/throws.tsx': page(
    `let attempts = 0;
const Thrown = lazy(() => {
  if (attempts++ === 0) {
    throw new Error('first attempt');
  }
  return load('Thrown');
});`,
    `<Thrown />`,
  ),
  'pages/element.tsx': page(
    `const element = lazy(async () => {
  const { default: Element } = await load('Element');
  return { default: <Element /> };
});`,
    `<Suspense>{element}</Suspense>`,
  ),
};

/** What a page's first answer holds, up to \`until\`. A page whose component never loads stays open. */
async function readPage(url: string, until = '</html>') {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let html = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    html += value;
    if (html.includes(until)) {
      await reader.cancel();
      break;
    }
  }
  const head = html.slice(0, html.indexOf('</head>'));
  const styles = [...head.matchAll(/<style[^>]*>([^<]*)<\/style>/g)].map((match) => match[1]);
  for (const [, href] of head.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)) {
    styles.push(await (await fetch(new URL(href, url))).text());
  }
  return {
    status: response.status,
    html,
    styled: NAMES.filter((name) => styles.join('\n').includes(`.${name}-marker`)),
  };
}

describe("React's head wait for lazy components", () => {
  let root: string;
  let cleanup: () => Promise<void>;
  let prerenderedHtml: string;
  let prerenderedCss: string;

  beforeAll(async () => {
    ({ root, cleanup } = await createIsolatedPlayground(
      fileURLToPath(new URL('../../../..', import.meta.url)),
      'playground/react-pages',
    ));
    await Promise.all(
      ['db', 'middleware', 'pages', 'public', 'routes', 'src', 'void.config.ts'].map(
        async (path) => {
          await rm(join(root, path), { recursive: true, force: true });
        },
      ),
    );
    const write = async (files: Record<string, string>) => {
      await Promise.all(
        Object.entries(files).map(async ([path, contents]) => {
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(join(root, path), contents);
        }),
      );
    };
    const build = async () => await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });

    // A prerendered page keeps its first answer for every visitor.
    const {
      'vite.config.ts': viteConfig,
      'pages/index.tsx': index,
      'pages/wait.tsx': wait,
    } = FILES;
    await write({
      ...parts,
      'vite.config.ts': viteConfig,
      'pages/index.tsx': index,
      'pages/wait.tsx': wait,
      'void.config.ts': `export default { output: 'static' };\n`,
    });
    await build();
    prerenderedHtml = await readFile(join(root, 'dist/client/wait.html'), 'utf8');
    const hrefs = [...prerenderedHtml.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(
      ([, href]) => href,
    );
    const css = await Promise.all(
      hrefs.map((href) => readFile(join(root, 'dist/client', href), 'utf8')),
    );
    prerenderedCss = css.join('\n');

    await rm(join(root, 'void.config.ts'));
    await rm(join(root, 'dist'), { recursive: true, force: true });
    await write(FILES);
    await build();
  }, 120_000);

  afterAll(async () => {
    await cleanup?.();
  });

  it('prerenders a component whose factory waits before its import() with its styles', () => {
    expect(prerenderedCss).toContain('.Wait-marker');
    expect(prerenderedHtml).toContain('lazy-Wait');
    // Not in the hidden part that React moves into place with a script.
    expect(prerenderedHtml).not.toContain('<div hidden');
  });

  describe.each(['preview', 'dev'] as const)('%s', (mode) => {
    let child: ReturnType<typeof spawnFixtureServer> | undefined;
    let base: string;

    beforeAll(async () => {
      ({ base } = await startServer(
        (port) => (child = spawnFixtureServer(root, mode, port)),
        60_000,
      ));
    }, 90_000);

    afterAll(async () => {
      if (child) {
        await killChild(child);
      }
    });

    it('answers when React drops a lazy fallback that is still loading', async () => {
      for (const { status, html, styled } of [
        await readPage(`${base}/dropped`),
        await readPage(`${base}/dropped`),
      ]) {
        expect(status).toBe(200);
        expect(html).toContain('lazy-First');
        expect(styled).toContain('First');
      }
    });

    it('sends the page when a factory imports and then never settles', async () => {
      for (const { status, html } of [
        await readPage(`${base}/stuck`, 'stuck fallback'),
        await readPage(`${base}/stuck`, 'stuck fallback'),
      ]) {
        expect(status).toBe(200);
        expect(html).toContain('page content');
      }
    });

    it('sends a component whose factory waits first in the first answer, with its styles', async () => {
      const first = await readPage(`${base}/wait-deferred`);
      expect(first.html).toContain('lazy-Wait');
      expect(first.styled).toEqual(['Wait']);
    });

    it.each([
      ['a HEAD request', '/checked', () => ({ method: 'HEAD' })],
      ['a visitor who leaves', '/left', () => ({ signal: AbortSignal.timeout(200) })],
    ])('keeps loading a component after %s', async (_first, path, init) => {
      await fetch(base + path, init())
        .then(async (response) => await response.text())
        .catch(() => {});
      // This one can reach the component while it loads, and gives up on its CSS after a second.
      expect((await readPage(base + path)).html).toContain('lazy-Slow');
      const later = await readPage(base + path);
      expect(later.html).toContain('lazy-Slow');
      expect(later.styled).toEqual(['Slow']);
    });

    // The dev server stores no pages.
    it.runIf(mode === 'preview')('waits longer for a page the edge cache keeps', async () => {
      const first = await readPage(`${base}/stored`);
      expect(first.html).toContain('lazy-Slow');
      expect(first.styled).toEqual(['Slow']);
    });

    it('leaves out what loads after the component did', async () => {
      expect((await readPage(`${base}/late`)).styled).toEqual(['Main']);
      expect((await readPage(`${base}/late`)).styled).toEqual(['Main']);
    });

    it('runs a factory that threw again', async () => {
      await readPage(`${base}/throws`);
      const second = await readPage(`${base}/throws`);
      expect(second.status).toBe(200);
      expect(second.html).toContain('lazy-Thrown');
      expect(second.styled).toEqual(['Thrown']);
    });

    it('renders a factory that resolves to an element', async () => {
      const { html, styled } = await readPage(`${base}/element`);
      expect(html).toContain('lazy-Element');
      expect(styled).toEqual(['Element']);
    });
  });
});
