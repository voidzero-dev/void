import { expectTypeOf } from 'vite-plus/test';
import type { NavigationState, VoidRouter } from '../../src/pages/client.ts';
import { matchPage } from '../../src/pages/match.ts';

// What .void/routes.d.ts generates for a named param and an unnamed catch-all.
declare module 'void/routes' {
  interface PagePathMap {
    '/typed-match/[username]': 'username';
    '/typed-match-files/[...]': '*';
    /** @deprecated Use "/typed-match/[username]" instead. */
    '/typed-match/:username': PagePathMap['/typed-match/[username]'];
    /** @deprecated Use "/typed-match-files/[...]" instead. */
    '/typed-match-files/*': PagePathMap['/typed-match-files/[...]'];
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
  // Deprecated spellings are route keys, never a matched pattern.
  // @ts-expect-error a deprecated `:name` spelling
  if (page?.pattern === '/typed-match/:username') {
    // Unreachable.
  }
  // @ts-expect-error a deprecated `*` spelling
  if (page?.pattern === '/typed-match-files/*') {
    // Unreachable.
  }
  // @ts-expect-error not a page pattern
  if (page?.pattern === '/typed-match/[id]') {
    // Unreachable.
  }
  matchPage(new URL('https://example.com/typed-match/jdoe'));
}

export function checkRouterPageTypes(router: VoidRouter, navigation: NavigationState): void {
  if (router.page?.pattern === '/typed-match/[username]') {
    expectTypeOf(router.page.params).toEqualTypeOf<{ username: string }>();
    expectTypeOf(router.page.id).toEqualTypeOf<string>();
  }
  if (navigation.page?.pattern === '/typed-match/[username]') {
    expectTypeOf(navigation.page.params).toEqualTypeOf<{ username: string }>();
  }
}
