import { describe, expectTypeOf, it } from 'vite-plus/test';
import type { MiddlewareMatcher } from '../../src/routes-stub.ts';

type SampleRoutePath = '/admin/users' | '/health' | '/';

type MiddlewareSegment<S extends string> = S extends `:${string}` | `[${string}]` | '*'
  ? string
  : S;
type MiddlewareTailPrefixes<S extends string> = S extends `${infer Segment}/${infer Rest}`
  ? | `/${MiddlewareSegment<Segment>}`
    | `/${MiddlewareSegment<Segment>}${MiddlewareTailPrefixes<Rest>}`
  : S extends ''
    ? never
    : `/${MiddlewareSegment<S>}`;
type MiddlewareRoutePrefix<P extends string> = P extends `/${infer Segment}/${infer Rest}`
  ? string extends MiddlewareSegment<Segment>
    ? never
    : `/${Segment}` | `/${Segment}${MiddlewareTailPrefixes<Rest>}`
  : P extends `/${infer Segment}`
    ? string extends MiddlewareSegment<Segment>
      ? never
      : `/${Segment}`
    : never;
type SamplePositive =
  | '/'
  | '/*'
  | '/**'
  | MiddlewareRoutePrefix<SampleRoutePath>
  | `${MiddlewareRoutePrefix<SampleRoutePath>}${'/*' | '/**'}`
  | SampleRoutePath;
type SamplePattern =
  | SamplePositive
  | `!${SamplePositive}`
  | '!/assets/*'
  | '!/assets/**'
  | '!/_void/*'
  | '!/_void/**';
type SampleMiddlewareMatcher = SamplePattern | ReadonlyArray<SamplePattern>;

describe('MiddlewareMatcher types', () => {
  it('accepts stub matcher values and checks route prefixes cleanly', () => {
    const stub = ['/admin/**', '!/assets/**'] satisfies MiddlewareMatcher;
    expectTypeOf(stub).toMatchTypeOf<MiddlewareMatcher>();

    const validAdmin = ['/admin/**'] satisfies SampleMiddlewareMatcher;
    const validExactAndSub = ['/admin', '/admin/**'] satisfies SampleMiddlewareMatcher;
    const validExcludeAssets = ['/**', '!/assets/**', '!/health'] satisfies SampleMiddlewareMatcher;
    expectTypeOf(validAdmin).toMatchTypeOf<SampleMiddlewareMatcher>();
    expectTypeOf(validExactAndSub).toMatchTypeOf<SampleMiddlewareMatcher>();
    expectTypeOf(validExcludeAssets).toMatchTypeOf<SampleMiddlewareMatcher>();

    // @ts-expect-error typo in route prefix fails type checking
    const typoMatcher: SampleMiddlewareMatcher = ['/admn/**'];
    // @ts-expect-error typo in exclusion fails type checking
    const typoExclude: SampleMiddlewareMatcher = ['/**', '!/admn/**'];
    void typoMatcher;
    void typoExclude;
  });
});
