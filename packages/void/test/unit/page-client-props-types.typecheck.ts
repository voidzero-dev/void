import { expectTypeOf } from 'vite-plus/test';
import type { PageClientProps, PageClientPropsArgs } from 'void/routes';
import type { Deferred, DeferredState } from '../../src/pages/defer.ts';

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
      // How the Vue, Svelte and Solid adapters type a deferred prop.
      likes: DeferredState<number>;
      followers?: Deferred<number>;
      // Not deferred, though shaped like the adapters' deferred state.
      status?: { loading: boolean; value: string; error: null };
      updated?: { loading: false; value: number; error: null; updatedAt: string };
      either?: number | Deferred<number>;
      // oxlint-disable-next-line typescript/no-explicit-any -- a loader prop typed as any, such as untyped JSON
      json?: any;
      meta?: unknown;
      counts?: Record<string, number>;
      bag?: { [key: string]: unknown };
    };
    '/client-props-static': Record<string, never>;
  }
}

export const typed: PageClientProps<'/client-props/[username]'> = ({ params, query, url }) => {
  expectTypeOf(params).toEqualTypeOf<{ username: string }>();
  expectTypeOf(query).toEqualTypeOf<Record<string, string | Array<string>>>();
  expectTypeOf(url).toEqualTypeOf<URL>();
  // A deferred prop takes a promise of its value.
  return {
    username: params.username,
    profile: null,
    posts: Promise.resolve(['hello']),
    likes: Promise.resolve(24),
  };
};

export const resolvedDeferred: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: { name: 'Ada' },
  // @ts-expect-error a deferred prop must be a promise, even when its value is known
  posts: [],
  likes: Promise.resolve(24),
});

export const optionalDeferred: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: null,
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
  followers: Promise.resolve(24),
});

export const stateDeferredValue: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: null,
  posts: Promise.resolve([]),
  // @ts-expect-error a deferred prop must be a promise, however the loader types it
  likes: 24,
});

export const plainStatus: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: null,
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
  status: { loading: false, value: 'ready', error: null },
});

export const promisedStatus: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: null,
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
  // @ts-expect-error a prop that isn't deferred keeps its type
  status: Promise.resolve('ready'),
});

export const plainUpdated: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: null,
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
  updated: { loading: false, value: 24, error: null, updatedAt: 'now' },
  either: 24,
});

export const promisedUpdated: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: null,
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
  // @ts-expect-error only the Deferred brand makes a prop deferred, not its shape
  updated: Promise.resolve(24),
  // Each member of a union maps on its own.
  either: Promise.resolve(24),
});

// `any` and index signatures keep their type.
export const looseProps: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  profile: null,
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
  json: 24,
  meta: 24,
  counts: { x: 1 },
  bag: { x: 1 },
});

// Returning undefined runs the loader for this navigation.
export const deferToLoader: PageClientProps<'/client-props/[username]'> = () => undefined;

// @ts-expect-error a prop the loader returns is missing
export const missingProp: PageClientProps<'/client-props/[username]'> = ({ params }) => ({
  username: params.username,
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
});

export const wrongType: PageClientProps<'/client-props/[username]'> = () => ({
  username: 'ada',
  // @ts-expect-error a value the loader never returns
  profile: 'Ada',
  posts: Promise.resolve([]),
  likes: Promise.resolve(24),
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
