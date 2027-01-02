import { relative } from 'pathslash';
import { parseHostPrefixedSource } from '../config.ts';
import type { PageDefinition } from '../pages/types.ts';
import type { RouteDefinition } from '../router/parse-filename.ts';
import type { ScanResult } from '../router/scan.ts';
import type { WebSocketRouteDefinition } from '../router/websocket.ts';
import { parseRouteSegment, publicRoutePattern } from '../shared/route-segment.ts';

export type RouteTypesResult = {
  dts: string;
};

/** Legacy keys stay indexable and carry the exact same contract as the public key. */
function legacyRouteAlias(lines: Array<string>, map: string, pattern: string): void {
  const publicPattern = publicRoutePattern(pattern);
  if (publicPattern !== pattern) {
    // Escape comment delimiters in static segments before writing JSDoc.
    const label = JSON.stringify(publicPattern).replaceAll('*/', String.raw`*\/`);
    lines.push(
      `    /** @deprecated Use ${label} instead. */`,
      `    ${JSON.stringify(pattern)}: ${map}[${JSON.stringify(publicPattern)}];`,
    );
  }
}

function encodePathText(text: string): string {
  const url = new URL('https://void.invalid');
  url.pathname = `/${text}`;
  return url.pathname.slice(1);
}

/** Percent-encode a pattern's fixed text the way `routeUrl()` serializes its pathname. */
function encodeRoutePattern(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      const parsed = parseRouteSegment(segment);
      if (parsed.kind === 'static') {
        return encodePathText(segment);
      }
      return parsed.kind === 'mixed'
        ? `${encodePathText(parsed.prefix)}[${parsed.name}]${encodePathText(parsed.suffix)}`
        : segment;
    })
    .join('/');
}

/** A template literal type: the fixed texts, escaped, with `${string}` between them. */
function templateLiteralType(texts: Array<string>): string {
  const escaped = texts.map((text) =>
    text
      .replaceAll('\\', String.raw`\\`)
      .replaceAll('`', '\\`')
      .replaceAll('${', '\\${'),
  );
  return `\`${escaped.join('${string}')}\``;
}

/**
 * The URLs a `routing.rewrites` source matches, as a template literal type. Its
 * `:name`, `:name*` and `*` captures become `${string}`, and its fixed text is
 * accepted as written or percent-encoded. A source that matches every path, such
 * as `/:slug`, is left out, like a root dynamic route.
 */
function rewriteSourceUrl(source: string): string | undefined {
  const parsed = parseHostPrefixedSource(source);
  if ('error' in parsed) {
    return undefined;
  }
  // The same tokens as `compilePattern` in @void/edge.
  const parts = parsed.path.split(/(:[A-Za-z0-9_]+\*?|\*)/);
  const fixed = parts.filter((_, index) => index % 2 === 0);
  if (fixed.join('') === '/' && parts.length > 1) {
    return undefined;
  }
  const written = templateLiteralType(fixed);
  const encoded = templateLiteralType(fixed.map(encodePathText));
  return written === encoded ? written : `${written} | ${encoded}`;
}

/**
 * One PageQueryMap entry per page whose loader could validate its query.
 *
 * The schema is read from the page server's exported `query` value, not from
 * the loader. A page server reaches `void/routes` through `void`, so reading
 * the loader's inferred type from there would make it refer to itself and
 * TypeScript would infer `any` for the handler. A schema value has no such
 * dependency.
 *
 * A `.dev` + `.prod` pair accepts inputs valid in both environments and can
 * return either environment's output.
 */
function pageQueryEntry(importPath: string, clientProps = false) {
  const module = `typeof import(${JSON.stringify(importPath)})`;
  return {
    input: `PageQueryInputOf<PageQuerySchema<${module}>>`,
    output: `PageQueryOutputForPage<${module}>${clientProps ? ' | Partial<RawPageQuery>' : ''}`,
  };
}

