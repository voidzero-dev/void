import type { ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { launchPagesBrowser } from '../../../../test/pages-browser.ts';
import { renderVoidConfig } from '../../../void/src/config-write.ts';
import { readConfig } from '../../../void/src/config.ts';

type Match = { pattern: string; params: Record<string, string> } | null;

declare global {
  interface Window {
    __matchPage?: (href: string, options?: { origins?: Array<string> }) => Match;
  }
}

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const ORIGINS = ['https://example.com'];

// [href, expected match] for the browser, the worker, and the server render.
const CASES: Array<[string, Match]> = [
  ['/~jdoe?tab=x', { pattern: '/people/[username]', params: { username: 'jdoe' } }],
  ['https://example.com/~jdoe', { pattern: '/people/[username]', params: { username: 'jdoe' } }],
  [
    '/@jdoe/settings#email',
    { pattern: '/people/[username]/settings', params: { username: 'jdoe' } },
  ],
  ['/d/guide/intro?x=1', { pattern: '/docs/[...path]', params: { path: 'guide/intro' } }],
  ['/people/caf%C3%A9', { pattern: '/people/[username]', params: { username: 'café' } }],
  ['/users/7', { pattern: '/users/[id]', params: { id: '7' } }],
  ['/api/health', null],
  ['/old-profile', null],
  ['https://elsewhere.test/~jdoe', null],
];

const PROBE_PAGE = `import { useEffect, useState } from 'react';
import { matchPage } from '@void/react';

const CASES = ${JSON.stringify(CASES.map(([href]) => href))};

export default function MatchProbe() {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    window.__matchPage = matchPage;
    setHydrated(true);
  }, []);
  const matches = CASES.map((href) => matchPage(href, { origins: ${JSON.stringify(ORIGINS)} }));
  return <pre id="matches" data-hydrated={String(hydrated)}>{JSON.stringify(matches)}</pre>;
}
`;

const MATCH_ROUTE = `import { defineHandler, matchPage } from 'void';

export const GET = defineHandler((c) => ({
  match: matchPage(c.req.query('href') ?? '', { origins: ${JSON.stringify(ORIGINS)} }),
}));
`;

let fixture: IsolatedPlayground;
let browser: Browser;

async function write(path: string, content: string): Promise<void> {
  const file = join(fixture.root, path);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, content);
}

beforeAll(async () => {
  fixture = await createIsolatedPlayground(ROOT, 'playground/react-pages');
  const config = readConfig(fixture.root);
  await writeFile(
    join(fixture.root, 'void.config.ts'),
    renderVoidConfig({
      ...config,
      routing: {
        ...config.routing,
        redirects: { '/old-profile': '/people/jdoe' },
        rewrites: {
          '/~:username': '/people/:username',
          '/@:username/settings': '/people/:username/settings',
          '/d/*': '/docs/:splat',
        },
      },
    }),
  );
  const page = 'export default function Page() { return <h1>Page</h1>; }';
  await write('pages/people/[username].tsx', page);
  await write('pages/people/[username]/settings.tsx', page);
  await write('pages/docs/[...path].tsx', page);
  await write('pages/match-probe.tsx', PROBE_PAGE);
  await write('routes/api/match.ts', MATCH_ROUTE);
  browser = await launchPagesBrowser();
});

afterAll(async () => {
  await browser?.close();
  await fixture?.cleanup();
});

function defineMatchTests(getBase: () => string) {
  it('matches in a worker route', async () => {
    const results = await Promise.all(
      CASES.map(async ([href]) => {
        const response = await fetch(`${getBase()}/api/match?href=${encodeURIComponent(href)}`);
        expect(response.status).toBe(200);
        return ((await response.json()) as { match: unknown }).match;
      }),
    );
    expect(results).toEqual(CASES.map(([, expected]) => expected));
  });

  it('matches in the server render and in the browser', async () => {
    const page = await browser.newPage();
    try {
      const response = await fetch(`${getBase()}/match-probe`);
      const html = await response.text();
      const ssr = html.match(/<pre id="matches"[^>]*>([^<]*)<\/pre>/);
      expect(JSON.parse(ssr![1].replaceAll('&quot;', '"'))).toEqual(
        CASES.map(([, expected]) => expected),
      );

      await page.goto(`${getBase()}/match-probe`);
      await page.locator('#matches[data-hydrated="true"]').waitFor();
      const browserResults = await page.evaluate(
        ({ hrefs, origins }) => hrefs.map((href) => window.__matchPage!(href, { origins })),
        { hrefs: CASES.map(([href]) => href), origins: ORIGINS },
      );
      expect(browserResults).toEqual(CASES.map(([, expected]) => expected));
      // The page's own origin needs no listing in the browser.
      expect(
        await page.evaluate(() => window.__matchPage!(new URL('/~jdoe', location.href).href)),
      ).toEqual({ pattern: '/people/[username]', params: { username: 'jdoe' } });
    } finally {
      await page.close();
    }
  });
}

describe('matchPage (dev)', { retry: 2 }, () => {
  let child: ChildProcess | undefined;
  let base = '';

  beforeAll(async () => {
    const server = await startServer(
      (port) => (child = spawnFixtureServer(fixture.root, 'dev', port)),
      60_000,
    );
    base = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  defineMatchTests(() => base);
});

describe('matchPage (preview)', { retry: 2 }, () => {
  let child: ChildProcess | undefined;
  let base = '';

  beforeAll(async () => {
    await execFileAsync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
    const server = await startServer(
      (port) => (child = spawnFixtureServer(fixture.root, 'preview', port)),
      30_000,
    );
    base = server.base;
  });

  afterAll(async () => {
    if (child) {
      await killChild(child);
    }
  });

  defineMatchTests(() => base);
});
