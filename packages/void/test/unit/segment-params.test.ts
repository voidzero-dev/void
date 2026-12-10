import { Hono } from 'hono';
import { RegExpRouter } from 'hono/router/reg-exp-router';
import { TrieRouter } from 'hono/router/trie-router';
import { validator } from 'hono/validator';
import { describe, expect, it } from 'vite-plus/test';
import { patternToRegex } from '../../src/pages/manifest.ts';
import { decodePagePath } from '../../src/pages/url.ts';
import { addSegmentParams, honoRoutePath } from '../../src/router/compile.ts';
import { compareRouteSpecificity } from '../../src/router/route-order.ts';
import type { SegmentParams } from '../../src/runtime/routing/segment-params.ts';
import { stripSegmentParams } from '../../src/runtime/routing/segment-params.ts';
import { parseRouteSegment } from '../../src/shared/route-segment.ts';

const PATTERNS = [
  '/:slug',
  '/~[username]',
  '/~me',
  '/~x[username]',
  '/posts/:id',
  '/posts/[id].json',
  '/v[major]-beta/:id',
  '/files/a.b[name]+(c)',
];

const routes = PATTERNS.map((pattern) => ({
  pattern,
  catchAll: pattern.split('/').some((segment) => parseRouteSegment(segment).kind === 'rest'),
})).sort(compareRouteSpecificity);

type Match = { pattern: string; params: Record<string, string> } | null;

/** The client's first match, with the params its capture groups read. */
function clientMatch(path: string): Match {
  const decoded = decodePagePath(path);
  for (const { pattern } of routes) {
    const match = new RegExp(patternToRegex(pattern).slice(1, -1)).exec(decoded);
    if (match) {
      const names = pattern
        .split('/')
        .map(parseRouteSegment)
        .flatMap((segment) => (segment.kind === 'static' ? [] : [segment.name ?? '*']));
      return {
        pattern,
        params: Object.fromEntries(names.map((name, index) => [name, match[index + 1]])),
      };
    }
  }
  return null;
}

function serverApp(router: 'default' | 'trie' | 'reg-exp', patterns = routes) {
  const app =
    router === 'default'
      ? new Hono()
      : new Hono({ router: router === 'trie' ? new TrieRouter() : new RegExpRouter() });
  const segmentParams: SegmentParams = {};
  app.use(async (c, next) => {
    stripSegmentParams(c, segmentParams);
    await next();
  });
  for (const { pattern } of patterns) {
    addSegmentParams(segmentParams, pattern);
    const path = honoRoutePath(pattern);
    // Middleware on the same path reads the same params as the handler.
    app.use(path, async (c, next) => {
      c.header('x-middleware-params', JSON.stringify(c.req.param()));
      await next();
    });
    app.get(
      path,
      validator('param', (value) => value),
      (c) => c.json({ pattern, params: c.req.param(), valid: c.req.valid('param') }),
    );
  }
  return app;
}

const URLS = [
  '/~ada',
  '/~me',
  '/~xy',
  '/~x',
  '/~',
  '/ada',
  '/%7Eada',
  '/~caf%C3%A9',
  '/posts/a.json',
  '/posts/a.b.json',
  '/posts/.json',
  '/posts/a',
  '/v2-beta/x',
  '/v-beta/x',
  '/files/a.b1+(c)',
  '/files/axb1+(c)',
];

// Generated apps use Hono's default router, which falls back to the trie router when
// the RegExp router rejects a route set, as it does this one.
describe.each(['default', 'trie'] as const)('mixed segments with the %s router', (router) => {
  it.each(URLS)('agrees with the client on %s', async (url) => {
    const response = await serverApp(router).request(url);
    const expected = clientMatch(url);
    if (!expected) {
      expect(response.status).toBe(404);
      return;
    }
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...expected, valid: expected.params });
    expect(JSON.parse(response.headers.get('x-middleware-params') ?? '')).toEqual(expected.params);
  });
});

// The RegExp router only accepts a regex param without sibling routes.
it('matches mixed segments with the RegExp router when it accepts the routes', async () => {
  const app = serverApp('reg-exp', [{ pattern: '/~[username]/[id].json', catchAll: false }]);
  expect(await (await app.request('/~ada/7.json')).json()).toEqual({
    pattern: '/~[username]/[id].json',
    params: { username: 'ada', id: '7' },
    valid: { username: 'ada', id: '7' },
  });
  expect((await app.request('/~/7.json')).status).toBe(404);
  expect((await app.request('/~ada/7')).status).toBe(404);
});

describe('mixed segment matches', () => {
  it.each([
    ['/~ada', '/~[username]', { username: 'ada' }],
    ['/~me', '/~me', {}],
    ['/ada', '/:slug', { slug: 'ada' }],
    ['/~', '/:slug', { slug: '~' }],
    ['/~xy', '/~x[username]', { username: 'y' }],
    ['/~x', '/~[username]', { username: 'x' }],
    ['/~caf%C3%A9', '/~[username]', { username: 'café' }],
    ['/posts/a.b.json', '/posts/[id].json', { id: 'a.b' }],
    ['/posts/.json', '/posts/:id', { id: '.json' }],
    ['/files/a.b1+(c)', '/files/a.b[name]+(c)', { name: '1' }],
  ])('matches %s with %s', (url, pattern, params) => {
    expect(clientMatch(url)).toEqual({ pattern, params });
  });
});