function pageQueryLines(
  pages: Array<PageDefinition>,
  pagesDir: string | undefined,
  outDir: string,
): Array<string> {
  if (!pagesDir) {
    return [];
  }
  const typedPatterns = new Set(
    pages.flatMap((page) =>
      page.serverPath !== null && page.methods.includes('loader') ? [page.pattern] : [],
    ),
  );
  if (typedPatterns.size === 0) {
    return [];
  }

  const entriesByPattern = new Map<string, Array<ReturnType<typeof pageQueryEntry>>>();
  for (const page of pages) {
    if (!typedPatterns.has(page.pattern)) {
      continue;
    }
    // A side of a `.dev` + `.prod` pair without a loader validates nothing.
    const entry =
      page.serverPath !== null && page.methods.includes('loader')
        ? pageQueryEntry(relative(outDir, `${pagesDir}/${page.serverPath}`), page.clientProps)
        : { input: 'unknown', output: 'RawPageQuery' };
    const entries = entriesByPattern.get(page.pattern);
    if (entries) {
      entries.push(entry);
    } else {
      entriesByPattern.set(page.pattern, [entry]);
    }
  }

  const lines: Array<string> = ['  export interface PageQueryMap {'];
  for (const [pattern, entries] of entriesByPattern) {
    const input = entries
      .map((entry) => entry.input)
      .reduce((left, right) => `SharedPageQueryInput<${left}, ${right}>`);
    lines.push(
      `    ${JSON.stringify(publicRoutePattern(pattern))}: {`,
      `      input: PageQueryInputFallback<${input}>;`,
      `      output: ${entries.map(({ output }) => output).join(' | ')};`,
      '    };',
    );
    legacyRouteAlias(lines, 'PageQueryMap', pattern);
  }
  lines.push('  }');
  return lines;
}

/**
 * `PagePropsMap`: each page pattern's loader props, which `PageClientProps<P>` must
 * return. Every page is listed, so the type holds before a scan sees a new
 * `clientProps` export. A pattern served by a `.dev` + `.prod` pair takes either
 * page's props.
 */
