import { expectTypeOf } from 'vite-plus/test';
import type { PageClientProps, PageClientPropsArgs } from 'void/routes';
import type { Deferred } from '../../src/pages/defer.ts';

// What .void/routes.d.ts generates for a page whose loader returns these props,
// and for a page without a loader.
declare module 'void/routes' {
  interface PagePathMap {
    '/client-props/[username]': 'username';
    '/client-props-static': never;
  }
  interface PagePropsMap {
    '/client-props/[username]': {
      username: string;
      profile: { name: string } | null;
      posts: Deferred<Array<string>>;
    };
    '/client-props-static': Record<string, never>;
  }
}

export const typed: PageClientProps<'/client-props/[username]'> = ({ params, query, url }) => {
  expectTypeOf(params).toEqualTypeOf<{ username: string }>();
  expectTypeOf(query).toEqualTypeOf<Record<string, string | Array<string>>>();
  expectTypeOf(url).toEqualTypeOf<URL>();
  // A deferred prop takes a promise of its value.
  return { username: params.username, profile: null, posts: Promise.resolve(['hello']) };
};

export const resolvedDeferred: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: { name: 'Ada' },
  // @ts-expect-error a deferred prop must be a promise, even when its value is known
  posts: [],
});

// Returning undefined runs the loader for this navigation.
export const deferToLoader: PageClientProps<'/client-props/[username]'> = () => undefined;

// @ts-expect-error a prop the loader returns is missing
export const missingProp: PageClientProps<'/client-props/[username]'> = ({ params }) => ({
  username: params.username,
  posts: Promise.resolve([]),
});

export const wrongType: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  // @ts-expect-error a value the loader never returns
  profile: 'Ada',
  posts: Promise.resolve([]),
});

export const noLoader: PageClientProps<'/client-props-static'> = () => ({});

export const noLoaderExtra: PageClientProps<'/client-props-static'> = () => ({
  // @ts-expect-error a page without a loader takes no props
  extra: 1,
});

export const untyped: PageClientProps = ({ params }) => {
  expectTypeOf(params).toEqualTypeOf<Record<string, string>>();
  return { anything: params.id };
};

expectTypeOf<PageClientPropsArgs['url']>().toEqualTypeOf<URL>();
