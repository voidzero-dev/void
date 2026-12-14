import { describe, expect, it } from 'vite-plus/test';
import { patternToRegex } from '../../src/pages/manifest.ts';
import { compareRouteSpecificity } from '../../src/router/route-order.ts';
import { parseRouteSegment } from '../../src/shared/route-segment.ts';

function route(pattern: string) {
  return {
    pattern,
    catchAll: pattern.split('/').some((segment) => parseRouteSegment(segment).kind === 'rest'),
  };
}

function matches(pattern: string, url: string): boolean {
  return new RegExp(patternToRegex(pattern).slice(1, -1)).test(url);
}

describe('compareRouteSpecificity', () => {
  it.each([
    // A static segment beats a dynamic one, wherever it is
    ['/users/:id', '/:lang/about', '/users/about'],
    ['/users/new/:tab', '/users/:id/edit', '/users/new/edit'],
    ['/:lang/about', '/:lang/:slug', '/en/about'],
    ['/about', '/:slug', '/about'],
    // Parameter names never decide
    ['/:lang/about', '/:category/:item', '/fr/about'],
    ['/:z/about', '/:a/:b', '/fr/about'],
    // A plain parameter beats a catch-all, and catch-alls come last
    ['/docs/:path{.+}', '/:slug{.+}', '/docs/intro'],
    ['/:lang/:path{.+}', '/:slug{.+}', '/fr/team/jobs'],
    ['/:lang/:slug', '/docs/:path{.+}', '/docs/intro'],
    ['/files/:name', '/files/*', '/files/a'],
    // Fixed text around a param ranks between a static segment and a plain param
    ['/~me', '/~[username]', '/~me'],
    ['/~[username]', '/:slug', '/~ada'],
    ['/posts/[id].json', '/posts/:id', '/posts/a.json'],
    ['/~[username]/about', '/:slug/about', '/~ada/about'],
    ['/~[username]/:tab', '/:lang/about', '/~ada/about'],
    // More fixed text wins
    ['/~x[username]', '/~[username]', '/~xy'],
    ['/[id].tar.gz', '/[id].gz', '/a.tar.gz'],
  ])('ranks %s ahead of %s, which both match %s', (specific, general, url) => {
    expect(matches(specific, url)).toBe(true);
    expect(matches(general, url)).toBe(true);
    for (const routes of [
      [route(specific), route(general)],
      [route(general), route(specific)],
    ]) {
      expect(routes.sort(compareRouteSpecificity).map((r) => r.pattern)).toEqual([
        specific,
        general,
      ]);
    }
  });

  it('gives the same order for any input order', () => {
    const patterns = [
      '/',
      '/zzz',
      '/files/a*b',
      '/:lang',
      '/:lang/about',
      '/:lang/:slug',
      '/:category/:item',
      '/users/:id',
      '/users/:id/edit',
      '/users/new/:tab',
      '/~[user]',
      '/[id].json',
      '/~x[user]',
      '/[a]~',
      '/~[user]/:tab',
      '/docs/:path{.+}',
      '/:lang/:path{.+}',
      '/:slug{.+}',
      '/*',
    ];
    const expected = [
      // Fully static routes first, so Pages can look them up exactly
      '/',
      '/files/a*b',
      '/zzz',
      '/users/new/:tab',
      '/users/:id',
      '/users/:id/edit',
      '/[id].json',
      '/~x[user]',
      '/[a]~',
      '/~[user]',
      '/~[user]/:tab',
      '/:lang',
      '/:lang/about',
      '/:category/:item',
      '/:lang/:slug',
      // Catch-all routes last
      '/docs/:path{.+}',
      '/:lang/:path{.+}',
      '/*',
      '/:slug{.+}',
    ];
    for (let shift = 0; shift < patterns.length; shift++) {
      const rotated = [...patterns.slice(shift), ...patterns.slice(0, shift)];
      expect(rotated.reverse().map(route).sort(compareRouteSpecificity)).toEqual(
        expected.map(route),
      );
    }
  });
});