function pagePropsLines(
  pages: Array<PageDefinition>,
  pagesDir: string | undefined,
  outDir: string,
): Array<string> {
  if (!pagesDir || pages.length === 0) {
    return [];
  }
  const propsByPattern = new Map<string, Array<string>>();
  for (const page of pages) {
    const props =
      page.serverPath !== null && page.methods.includes('loader')
        ? `PageLoaderProps<typeof import(${JSON.stringify(relative(outDir, `${pagesDir}/${page.serverPath}`))})>`
        : 'Record<string, never>';
    const entries = propsByPattern.get(page.pattern);
    if (entries) {
      entries.push(props);
    } else {
      propsByPattern.set(page.pattern, [props]);
    }
  }
  const lines: Array<string> = [
    // A loader that isn't wrapped in defineHandler() renders with what it returns.
    '  type PageLoaderProps<M> = M extends { loader: infer L }',
    '    ? L extends { __output: infer R } ? R',
    '      : L extends (...args: never) => infer R ? Exclude<Awaited<R>, Response> : Record<string, never>',
    '    : Record<string, never>;',
    '  export interface PagePropsMap {',
  ];
  for (const [pattern, entries] of propsByPattern) {
    lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: ${entries.join(' | ')};`);
    legacyRouteAlias(lines, 'PagePropsMap', pattern);
  }
  lines.push('  }');
  return lines;
}

/**
 * Generate .void/routes.d.ts content.
 *
 * Uses `typeof import(...)` so TypeScript resolves all types.
 * The codegen generates scaffolding only — never analyzes types itself.
 */
export function generateRouteTypes(
  scan: ScanResult,
  routesDir: string,
  outDir: string,
  pagesDir?: string,
  options: { typedRoutes?: boolean; rewrites?: Record<string, unknown> } = {},
): RouteTypesResult {
  const lines: Array<string> = [];

  lines.push(
    '// Auto-generated by void — do not edit',
    // Top-level export makes this a module so `declare module` below is an
    // augmentation (merges with the real void/routes) rather than an ambient
    // module declaration (which would replace it and hide exported types).
    'export {}',
    // Inline the Standard Schema types so the generated file is self-contained
    // (no external dependency on @standard-schema/spec)
    'type StandardSchemaV1<Input = unknown, Output = Input> = {',
    '  readonly "~standard": {',
    '    readonly version: 1;',
    '    readonly vendor: string;',
    '    readonly validate: (value: unknown) => unknown;',
    '    readonly types?: { readonly input: Input; readonly output: Output } | undefined;',
    '  };',
    '};',
    'declare namespace StandardSchemaV1 {',
    '  type InferInput<Schema extends StandardSchemaV1> = NonNullable<',
    '    Schema["~standard"]["types"]',
    '  >["input"];',
    '  type InferOutput<Schema extends StandardSchemaV1> = NonNullable<',
    '    Schema["~standard"]["types"]',
    '  >["output"];',
    '}',
    '',
    // JSON keeps invalid array positions as null, but omits the same values in objects.
    // Find optional object keys before Serialize removes their omitted-value union members.
    'type JsonOmitted = undefined | Function | symbol;',
    'type SerializeArrayElement<T> = T extends JsonOmitted ? null : Serialize<T>;',
    // A homomorphic map preserves ordinary arrays and tuples, but maps methods too
    // on array intersections (e.g. Zod brands). Rebuild those as JSON arrays.
    'type SerializeArray<T extends readonly unknown[]> =',
    '  { [K in keyof T]: SerializeArrayElement<T[K]> } extends infer A',
    '    ? A extends readonly unknown[] ? A',
    '      : T extends unknown[] ? Array<SerializeArrayElement<T[number]>>',
    '      : ReadonlyArray<SerializeArrayElement<T[number]>>',
    '    : never;',
    'type JsonOptionalKeys<T> = {',
    '  [K in keyof T]-?: Extract<T[K], JsonOmitted> extends never ? never : K;',
    '}[keyof T];',
    'type SerializeObject<T> = {',
    '  [K in keyof T as K extends symbol ? never : T[K] extends JsonOmitted ? never : K]: Serialize<T[K]>;',
    '};',
    '',
    'type Serialize<T> =',
    '  T extends Response ? never :',
    '  T extends Date ? string :',
    '  T extends bigint ? never :',
    '  T extends JsonOmitted ? never :',
    '  T extends readonly unknown[] ? SerializeArray<T> :',
    '  T extends object ? SerializeObject<Omit<T, JsonOptionalKeys<T>> & Partial<Pick<T, JsonOptionalKeys<T>>>> :',
    '  T;',
    '',
    // Helper type to extract validated input from __validators
    'type ExtractInput<V> = {',
    '  [K in keyof V as V[K] extends StandardSchemaV1 ? K : never]:',
    '    V[K] extends StandardSchemaV1 ? StandardSchemaV1.InferInput<V[K]> : never;',
    '};',
    '',
    'type PageActionValueOf<H> = H extends { __pageActionResult: true; __output: infer R } ? R : undefined;',
    '',
    'type ExtractOutput<S> =',
    '  S extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<S> : never;',
    '',
    'type RouteParams<P extends readonly string[]> =',
    '  P extends readonly [] ? Record<string, never> : { [K in P[number]]: string };',
    '',
    'declare module "void/routes" {',
    '  export interface RouteMap {}',
    '  export interface WebSocketRouteMap {}',
    '  export interface PageActionMap {}',
    '',
    // Projects resolve void/routes to this generated declaration through their
    // tsconfig paths, so keep the standalone helper's declarations here as well.
    '  export type RoutePath = keyof RoutePathMap & string;',
    '  type MiddlewarePath<P> = Exclude<P, `${string}[...${string}` | `${string}{.+}${string}` | `${string}*${string}`>;',
    '  type MiddlewarePrefix<P extends string> = P extends `/${infer Segment}/${infer Rest}`',
    '    ? `/${Segment}` | `/${Segment}${MiddlewarePrefix<`/${Rest}`>}`',
    '    : P extends "/" ? "" : P;',
    '  type MiddlewareScope = MiddlewarePath<RoutePath> | `${MiddlewarePath<MiddlewarePrefix<RoutePath>>}/**` | "/**" | `!/${string}`;',
    '  export type MiddlewarePaths = readonly [MiddlewareScope, ...Array<MiddlewareScope>];',
    '  export type RouteQueryValue = string | number | boolean | null | undefined;',
    '  export type RouteQuery = Record<string, RouteQueryValue | ReadonlyArray<RouteQueryValue>>;',
    // A page's exported `query` schema, or never when it exports none.
    '  type PageQuerySchema<M> = M extends { query: infer S } ? Extract<S, StandardSchemaV1> : never;',
    // A query string carries text, so an input that is not a URL primitive (a
    // Date, a class instance) is passed as a string. An `unknown` input, such
    // as Zod 4's `z.coerce.number()`, takes any URL value. Arrays map per item.
    '  type RouteQueryItemOf<T> = unknown extends T ? RouteQueryValue : T extends RouteQueryValue ? T : string;',
    // One value decodes to a scalar, zero omit the key, and repeated values
    // decode to an array. Preserve array positions and length constraints too.
    '  type RepeatableQueryItem = NonNullable<RouteQueryValue>;',
    '  type RouteQueryArrayLength<Item, Input> = [Item] extends [never] ? (undefined extends Input ? readonly [] : never)',
    '    : [Item] extends [Input]',
    '      ? undefined extends Input ? ReadonlyArray<RepeatableQueryItem>',
    '        : readonly [RepeatableQueryItem, ...Array<RepeatableQueryItem>]',
    '      : readonly [RepeatableQueryItem, RepeatableQueryItem, ...Array<RepeatableQueryItem>] |',
    '        readonly [Extract<Input, RepeatableQueryItem>] | (undefined extends Input ? readonly [] : never);',
    '  type RouteQueryArrayOf<T extends readonly unknown[], Input> =',
    '    { readonly [K in keyof T]: NonNullable<RouteQueryItemOf<T[K]>> } &',
    '    RouteQueryArrayLength<NonNullable<RouteQueryItemOf<T[number]>>, Input>;',
    '  type RouteQueryValueOf<T, Optional, Input = T> = unknown extends T',
    '    ? RouteQueryValue | ReadonlyArray<RouteQueryValue>',
    '    : T extends readonly unknown[] ? RouteQueryArrayOf<T, Input | (Optional extends true ? undefined : never)>',
    '    : T extends null ? Optional extends true ? null : never : RouteQueryItemOf<T>;',
    // Map each branch of a union input on its own, so a branch keeps its own keys.
    '  type RouteQueryFieldsOf<I> = I extends readonly unknown[] ? never',
    '    : I extends object ? keyof I extends never ? Record<string, never>',
    '      : { [K in keyof I]: RouteQueryValueOf<I[K], {} extends Pick<I, K> ? true : false> } : never;',
    // An `unknown` input (a preprocessed schema) names no keys, so any URL query fits.
    '  type PageQueryInputOf<S> = [S] extends [never] ? unknown',
    '    : S extends StandardSchemaV1',
    '      ? unknown extends StandardSchemaV1.InferInput<S> ? unknown : RouteQueryFieldsOf<StandardSchemaV1.InferInput<S>>',
    '      : unknown;',
    // Links shared by two environments can use only keys accepted by both. A
    // required key missing from one schema makes the pair incompatible.
    '  type RequiredQueryKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? never : K }[keyof T];',
    // Keep required keys as never so a variable or spread cannot supply them as defaults.
    '  type OptionalQueryKeys<T> = Exclude<keyof T, RequiredQueryKeys<T>>;',
    '  type QueryDefaultsOf<T> = [OptionalQueryKeys<T>] extends [never]',
    '    ? undefined',
    '    : { [K in keyof T]?: {} extends Pick<T, K> ? T[K] : never };',
    '  type SharedPageQueryFields<A, B, K extends keyof A & keyof B = keyof A & keyof B> =',
    '    [Exclude<RequiredQueryKeys<A>, keyof B> | Exclude<RequiredQueryKeys<B>, keyof A>] extends [never]',
    '      ? [K] extends [never] ? Record<string, never> : Pick<A & B, K> & { [Key in K]?: A[Key] & B[Key] }',
    '      : never;',
    '  type SharedPageQueryInput<A, B> = unknown extends A ? B : unknown extends B ? A',
    '    : A extends object ? B extends object ? SharedPageQueryFields<A, B> : never : never;',
    // Apply the fallback to each output branch the page cannot read as a record.
    '  type RawPageQuery = Record<string, string | Array<string>>;',
    '  type PageQueryRecordOf<T> = unknown extends T ? Record<string, unknown>',
    '    : T extends readonly unknown[] ? RawPageQuery : T extends object ? T : RawPageQuery;',
    '  type PageQueryOutputOf<S> = S extends StandardSchemaV1 ? PageQueryRecordOf<StandardSchemaV1.InferOutput<S>> : never;',
    // A boolean flag can select either raw or validated values at runtime.
    '  type PageQueryOutputForPage<M> = M extends { exposeQuery: infer Expose }',
    '    ? true extends Expose',
    '      ? PageQueryOutputFallback<PageQueryOutputOf<PageQuerySchema<M>>> | ([Expose] extends [true] ? never : RawPageQuery)',
    '      : RawPageQuery',
    '    : RawPageQuery;',
    '  type PageQueryInputFallback<T> = unknown extends T ? RouteQuery : T;',
    '  type PageQueryOutputFallback<T> = [T] extends [never] ? RawPageQuery : T;',
    '  type RouteQueryOptionsForPath<P> = P extends keyof PageQueryMap',
    "    ? {} extends PageQueryMap[P]['input']",
    "      ? { query?: PageQueryMap[P]['input'] | undefined }",
    "      : { query: PageQueryMap[P]['input'] }",
    '    : { query?: RouteQuery | undefined };',
    '  type QueryShape<Q> = Q extends object ? [Q, Required<Q>, keyof Q] : Q;',
    '  type QueryContract<Options> = Options extends { query?: infer Q }',
    '    ? [Options, QueryShape<Q>]',
    '    : never;',
    '  type DifferentQueryPaths<P, Contracts> = P extends RoutePath',
    '    ? [Contracts] extends [QueryContract<RouteQueryOptionsForPath<P>>] ? never : P',
    '    : never;',
    '  type RouteQueryOptions<P, Options = RouteQueryOptionsForPath<P>> =',
    '    [DifferentQueryPaths<P, QueryContract<Options>>] extends [never] ? Options',
    '    : [Extract<Options, { query: unknown }>] extends [never] ? { query?: undefined } : { query: never };',
    '  export type RouteOptions<P extends RoutePath> = {',
    '    hash?: string | undefined;',
    "    query?: RouteQueryOptionsForPath<P>['query'] | undefined;",
    '    /** Keys the schema lets you omit, whose value equals the given default and stays out of the URL. */',
    '    queryDefaults?: QueryDefaultsOf<PageQueryInput<P>> | undefined;',
    '  } & RouteQueryOptions<P> & ([RoutePathMap[P]] extends [never]',
    '    ? { params?: undefined }',
    '    : { params: { [K in RoutePathMap[P] & string]: string | number } });',
    '  export type RouteUrlArgs<P extends RoutePath> = {} extends RouteOptions<P>',
    '    ? [options?: RouteOptions<P>]',
    '    : [options: RouteOptions<P>];',
    '  export type RouteDestination<P extends RoutePath = RoutePath> = P extends RoutePath',
    '    ? { pathname: P } & RouteOptions<P>',
    '    : never;',
    '  type RouteUrlSegment<S extends string> = S extends `:${string}` | "*"',
    '    ? string',
    '    : S extends `${infer Prefix}[${string}]${infer Suffix}` ? `${Prefix}${string}${Suffix}` : S;',
    '  type CheckedRoutePath<P extends string> = P extends `/${infer Segment}/${infer Rest}`',
    '    ? Rest extends ""',
    '      ? string extends RouteUrlSegment<Segment> ? never : P',
    '      : P',
    '    : P extends `/${infer Segment}`',
    '      ? string extends RouteUrlSegment<Segment> ? never : P',
    '      : P;',
    '  type RouteSegmentsUrl<P extends string> = P extends `${infer Segment}/${infer Rest}`',
    '    ? `${RouteUrlSegment<Segment>}/${RouteSegmentsUrl<Rest>}`',
    '    : RouteUrlSegment<P>;',
    '  type RoutePatternUrl<P extends string> = P extends `${infer Prefix}/${"*" | "[...]"}/`',
    '    ? `${RouteSegmentsUrl<Prefix>}/` | `${RouteSegmentsUrl<Prefix>}/${string}/`',
    '    : P extends `${infer Prefix}/${"*" | "[...]"}`',
    '    ? (Prefix extends "" ? "/" : RouteSegmentsUrl<Prefix>) | `${RouteSegmentsUrl<Prefix>}/${string}`',
    '    : RouteSegmentsUrl<P>;',
    '  type EncodedRoutePath = EncodedRoutePathMap[keyof EncodedRoutePathMap] & string;',
    '  type RoutePathUrl = RoutePatternUrl<CheckedRoutePath<RoutePath | EncodedRoutePath>>;',
    '  type BuiltRouteUrl = string & { readonly __voidRouteUrl: true };',
    '  type RewriteSourceUrl = RewriteSourceUrlMap[keyof RewriteSourceUrlMap] & string;',
    '  type RouteUrlBase = BuiltRouteUrl | RoutePathUrl | RewriteSourceUrl;',
    '  type TypedRoutes = RouteTypesConfig extends { typedRoutes: true } ? true : false;',
    '  export type RouteUrl = TypedRoutes extends true',
    '    ? RouteUrlBase | `${RouteUrlBase}${"?" | "#"}${string}`',
    '    : string;',
    '  export type Href = TypedRoutes extends true',
    '    ? RouteUrl | `${"?" | "#"}${string}` | `${"http://" | "https://" | "mailto:" | "tel:"}${string}`',
    '    : string;',
    '  export type RouteUrlInput = Href | URL | RouteDestination;',
    '  export function routeUrl<P extends RoutePath>(',
    '    path: P,',
    '    ...args: RouteUrlArgs<P>',
    '  ): RouteUrl;',
    '',
    '  export interface RouteTypesConfig {',
  );
  if (options.typedRoutes) {
    lines.push('    typedRoutes: true;');
  }
  lines.push('  }', '', '  export interface RoutePathMap {');
  const paths = new Map<string, Set<string>>();
  // A route file without HTTP method exports serves every method through its default export.
  for (const route of [...scan.routes, ...scan.pages.pages, ...(scan.websockets ?? [])]) {
    const params = paths.get(route.pattern) ?? new Set<string>();
    for (const name of route.params) {
      params.add(name);
    }
    if (route.pattern.split('/').includes('*')) {
      params.add('*');
    }
    paths.set(route.pattern, params);
  }
  for (const [pattern, params] of paths) {
    const names = [...params].map((name) => JSON.stringify(name)).join(' | ') || 'never';
    lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: ${names};`);
    legacyRouteAlias(lines, 'RoutePathMap', pattern);
  }
  lines.push('  }', '', '  export interface PagePathMap {');
  // A .dev + .prod page pair shares one pattern and its params.
  const pagePaths = new Map<string, Set<string>>();
  for (const page of scan.pages.pages) {
    const params = pagePaths.get(page.pattern) ?? new Set<string>();
    for (const name of page.params) {
      params.add(name);
    }
    if (page.pattern.split('/').includes('*')) {
      params.add('*');
    }
    pagePaths.set(page.pattern, params);
  }
  for (const [pattern, params] of pagePaths) {
    const names = [...params].map((name) => JSON.stringify(name)).join(' | ') || 'never';
    lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: ${names};`);
    legacyRouteAlias(lines, 'PagePathMap', pattern);
  }
  lines.push(
    '  }',
    '  export type PagePath = keyof PagePathMap & string;',
    '  export type PageParams<P extends PagePath> = P extends PagePath',
    '    ? { [K in Exclude<PagePathMap[P], "*"> & string]: string }',
    '    : never;',
    '',
    // Apps augment this with the default export of their `prefetch.context` module.
    '  export interface PagePrefetchContext {}',
    '  export type PagePrefetchArgs<Params = Record<string, string>> = {',
    '    params: Params;',
    '    query: Record<string, string | Array<string>>;',
    '    url: URL;',
    '    signal: AbortSignal;',
    '    context: PagePrefetchContext;',
    '  };',
    '  export type PagePrefetch<P extends PagePath | void = void> = (',
    '    args: PagePrefetchArgs<[P] extends [PagePath] ? PageParams<P> : Record<string, string>>,',
    '  ) => void | Promise<unknown>;',
    '',
    '  export type PageClientPropsArgs<Params = Record<string, string>> = {',
    '    params: Params;',
    '    query: Record<string, string | Array<string>>;',
    '    url: URL;',
    '  };',
    '  export interface PagePropsMap {}',
    // A deferred prop must be a promise of its value. It is typed as a promise (`void`,
    // `@void/react`) or as the `Deferred` state of `@void/vue`, `@void/svelte` and
    // `@void/solid`, recognized by its type-only `~deferred` brand (not its shape). Each
    // union member maps on its own. `any` and index signatures, whose keys include the
    // brand's, keep their type.
    '  export type PageClientProp<T> = 0 extends 1 & T ? T',
    '    : T extends unknown',
    "      ? '~deferred' extends keyof T",
    "        ? string extends keyof T ? T : PromiseLike<T extends { readonly '~deferred'?: readonly [infer V] } ? V : never>",
    '        : T extends PromiseLike<infer V> ? PromiseLike<V> : T',
    '      : never;',
    '  export type PageClientPropsResult<Props> = { [K in keyof Props]: PageClientProp<Props[K]> };',
    '  export type PageClientProps<P extends PagePath | void = void> = (',
    '    args: PageClientPropsArgs<[P] extends [PagePath] ? PageParams<P> : Record<string, string>>,',
    '  ) => ([P] extends [keyof PagePropsMap] ? PageClientPropsResult<PagePropsMap[P & keyof PagePropsMap]> : Record<string, unknown>) | undefined;',
    '',
    '  export interface PageQueryMap {}',
    '  export type PageQueryInput<P> = P extends keyof PageQueryMap',
    "    ? PageQueryMap[P]['input']",
    '    : RouteQuery;',
    '  export type PageQuery<P> = P extends keyof PageQueryMap',
    "    ? [PageQueryMap[P]['output']] extends [never]",
    '      ? Record<string, string | Array<string>>',
    "      : PageQueryMap[P]['output']",
    '    : Record<string, string | Array<string>>;',
    '',
    ...pageQueryLines(scan.pages.pages, pagesDir, outDir),
    ...pagePropsLines(scan.pages.pages, pagesDir, outDir),
    '',
    // `routeUrl()` returns `/caf%C3%A9%20menu` for `/café menu`, so accept that spelling too.
    '  export interface EncodedRoutePathMap {',
  );
  for (const pattern of paths.keys()) {
    const publicPattern = publicRoutePattern(pattern);
    const encoded = encodeRoutePattern(publicPattern);
    if (encoded !== publicPattern) {
      lines.push(`    ${JSON.stringify(publicPattern)}: ${JSON.stringify(encoded)};`);
      // Preserve the original encoded map's keys and values too.
      if (publicPattern !== pattern) {
        lines.push(
          `    ${JSON.stringify(pattern)}: ${JSON.stringify(encodeRoutePattern(pattern))};`,
        );
      }
    }
  }
  lines.push('  }', '', '  export interface RewriteSourceUrlMap {');
  for (const source of Object.keys(options.rewrites ?? {})) {
    const url = rewriteSourceUrl(source);
    if (url) {
      lines.push(`    ${JSON.stringify(source)}: ${url};`);
    }
  }
  lines.push(
    '  }',
    '',
    '  /** Union of known route patterns (keys of the generated RouteMap). */',
    '  export type RouteName = keyof RouteMap;',
    '',
    '  /**',
    '   * Destination type for rewrites / fallbacks / c.rewrite().',
    '   *',
    '   * The `string & {}` branch keeps IDE autocomplete of known routes while',
    '   * still accepting arbitrary strings (needed for dynamic paths like',
    '   * `/users/${id}`). When no routes are generated yet, `RouteName` is',
    '   * `never` and this degenerates to `string & {}`, which is assignable',
    '   * from any string.',
    '   */',
    '  export type RewriteDestination = RouteName | (string & {});',
    '',
    '  export type ParseActionUrl<U extends string> = U extends `${infer Base}?${infer Action}` ? {',
    '    base: Base;',
    '    action: Action extends `${infer Name}&${string}` ? Name : Action;',
    '  } : {',
    '    base: U;',
    '    action: never;',
    '  };',
    '',
    // A .dev + .prod page pair is a union of two page shapes. A type parameter
    // makes these helpers read each shape on its own, as in void/routes.
    '  type PageActionBody<P> = [Extract<P, { body: unknown }>] extends [never]',
    '    ? Record<string, unknown>',
    '    : Extract<P, { body: unknown }>["body"];',
    '',
    '  type PageNamedActionBody<P, K> = P extends { actions: infer A }',
    '    ? K extends keyof A',
    '      ? A[K] extends { body: infer B }',
    '        ? B',
    '        : Record<string, unknown>',
    '      : never',
    '    : never;',
    '',
    '  type PageActionUrl<K extends string, P> = P extends { body: any }',
    '    ? K',
    '    : P extends { actions: infer A }',
    "      ? `${K}?${keyof A & string}${'' | `&${string}`}`",
    '      : never;',
    '',
    '  export type ResolveActionBody<U extends string> =',
    '    ParseActionUrl<U>["base"] extends keyof PageActionMap',
    '      ? ParseActionUrl<U>["action"] extends never',
    '        ? PageActionBody<PageActionMap[ParseActionUrl<U>["base"]]>',
    '        : PageNamedActionBody<PageActionMap[ParseActionUrl<U>["base"]], ParseActionUrl<U>["action"]>',
    '      : Record<string, unknown>;',
    '',
    '  type PageActionValue<A> = A extends { result: infer R } ? R : undefined;',
    '',
    // Single actions ignore the selector. Named actions use "default" when it is absent.
    '  type PageActionValueFor<P, K> = P extends { body: unknown }',
    '    ? PageActionValue<P>',
    '    : P extends { actions: infer A }',
    '      ? PageActionValue<A[Extract<[K] extends [""] ? "default" : K, keyof A>]>',
    '      : never;',
    '',
    '  export type ResolveActionResult<U extends string> = U extends unknown',
    "    ? ParseActionUrl<U>['base'] extends keyof PageActionMap",
    "      ? PageActionValueFor<PageActionMap[ParseActionUrl<U>['base']], ParseActionUrl<U>['action']>",
    '      : undefined',
    '    : never;',
    '',
    '  export type ResolveActionParams<U extends string> =',
    '    ParseActionUrl<U>["base"] extends keyof PageActionMap',
    '      ? PageActionMap[ParseActionUrl<U>["base"]] extends { params: infer P }',
    '        ? P',
    '        : never',
    '      : never;',
    '',
    '  export type HasActionParams<U extends string> =',
    '    [ResolveActionParams<U>] extends [never]',
    '      ? false',
    '      : ResolveActionParams<U> extends Record<string, string> ? true : false;',
    '',
    '  type ActionFormBaseOptions = {',
    '    resetOnSuccess?: boolean | undefined;',
    '    throwOnError?: boolean | undefined;',
    '  };',
    '',
    '  export type ActionFormOptions<U extends string> = ActionFormBaseOptions &',
    '    (HasActionParams<U> extends true',
    '      ? { params: ResolveActionParams<U> }',
    '      : { params?: undefined });',
    '',
    '  export type ActionUrl = {',
    '    [K in keyof PageActionMap]: PageActionUrl<K & string, PageActionMap[K]>;',
    '  }[keyof PageActionMap]',
    '',
    '  interface RouteMap {',
  );

  const routesByPattern = new Map<string, Map<string, Array<RouteDefinition>>>();
  for (const route of scan.routes) {
    for (const method of route.methods) {
      let methods = routesByPattern.get(route.pattern);
      if (!methods) {
        methods = new Map();
        routesByPattern.set(route.pattern, methods);
      }
      let sources = methods.get(method);
      if (!sources) {
        sources = [];
        methods.set(method, sources);
      }
      sources.push(route);
    }
  }

  for (const [pattern, methods] of routesByPattern) {
    lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: {`);

    for (const [method, sources] of methods) {
      const imports = sources.map((route) => {
        const importPath = relative(outDir, `${routesDir}/${route.filePath}`);
        return `(typeof import(${JSON.stringify(importPath)}))["${method}"]`;
      });
      lines.push(
        `      ${method}: {`,
        `        input: ${imports.map((source) => `ExtractInput<${source}["__validators"]>`).join(' & ')};`,
        `        output: ${imports.map((source) => `Serialize<Awaited<${source}["__output"]>>`).join(' | ')};`,
        '      };',
      );
    }

    lines.push('    };');
    legacyRouteAlias(lines, 'RouteMap', pattern);
  }

  lines.push('  }', '', '  interface WebSocketRouteMap {');

  const websocketsByPattern = new Map<string, Array<WebSocketRouteDefinition>>();
  for (const route of scan.websockets ?? []) {
    const sources = websocketsByPattern.get(route.pattern) ?? [];
    sources.push(route);
    websocketsByPattern.set(route.pattern, sources);
  }

  for (const [pattern, sources] of websocketsByPattern) {
    const imports = sources.map((route) => {
      const importPath = relative(outDir, `${routesDir}/${route.filePath}`);
      return `(typeof import(${JSON.stringify(importPath)}))["default"]["messages"]`;
    });
    lines.push(
      `    ${JSON.stringify(publicRoutePattern(pattern))}: {`,
      `      params: RouteParams<${JSON.stringify(sources[0].params)}>;`,
      `      client: ${imports.map((source) => `ExtractInput<${source}["client"]>`).join(' & ')};`,
      `      server: ${imports.map((source) => `ExtractOutput<${source}["server"]>`).join(' | ')};`,
    );
    const roomSources = sources.filter((route) => route.mode === 'room');
    if (roomSources.length > 0) {
      const actions = roomSources.map((route) => {
        const importPath = relative(outDir, `${routesDir}/${route.filePath}`);
        return `NonNullable<(typeof import(${JSON.stringify(importPath)}))["default"]["actions"]>`;
      });
      lines.push(`      actions: ${actions.join(' | ')};`);
    }
    lines.push('    };');
    legacyRouteAlias(lines, 'WebSocketRouteMap', pattern);
  }

  lines.push('  }');

  // PageActionMap — page actions for typed useForm
  const actionPages = scan.pages.pages.filter(
    (p) => p.methods.includes('action') || p.methods.includes('actions'),
  );
  if (actionPages.length > 0 && pagesDir) {
    lines.push('  interface PageActionMap {');

    // A .dev + .prod page pair shares one pattern: write one key and join the shapes
    // with |. The page at that URL is one environment's page or the other's, so each
    // page's own action body must type-check.
    const bodiesByPattern = new Map<string, Array<Array<string>>>();
    for (const page of actionPages) {
      const hasAction = page.methods.includes('action');
      const hasActions = page.methods.includes('actions');

      if (hasAction && hasActions) {
        throw new Error(
          `pages: Page '${page.pattern}' exports both "action" and "actions". Use one or the other.`,
        );
      }

      const body: Array<string> = [];

      // Page actions are only detected in a companion .server file.
      // oxlint-disable-next-line typescript/no-non-null-assertion -- The page scanner only reports actions from a companion .server file.
      const importPath = relative(outDir, `${pagesDir}/${page.serverPath!}`);
      if (hasActions) {
        const actionsImport = `(typeof import(${JSON.stringify(importPath)}))["actions"]`;
        body.push(
          `      actions: { [K in keyof ${actionsImport}]: {`,
          `        body: ExtractInput<${actionsImport}[K]["__validators"]> extends { body: infer B } ? B : Record<string, unknown>;`,
          `        result: PageActionValueOf<${actionsImport}[K]>;`,
          '      } };',
        );
      } else {
        const importExpr = `(typeof import(${JSON.stringify(importPath)}))["action"]`;
        body.push(
          `      body: ExtractInput<${importExpr}["__validators"]> extends { body: infer B } ? B : Record<string, unknown>;`,
          `      result: PageActionValueOf<${importExpr}>;`,
        );
      }

      if (page.params.length > 0) {
        const paramsType = page.params.map((p) => `${p}: string`).join('; ');
        body.push(`      params: { ${paramsType} };`);
      }

      const bodies = bodiesByPattern.get(page.pattern);
      if (bodies) {
        bodies.push(body);
      } else {
        bodiesByPattern.set(page.pattern, [body]);
      }
    }

    for (const [pattern, bodies] of bodiesByPattern) {
      lines.push(`    ${JSON.stringify(publicRoutePattern(pattern))}: {`);
      bodies.forEach((body, index) => {
        if (index > 0) {
          lines.push('    } | {');
        }
        lines.push(...body);
      });
      lines.push('    };');
      legacyRouteAlias(lines, 'PageActionMap', pattern);
    }

    lines.push('  }');
  }

  lines.push('}', '');

  return { dts: lines.join('\n') };
}
