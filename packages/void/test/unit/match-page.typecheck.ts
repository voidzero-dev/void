import { expectTypeOf } from 'vite-plus/test';
import { matchPage } from '../../src/pages/match.ts';

// What .void/routes.d.ts generates for a named param and an unnamed catch-all.
declare module 'void/routes' {
  interface PagePathMap {
    '/typed-match/[username]': 'username';
    '/typed-match-files/[...]': '*';
  }
}

export function checkMatchPageTypes(): void {
  const page = matchPage('/typed-match/jdoe', { origins: ['https://example.com'] });
  if (page?.pattern === '/typed-match/[username]') {
    expectTypeOf(page.params).toEqualTypeOf<{ username: string }>();
  }
  if (page?.pattern === '/typed-match-files/[...]') {
    // An unnamed catch-all has no param.
    expectTypeOf(page.params).toEqualTypeOf<Record<never, string>>();
  }
  // @ts-expect-error not a page pattern
  if (page?.pattern === '/typed-match/[id]') {
    // Unreachable.
  }
  matchPage(new URL('https://example.com/typed-match/jdoe'));
}
