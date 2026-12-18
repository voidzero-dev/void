import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { generateComponentManifest } from '../../src/pages/manifest.ts';
import { matchPage, registerPageMatcher } from '../../src/pages/match.ts';
import type { RouteMatcher } from '../../src/pages/match.ts';
import { clientRoutingRules } from '../../src/pages/plugin.ts';
import { scanPages } from '../../src/pages/scan.ts';

const TMP = await packageFixturePath(import.meta.dirname, '__tmp_pages_match__');

const PAGES = [
  'index.tsx',
  'about.tsx',
  'people/[username].tsx',
  'people/[username]/settings.tsx',
  '(tools)/convert/to-[currency].tsx',
  'docs/[...path].tsx',
  'files/[...].tsx',
  'v[version].json.tsx',
];

let matcher: RouteMatcher;

beforeAll(async () => {
  await rm(TMP, { recursive: true, force: true });
  await Promise.all(
    PAGES.map(async (file) => {
      const path = join(TMP, 'pages', file);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, 'export default function Page() { return null; }');
    }),
  );
  const scan = await scanPages(TMP);
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated manifest.
  matcher = new Function(
    `${generateComponentManifest(scan, '/project/pages')}\nreturn __voidMatchRoute;`,
  )() as RouteMatcher;
});

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function register(routing: Parameters<typeof clientRoutingRules>[0] = {}): void {
  registerPageMatcher(matcher, clientRoutingRules(routing));
}

describe('matchPage', () => {
  it('resolves a rewritten path with its query and hash', () => {
    register({ rewrites: { '/~:username': '/people/:username' } });
    const expected = { pattern: '/people/[username]', params: { username: 'jdoe' } };
    expect(matchPage('/~jdoe?tab=x')).toEqual(expected);
    expect(matchPage('/~jdoe?tab=x#bio')).toEqual(expected);
    expect(matchPage('/~jdoe')).toEqual(expected);
    // The rewrite's destination is not matched again, and the source is not a page.
    expect(matchPage('/people/jdoe/settings')).toEqual({
      pattern: '/people/[username]/settings',
      params: { username: 'jdoe' },
    });
  });

  it('matches a production URL on a listed origin', () => {
    register({ rewrites: { '/~:username': '/people/:username' } });
    const expected = { pattern: '/people/[username]', params: { username: 'jdoe' } };
    expect(matchPage('https://example.com/~jdoe', { origins: ['https://example.com'] })).toEqual(
      expected,
    );
    expect(
      matchPage(new URL('https://example.com/~jdoe?x=1#y'), { origins: ['https://example.com/'] }),
    ).toEqual(expected);
    expect(matchPage('https://example.com/~jdoe')).toBeNull();
    expect(
      matchPage('https://other.example/~jdoe', { origins: ['https://example.com'] }),
    ).toBeNull();
    expect(matchPage('//example.com/~jdoe')).toBeNull();
    // The server has no origin of its own, so its placeholder is not one.
    expect(matchPage('http://localhost/~jdoe')).toBeNull();
    expect(matchPage(new URL('http://localhost/~jdoe'))).toBeNull();
    expect(matchPage('http://localhost/~jdoe', { origins: ['http://localhost'] })).toEqual(
      expected,
    );
    // Spellings that name a host aren't paths, even when the host is the placeholder.
    const hostHrefs = [
      '//localhost/~jdoe',
      String.raw`/\localhost/~jdoe`,
      String.raw`\\localhost\~jdoe`,
      ' //localhost/~jdoe',
      '\t//localhost/~jdoe',
      '//LOCALHOST:80/~jdoe',
      'http:/~jdoe',
      'http:~jdoe',
      'HTTP:/~jdoe',
      String.raw`http:\~jdoe`,
    ];
    expect(Object.fromEntries(hostHrefs.map((href) => [href, matchPage(href)]))).toEqual(
      Object.fromEntries(hostHrefs.map((href) => [href, null])),
    );
    expect(matchPage('//localhost/~jdoe', { origins: ['http://localhost'] })).toEqual(expected);
    expect(matchPage('mailto:jdoe@example.com')).toBeNull();
  });

  it('applies host-scoped rules to the URL host', () => {
    register({ rewrites: { 'https://docs.example.com/*': '/docs/:splat' } });
    expect(
      matchPage('https://docs.example.com/intro/start', { origins: ['https://docs.example.com'] }),
    ).toEqual({
      pattern: '/docs/[...path]',
      params: { path: 'intro/start' },
    });
    expect(matchPage('/intro')).toBeNull();
  });

  it('matches the current origin in the browser', () => {
    vi.stubGlobal('location', new URL('http://localhost:5173/about'));
    register({ rewrites: { '/~:username': '/people/:username' } });
    expect(matchPage('http://localhost:5173/~jdoe')).toEqual({
      pattern: '/people/[username]',
      params: { username: 'jdoe' },
    });
    // Relative to the current page.
    expect(matchPage('people/jdoe')).toEqual({
      pattern: '/people/[username]',
      params: { username: 'jdoe' },
    });
    expect(matchPage('http://localhost:4173/~jdoe')).toBeNull();
  });

  it('matches only the current or an explicitly listed Capacitor host', () => {
    vi.stubGlobal('location', new URL('capacitor://localhost/about'));
    register();
    const about = { pattern: '/about', params: {} };
    expect(matchPage('/about')).toEqual(about);
    expect(matchPage('capacitor://localhost/about')).toEqual(about);
    expect(matchPage('capacitor://other/about')).toBeNull();
    expect(matchPage('capacitor://other/about', { origins: ['capacitor://other'] })).toEqual(about);
    expect(matchPage('https://localhost/about')).toBeNull();
  });

  it('returns catch-all params as the matched path, and decodes params', () => {
    register();
    expect(matchPage('/docs/guide/intro')).toEqual({
      pattern: '/docs/[...path]',
      params: { path: 'guide/intro' },
    });
    expect(matchPage('/files/a/b')).toEqual({ pattern: '/files/[...]', params: {} });
    expect(matchPage('/people/caf%C3%A9%20au%2Flait')).toEqual({
      pattern: '/people/[username]',
      params: { username: 'café au/lait' },
    });
    // Like a loader's param, each valid run of escapes decodes on its own.
    expect(matchPage('/people/a%2Fb%E0')).toEqual({
      pattern: '/people/[username]',
      params: { username: 'a/b%E0' },
    });
    expect(matchPage('/convert/to-eur')).toEqual({
      pattern: '/convert/to-[currency]',
      params: { currency: 'eur' },
    });
    expect(matchPage('/v2.json')).toEqual({
      pattern: '/v[version].json',
      params: { version: '2' },
    });
    expect(matchPage('/')).toEqual({ pattern: '/', params: {} });
    expect(matchPage('/about?x=1')).toEqual({ pattern: '/about', params: {} });
  });

  it('returns null for API routes, redirects and unmatched paths', () => {
    register({
      redirects: { '/old/:username': '/people/:username' },
      rewrites: { '/~:username': '/people/:username' },
    });
    expect(matchPage('/api/users')).toBeNull();
    expect(matchPage('/people/jdoe/missing')).toBeNull();
    // The server answers a redirect itself, so no page renders for it.
    expect(matchPage('/old/jdoe')).toBeNull();
  });

  it('names the missing router when nothing registered a matcher', () => {
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('void.pages.matcher')];
    expect(() => matchPage('/about')).toThrow('not while its modules load');
    // An island page's browser code has no pages client router.
    vi.stubGlobal('location', new URL('http://localhost:5173/blog'));
    expect(() => matchPage('/about')).toThrow('Pages client router');
  });
});
