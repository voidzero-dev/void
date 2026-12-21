import { expectTypeOf } from 'vite-plus/test';
import { routeUrl } from 'void/routes';
import type { PageQuery, PageQueryInput, RouteQuery } from 'void/routes';
import type { VoidRouter } from '../../src/pages/client.ts';

// What .void/routes.d.ts generates for a page whose loader validates its query,
// and for one whose loader has no query schema.
declare module 'void/routes' {
  interface RoutePathMap {
    '/typed-query-payments': never;
    '/typed-query-search': never;
  }
  interface PagePathMap {
    '/typed-query-payments': never;
    '/typed-query-search': never;
  }
  interface PageQueryMap {
    '/typed-query-payments': {
      input: { status: 'paid' | 'pending'; page?: number };
      output: { status: 'paid' | 'pending'; page: number };
    };
    '/typed-query-search': { input: RouteQuery; output: never };
  }
}

export function checkPageQueryTypes(): void {
  expectTypeOf<PageQueryInput<'/typed-query-payments'>>().toEqualTypeOf<{
    status: 'paid' | 'pending';
    page?: number;
  }>();
  // Reading the page gives the parsed values, so the defaulted key is present.
  expectTypeOf<PageQuery<'/typed-query-payments'>>().toEqualTypeOf<{
    status: 'paid' | 'pending';
    page: number;
  }>();
  expectTypeOf<PageQueryInput<'/typed-query-search'>>().toEqualTypeOf<RouteQuery>();
  expectTypeOf<PageQuery<'/typed-query-search'>>().toEqualTypeOf<
    Record<string, string | Array<string>>
  >();
}

export function checkDestinationQuery(router: VoidRouter): void {
  void router.visit({ pathname: '/typed-query-payments', query: { status: 'paid' } });
  // @ts-expect-error a key outside the loader's schema
  void router.visit({ pathname: '/typed-query-payments', query: { statsu: 'paid' } });
  // @ts-expect-error a value outside the loader's schema
  void router.visit({ pathname: '/typed-query-payments', query: { status: 'impossible' } });
  // @ts-expect-error the schema has a required key
  void router.visit({ pathname: '/typed-query-payments' });
  // A page without a query schema keeps accepting any query.
  void router.visit({ pathname: '/typed-query-search', query: { anything: 'goes' } });
  void router.visit({
    pathname: '/typed-query-payments',
    query: (previous) => {
      const page: number = previous.page;
      return { ...previous, status: 'pending', page };
    },
    queryDefaults: { page: 1 },
  });
  // @ts-expect-error the updater result must match the schema input
  void router.visit({
    pathname: '/typed-query-payments',
    query: (previous) => ({ ...previous, status: 'void' }),
  });
  // @ts-expect-error the updater must return the required schema keys
  void router.visit({ pathname: '/typed-query-payments', query: () => ({ page: 2 }) });
  // @ts-expect-error query defaults use the page's query input values
  void router.visit({
    pathname: '/typed-query-payments',
    query: { status: 'paid' },
    queryDefaults: { page: '1' },
  });
  // @ts-expect-error query defaults cannot remove a required key
  void router.visit({
    pathname: '/typed-query-payments',
    query: { status: 'paid' },
    queryDefaults: { status: 'paid' },
  });
  routeUrl('/typed-query-payments', {
    query: { status: 'paid' },
    queryDefaults: { page: 1 },
  });
  routeUrl('/typed-query-payments', {
    query: { status: 'paid' },
    // @ts-expect-error query defaults cannot remove a required key
    queryDefaults: { status: 'paid' },
  });
  const defaults = { status: 'paid', page: 1 } as const;
  // @ts-expect-error a shared defaults object cannot remove the required status
  routeUrl('/typed-query-payments', { query: defaults, queryDefaults: defaults });
  routeUrl('/typed-query-payments', {
    // @ts-expect-error routeUrl keeps accepting only query objects
    query: (previous: PageQuery<'/typed-query-payments'>) => ({ ...previous, status: 'paid' }),
  });
}
