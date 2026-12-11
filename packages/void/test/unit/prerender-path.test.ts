import { describe, expect, it } from 'vite-plus/test';
import {
  buildPrerenderPath,
  buildPrerenderPaths,
} from '../../src/runtime/routing/prerender-path.ts';
import { collectPrerenderRoutePaths } from '../../src/runtime/routing/prerender-routes.ts';
import {
  normalizePrerenderPath,
  normalizePrerenderPaths,
} from '../../src/shared/prerender-routes.ts';

const FILE = 'pages/blog/[slug].server.ts';

describe('normalizePrerenderPath', () => {
  it.each([
    ['/', '/'],
    ['/café guide/', '/caf%C3%A9%20guide/'],
    ['/caf%C3%A9', '/caf%C3%A9'],
    ['/docs/a%3Fb%23c', '/docs/a%3Fb%23c'],
    ['/a/../b', '/b'],
    ['/__void/prerendered-page', '/__void/prerendered-page'],
  ])('normalizes %s to %s', (value, expected) => {
    expect(normalizePrerenderPath(value, FILE)).toBe(expected);
  });

  it.each([
    [null, 'expected a pathname string.'],
    ['about', '"about" must start with a single "/".'],
    ['//other/path', '"//other/path" must start with a single "/".'],
    ['/a/..//other', '"/a/..//other" resolves to a path starting with "//".'],
    ['/about?', '"/about?" cannot include a query string or fragment.'],
    ['/about#team', '"/about#team" cannot include a query string or fragment.'],
    [
      '/docs/../__void/%50rerendered/body.bin',
      '"/docs/../__void/%50rerendered/body.bin" is reserved for Void\'s build output.',
    ],
  ])('rejects %j with the source and reason', (value, reason) => {
    expect(() => normalizePrerenderPath(value, FILE)).toThrow(new TypeError(`${FILE}: ${reason}`));
  });
});

it('reports malformed SSR return values and the index of an invalid pathname', () => {
  const source = 'src/main.ssr.ts getPrerenderPaths()';
  expect(() => normalizePrerenderPaths('/about', source)).toThrow(
    `${source} must be an array of pathname strings.`,
  );
  expect(() => normalizePrerenderPaths(['/about', 42], source)).toThrow(
    `${source}[1]: expected a pathname string.`,
  );
});

it('rejects a page path provider returning a single params object', () => {
  expect(() => buildPrerenderPaths('/blog/:slug', { slug: 'hello' }, FILE)).toThrow(
    `${FILE} getPrerenderPaths() must return an array of param objects.`,
  );
});

describe('collectPrerenderRoutePaths', () => {
  const file = 'src/routes/[slug].ts';
  const load = async () => ({ getPrerenderPaths: () => [{ slug: 'café' }, { slug: 'café' }] });

  it('keeps one entry when a route lists a pathname twice', async () => {
    await expect(collectPrerenderRoutePaths([['/:slug', file, load]])).resolves.toEqual([
      { path: '/caf%C3%A9', route: encodeURIComponent(file) },
    ]);
  });

  it('names both source files claiming one normalized pathname', async () => {
    await expect(
      collectPrerenderRoutePaths([
        ['/:slug', file, load],
        ['/café', 'src/routes/café.ts'],
      ]),
    ).rejects.toThrow(
      `${file} and src/routes/café.ts both prerender "/caf%C3%A9". List it in only one route.`,
    );
  });

  it('names the source file when the provider does not return an array', async () => {
    await expect(
      collectPrerenderRoutePaths([
        // @ts-expect-error A JavaScript route can return an invalid value.
        ['/:slug', file, async () => ({ getPrerenderPaths: () => null })],
      ]),
    ).rejects.toThrow(`${file} getPrerenderPaths() must return an array of param objects.`);
  });
});

describe('buildPrerenderPath', () => {
  it.each([
    ['/blog/:slug', { slug: 'hello' }, '/blog/hello'],
    // A param name that is a prefix of another fills only its own segment.
    ['/u/:idx/:id', { id: '1', idx: '2' }, '/u/2/1'],
    ['/blog/:slug', { slug: 'a b?c#d' }, '/blog/a%20b%3Fc%23d'],
    ['/blog/:slug', { slug: 'café' }, '/blog/caf%C3%A9'],
    ['/posts/:id', { id: 42 }, '/posts/42'],
    ['/blog/:__proto__', { ['__proto__']: 'hello' }, '/blog/hello'],
    // Keys the pattern does not use are ignored.
    ['/blog/:slug', { slug: 'hello', title: 'Hello' }, '/blog/hello'],
    ['/docs/:slug{.+}', { slug: 'guides/a b' }, '/docs/guides/a%20b'],
    ['/files/*', { '*': 'a/b' }, '/files/a/b'],
    ['/~[username]', { username: 'ada' }, '/~ada'],
    ['/posts/[id].json', { id: 7 }, '/posts/7.json'],
  ])('builds %s from %j', (pattern, params, expected) => {
    expect(buildPrerenderPath(pattern, params, FILE, 0)).toBe(expected);
  });

  it.each([
    ['/blog/:slug', { slg: 'hello' }, 'Missing route param "slug".'],
    ['/blog/:slug', { slug: '' }, 'Route param "slug" must not be empty.'],
    ['/blog/:slug', { slug: '..' }, 'Route param "slug" cannot be "..";'],
    ['/docs/:slug{.+}', { slug: 'a/../b' }, 'Route param "slug" cannot be "..";'],
    [
      '/blog/:slug',
      { slug: 'x/y' },
      'Route param "slug" cannot contain "/". Use a catch-all page ([...slug]) for nested paths.',
    ],
    [
      '/~[username]',
      { username: 'a/b' },
      'Route param "username" cannot contain "/". Use a catch-all page ([...username]) for nested paths.',
    ],
    ['/~[username]', { username: null }, 'Route param "username" must be a string or number.'],
    ['/blog/:slug', { slug: true }, 'Route param "slug" must be a string or number.'],
    ['/docs/:slug{.+}', { slug: ['a', 'b'] }, 'Route param "slug" must be a string or number.'],
    ['/blog/:slug', 'hello', 'Expected an object of route params, got a string.'],
    ['/blog/:slug', null, 'Expected an object of route params, got null.'],
    ['/blog/:slug', ['hello'], 'Expected an object of route params, got an array.'],
  ])('rejects %s with %j', (pattern, params, message) => {
    expect(() => buildPrerenderPath(pattern, params, FILE, 2)).toThrow(
      `${FILE} getPrerenderPaths()[2]: ${message}`,
    );
  });
});
