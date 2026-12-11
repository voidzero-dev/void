import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { generateComponentManifest } from '../../src/pages/manifest.ts';
import { matchPage, registerPageMatcher } from '../../src/pages/match.ts';
import type { RouteMatcher } from '../../src/pages/match.ts';
import { clientRoutingRules } from '../../src/pages/plugin.ts';
import { scanPages } from '../../src/pages/scan.ts';

const TMP = packageFixturePath(import.meta.dirname, '__tmp_pages_match__');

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
  rmSync(TMP, { recursive: true, force: true });
  for (const file of PAGES) {
    const path = join(TMP, 'pages', file);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'export default function Page() { return null; }');
  }
  const scan = await scanPages(TMP);
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated manifest.
  matcher = new Function(
    `${generateComponentManifest(scan, '/project/pages')}\nreturn __voidMatchRoute;`,
  )() as RouteMatcher;
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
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
});
