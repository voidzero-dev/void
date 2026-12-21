import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import type { PageDefinition } from '../../src/pages/types.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const voidDist = join(import.meta.dirname, '..', '..', 'dist');
const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

const schemaTypes = `
type Schema<I, O> = {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => { value: O };
    readonly types?: { readonly input: I; readonly output: O };
  };
};
`;

/** A page server that exports its query schema, as the generator reads it. */
const pageWithSchema = (input: string, output: string) => `
import { defineHandler } from 'void';
${schemaTypes}
declare const schema: Schema<${input}, ${output}>;
export const query = schema;
export const loader = defineHandler.withValidator({ query })(() => ({ ok: true }));
`;

const plainLoader = `
import { defineHandler } from 'void';

export const loader = defineHandler(() => ({ ok: true }));
`;

function page(pattern: string, serverPath: string, env?: 'dev' | 'prod'): PageDefinition {
  const base = pattern.slice(1);
  return {
    pattern,
    componentPath: `${base}.vue`,
    serverPath,
    componentId: base,
    params: [],
    catchAll: false,
    methods: ['loader'],
    ssrMode: 'auto',
    prerenderMode: 'auto',
    renderMode: 'server',
    shouldPrerender: false,
    island: false,
    ...(env ? { env } : {}),
  };
}

/** A project small enough that `skipLibCheck: false` only sees the generated file. */
async function typecheckDeclarationsOnly() {
  const root = await mkdtemp(join(tmpdir(), 'void-page-query-decls-'));
  roots.push(root);
  const { dts } = generateRouteTypes(
    {
      routes: [],
      middleware: [],
      jobs: [],
      queues: [],
      pages: { pages: [], layouts: [], namedLayouts: [] },
    } satisfies ScanResult,
    join(root, 'routes'),
    join(root, '.void'),
    join(root, 'pages'),
  );
  const files: Record<string, string> = {
    // No page servers, so nothing pulls `void`'s Workers-typed declarations in.
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        // The generated helpers mention Response and URL.
        lib: ['ES2022', 'DOM'],
        types: [],
        strict: true,
        noEmit: true,
        skipLibCheck: false,
        allowImportingTsExtensions: true,
        paths: { 'void/routes': [join(root, 'routes-base.d.ts')] },
      },
      files: ['.void/routes.d.ts', 'check.ts'],
    }),
    '.void/routes.d.ts': dts,
    'routes-base.d.ts': 'export {};',
    'check.ts':
      "import type { RouteUrlArgs } from 'void/routes';\nexport type Args = RouteUrlArgs<never>;\n",
  };
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }),
  );
  const tsrs = join(
    dirname(createRequire(import.meta.url).resolve('tsrs/package.json')),
    'bin/tsrs',
  );
  return await spawnAsync(process.execPath, [tsrs, '-p', join(root, 'tsconfig.json')], {
    encoding: 'utf8',
    cwd: root,
  });
}

it('compiles with skipLibCheck off, which projects default to', async () => {
  const result = await typecheckDeclarationsOnly();
  expect(result.stdout + result.stderr).toBe('');
  expect(result.status).toBe(0);
});

async function typecheck(pages: Array<PageDefinition>, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'void-page-query-types-'));
  roots.push(root);
  const { dts } = generateRouteTypes(
    {
      routes: [],
      middleware: [],
      jobs: [],
      queues: [],
      pages: { pages, layouts: [], namedLayouts: [] },
    } satisfies ScanResult,
    join(root, 'routes'),
    join(root, '.void'),
    join(root, 'pages'),
  );
  const all: Record<string, string> = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022'],
        types: [],
        strict: true,
        noEmit: true,
        // A page server imports `void`, whose declarations need Workers types
        // that this fixture does not load. The single-declaration guard that
        // keeps skipLibCheck: false projects compiling lives in route-types.test.
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        paths: {
          void: [join(voidDist, 'index.d.mts')],
          'void/pages-client': [join(voidDist, 'pages/client.d.mts')],
          'void/routes': [join(root, 'routes-base.d.ts')],
        },
      },
      files: ['.void/routes.d.ts', 'check.ts'],
    }),
    '.void/routes.d.ts': dts,
    'routes-base.d.ts': 'export {};',
    ...files,
  };
  await Promise.all(
    Object.entries(all).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }),
  );
  const tsrs = join(
    dirname(createRequire(import.meta.url).resolve('tsrs/package.json')),
    'bin/tsrs',
  );
  return await spawnAsync(process.execPath, [tsrs, '-p', join(root, 'tsconfig.json')], {
    encoding: 'utf8',
    cwd: root,
  });
}

function expectClean(
  result: Awaited<ReturnType<typeof typecheck>>,
  output: { stdout: string; stderr: string },
) {
  expect(output.stdout + output.stderr).toBe('');
  expect(result.status).toBe(0);
}

it('checks routeUrl() query keys and values against the page schema', async () => {
  const result = await typecheck(
    [page('/payments', 'payments.server.ts'), page('/search', 'search.server.ts')],
    {
      'pages/payments.server.ts': pageWithSchema(
        "{ status: 'paid' | 'pending'; page?: number }",
        "{ status: 'paid' | 'pending'; page: number }",
      ),
      'pages/search.server.ts': plainLoader,
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "routeUrl('/payments', { query: { status: 'paid' } });",
        "routeUrl('/payments', { query: { status: 'pending', page: 2 } });",
        '// @ts-expect-error a key outside the schema',
        "routeUrl('/payments', { query: { statsu: 'paid' } });",
        '// @ts-expect-error a value outside the schema',
        "routeUrl('/payments', { query: { status: 'impossible' } });",
        '// @ts-expect-error the schema has a required key',
        "routeUrl('/payments');",
        "routeUrl('/search', { query: { anything: 'goes' } });",
        "routeUrl('/search');",
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('keeps excess keys checked when every schema key is optional', async () => {
  const result = await typecheck([page('/payments', 'payments.server.ts')], {
    'pages/payments.server.ts': pageWithSchema(
      "{ status?: 'paid' | 'pending'; page?: number }",
      "{ status: 'paid' | 'pending'; page: number }",
    ),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/payments');",
      "routeUrl('/payments', { query: { status: 'paid' } });",
      '// @ts-expect-error a misspelled optional key is still a typo',
      "routeUrl('/payments', { query: { statsu: 'paid' } });",
      '// @ts-expect-error a misspelled optional key is still a typo',
      "routeUrl('/payments', { query: { status: 'paid', pgae: 2 } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('accepts the URL form of an input that is not a URL primitive', async () => {
  const result = await typecheck([page('/reports', 'reports.server.ts')], {
    'pages/reports.server.ts': pageWithSchema('{ since: Date }', '{ since: Date }'),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/reports', { query: { since: '2024-01-01' } });",
      '// @ts-expect-error a query string cannot carry a Date',
      "routeUrl('/reports', { query: { since: new Date() } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('keeps a loader that links to its own page typed', async () => {
  const result = await typecheck([page('/payments', 'payments.server.ts')], {
    'pages/payments.server.ts': `
import { defineHandler } from 'void';
import { routeUrl } from 'void/routes';
${schemaTypes}
declare const schema: Schema<{ status: 'paid' | 'pending'; page?: number }, { status: 'paid' | 'pending'; page: number }>;
export const query = schema;
export const loader = defineHandler.withValidator({ query })((c, { query }) => ({
  next: routeUrl('/payments', { query: { status: query.status, page: query.page + 1 } }),
}));
`,
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/payments', { query: { status: 'paid' } });",
      '// @ts-expect-error the loader did not widen the map to any',
      "routeUrl('/payments', { query: { status: 'void' } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('uses the required schema in a .dev + .prod pair when only one exports a schema', async () => {
  const result = await typecheck(
    [
      page('/payments', 'payments.dev.server.ts', 'dev'),
      page('/payments', 'payments.prod.server.ts', 'prod'),
    ],
    {
      'pages/payments.dev.server.ts': plainLoader,
      'pages/payments.prod.server.ts': pageWithSchema(
        "{ status: 'paid' | 'pending' }",
        "{ status: 'paid' | 'pending' }",
      ),
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "routeUrl('/payments', { query: { status: 'paid' } });",
        '// @ts-expect-error the production query still requires status',
        "routeUrl('/payments');",
        '// @ts-expect-error the production query only accepts its schema fields',
        "routeUrl('/payments', { query: { anything: 'goes' } });",
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('reads the schema output only when the page exposes its query', async () => {
  const input = "{ status: 'paid' | 'pending'; page?: number }";
  const output = "{ status: 'paid' | 'pending'; page: number }";
  const result = await typecheck(
    [page('/payments', 'payments.server.ts'), page('/orders', 'orders.server.ts')],
    {
      'pages/payments.server.ts': `${pageWithSchema(input, output)}export const exposeQuery = true;\n`,
      'pages/orders.server.ts': pageWithSchema(input, output),
      'check.ts': [
        "import type { PageQuery } from 'void/routes';",
        "const exposed: PageQuery<'/payments'> = { status: 'paid', page: 1 };",
        '// @ts-expect-error the parsed page key is a number',
        "const wrongPage: PageQuery<'/payments'> = { status: 'paid', page: '1' };",
        // Without the flag the browser only ever receives the request's strings.
        "const hidden: PageQuery<'/orders'> = { status: 'paid', page: '1' };",
        '// @ts-expect-error raw values are strings',
        "const hiddenNumber: PageQuery<'/orders'> = { status: 'paid', page: 1 };",
        'void [exposed, wrongPage, hidden, hiddenNumber];',
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('accepts URL values for an input the schema types as unknown', async () => {
  // Zod 4's `z.coerce.number()` and friends take `unknown` as input.
  const result = await typecheck([page('/search', 'search.server.ts')], {
    'pages/search.server.ts': `${pageWithSchema(
      '{ q: string; page?: unknown; tags?: unknown }',
      '{ q: string; page: number; tags: Array<number> }',
    )}export const exposeQuery = true;\n`,
    'check.ts': [
      "import { routeUrl, type PageQuery } from 'void/routes';",
      "routeUrl('/search', { query: { q: 'ada', page: 2 } });",
      "routeUrl('/search', { query: { q: 'ada', page: '2', tags: [1, '2'] } });",
      "declare const current: PageQuery<'/search'>;",
      "routeUrl('/search', { query: { ...current, page: 1 } });",
      '// @ts-expect-error a misspelled key is still a typo',
      "routeUrl('/search', { query: { q: 'ada', pgae: 2 } });",
      '// @ts-expect-error a query string cannot carry an object',
      "routeUrl('/search', { query: { q: 'ada', page: { n: 2 } } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('includes raw query values only on exposed pages that can skip the loader', async () => {
  const server = `${pageWithSchema('{ page?: string }', '{ page: number }')}export const exposeQuery = true;\n`;
  const result = await typecheck(
    [
      { ...page('/count', 'count.server.ts'), clientProps: true },
      page('/total', 'total.server.ts'),
    ],
    {
      'pages/count.server.ts': server,
      'pages/total.server.ts': server,
      'check.ts': [
        "import type { PageQuery } from 'void/routes';",
        "declare const count: PageQuery<'/count'>;",
        '// @ts-expect-error the client can render raw URL values without running the loader',
        'count.page.toFixed();',
        '// @ts-expect-error a client navigation can omit a key that has a server default',
        'count.page.toString();',
        "if (typeof count.page === 'number') count.page.toFixed();",
        "const repeated: PageQuery<'/count'> = { page: ['1', '2'] };",
        "declare const total: PageQuery<'/total'>;",
        'total.page.toFixed();',
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('includes both parsed and raw query types for a conditional opt-in', async () => {
  const result = await typecheck([page('/count', 'count.server.ts')], {
    'pages/count.server.ts': `${pageWithSchema('{ page?: string }', '{ page: number }')}
export declare const exposeQuery: boolean;
`,
    'check.ts': [
      "import type { PageQuery } from 'void/routes';",
      "const parsed: PageQuery<'/count'> = { page: 2 };",
      "const raw: PageQuery<'/count'> = { page: '2' };",
      'void [parsed, raw];',
    ].join('\n'),
  });
  expectClean(result, result);
});

it('keeps query accessible to generic route options and accepts existing router mocks', async () => {
  const result = await typecheck([page('/count', 'count.server.ts')], {
    'pages/count.server.ts': pageWithSchema('{ page?: string }', '{ page: number }'),
    'check.ts': [
      "import type { RouteOptions, RoutePath, RouteQuery } from 'void/routes';",
      "import type { VoidRouter } from 'void/pages-client';",
      'function queryOf<P extends RoutePath>(options: RouteOptions<P>): RouteQuery | undefined {',
      '  return options.query;',
      '}',
      "declare const oldMock: Omit<VoidRouter, '_pageQuery'>;",
      'const router: VoidRouter = oldMock;',
      'void [queryOf, router];',
    ].join('\n'),
  });
  expectClean(result, result);
});

it('uses the required schema when the other environment has no loader', async () => {
  const result = await typecheck(
    [
      page('/payments', 'payments.dev.server.ts', 'dev'),
      { ...page('/payments', 'unused', 'prod'), serverPath: null, methods: [] },
    ],
    {
      'pages/payments.dev.server.ts': pageWithSchema(
        "{ status: 'paid' | 'pending' }",
        "{ status: 'paid' | 'pending' }",
      ),
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "routeUrl('/payments', { query: { status: 'paid' } });",
        '// @ts-expect-error the dev loader still requires status',
        "routeUrl('/payments');",
        '// @ts-expect-error the dev query only accepts its schema fields',
        "routeUrl('/payments', { query: { anything: 'goes' } });",
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('requires a query that both environments accept', async () => {
  const result = await typecheck(
    [
      page('/filter', 'filter.dev.server.ts', 'dev'),
      page('/filter', 'filter.prod.server.ts', 'prod'),
    ],
    {
      'pages/filter.dev.server.ts': pageWithSchema(
        "{ status: 'shared' | 'dev'; debug?: string }",
        '{}',
      ),
      'pages/filter.prod.server.ts': pageWithSchema("{ status: 'shared' | 'prod' }", '{}'),
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "routeUrl('/filter', { query: { status: 'shared' } });",
        '// @ts-expect-error the production query rejects dev-only values',
        "routeUrl('/filter', { query: { status: 'dev' } });",
        '// @ts-expect-error the production schema has no debug key',
        "routeUrl('/filter', { query: { status: 'shared', debug: '1' } });",
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('checks a shared query key against index-signature values in either environment', async () => {
  const result = await typecheck(
    [
      page('/filter', 'filter.dev.server.ts', 'dev'),
      page('/filter', 'filter.prod.server.ts', 'prod'),
    ],
    {
      'pages/filter.dev.server.ts': pageWithSchema("Record<string, 'on' | 'off'>", '{}'),
      'pages/filter.prod.server.ts': pageWithSchema("{ mode: 'on' | 'auto' }", '{}'),
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "routeUrl('/filter', { query: { mode: 'on' } });",
        '// @ts-expect-error dev rejects auto, even though its schema uses an index signature',
        "routeUrl('/filter', { query: { mode: 'auto' } });",
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('requires multiple URL values for array inputs', async () => {
  const result = await typecheck([page('/search', 'search.server.ts')], {
    'pages/search.server.ts': pageWithSchema(
      '{ tag: string[]; aliases?: string | string[] }',
      '{}',
    ),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/search', { query: { tag: ['one', 'two'], aliases: 'single' } });",
      '// @ts-expect-error one URL occurrence decodes to a string',
      "routeUrl('/search', { query: { tag: ['one'] } });",
      '// @ts-expect-error an empty list omits the required key',
      "routeUrl('/search', { query: { tag: [] } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('allows an empty query schema without accepting strings or unexpected keys', async () => {
  const result = await typecheck([page('/empty', 'empty.server.ts')], {
    'pages/empty.server.ts': pageWithSchema('{}', '{}'),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/empty');",
      "routeUrl('/empty', { query: {} });",
      '// @ts-expect-error query must be a record',
      "routeUrl('/empty', { query: 'abc' });",
      '// @ts-expect-error the schema declares no query keys',
      "routeUrl('/empty', { query: { typo: 1 } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('keeps each branch of a union schema input', async () => {
  const union = "{ kind: 'id'; id: string } | { kind: 'slug'; slug: string }";
  const result = await typecheck([page('/item', 'item.server.ts')], {
    'pages/item.server.ts': pageWithSchema(union, union),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/item', { query: { kind: 'id', id: '1' } });",
      "routeUrl('/item', { query: { kind: 'slug', slug: 'hello' } });",
      '// @ts-expect-error the id branch needs its id',
      "routeUrl('/item', { query: { kind: 'id' } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it.each(['number', '[string, string]'])(
  'reads raw strings when an exposed schema returns %s',
  async (output) => {
    const result = await typecheck([page('/count', 'count.server.ts')], {
      'pages/count.server.ts': `${pageWithSchema('{ page: string }', output)}export const exposeQuery = true;\n`,
      'check.ts': [
        "import type { PageQuery } from 'void/routes';",
        "declare const query: PageQuery<'/count'>;",
        'const raw: string | Array<string> | undefined = query.page;',
        '// @ts-expect-error neither a scalar nor an array is published',
        `const unsupported: ${output} = query;`,
        'void [raw, unsupported];',
      ].join('\n'),
    });
    expectClean(result, result);
  },
);

it('includes the raw fallback when only one output branch is publishable', async () => {
  const result = await typecheck([page('/count', 'count.server.ts')], {
    'pages/count.server.ts': `${pageWithSchema('{ page: string }', '{ page: number } | false')}export const exposeQuery = true;\n`,
    'check.ts': [
      "import type { PageQuery } from 'void/routes';",
      "declare const query: PageQuery<'/count'>;",
      'const both: number | string | Array<string> | undefined = query.page;',
      '// @ts-expect-error the raw fallback may leave a string',
      'const numeric: number = query.page;',
      'void [both, numeric];',
    ].join('\n'),
  });
  expectClean(result, result);
});

it('asks callers to narrow destinations with different query contracts', async () => {
  const result = await typecheck(
    [page('/a', 'a.server.ts'), page('/b', 'b.server.ts'), page('/search', 'search.server.ts')],
    {
      'pages/a.server.ts': pageWithSchema('{ q: string; debug?: string }', '{}'),
      'pages/b.server.ts': pageWithSchema('{ q: string }', '{}'),
      'pages/search.server.ts': plainLoader,
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "declare const path: '/a' | '/b';",
        "declare const mixed: '/a' | '/search';",
        '// @ts-expect-error narrow the destination before passing a query',
        "routeUrl(path, { query: { q: 'word' } });",
        '// @ts-expect-error either possible page requires a query',
        'routeUrl(path);',
        '// @ts-expect-error one possible page requires a query',
        'routeUrl(mixed);',
        "if (path === '/a') routeUrl(path, { query: { q: 'word', debug: '1' } });",
        "else routeUrl(path, { query: { q: 'word' } });",
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('permits a union destination with matching query contracts or an omitted optional query', async () => {
  const result = await typecheck(
    [
      page('/a', 'a.server.ts'),
      page('/b', 'b.server.ts'),
      page('/c', 'c.server.ts'),
      page('/free', 'free.server.ts'),
      page('/search', 'search.server.ts'),
    ],
    {
      'pages/a.server.ts': pageWithSchema('{ q?: string }', '{}'),
      'pages/b.server.ts': pageWithSchema('{ q?: string }', '{}'),
      'pages/c.server.ts': pageWithSchema('{ q?: string; debug?: string }', '{}'),
      'pages/free.server.ts': plainLoader,
      'pages/search.server.ts': plainLoader,
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "declare const same: '/a' | '/b';",
        "declare const different: '/a' | '/c';",
        "declare const untyped: '/free' | '/search';",
        "routeUrl(same, { query: { q: 'word' } });",
        "routeUrl(untyped, { query: { q: 'word' } });",
        'routeUrl(different);',
        "routeUrl(different, { hash: 'results' });",
        '// @ts-expect-error optional query contracts still differ',
        "routeUrl(different, { query: { q: 'word' } });",
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('preserves numeric index signatures for a known destination', async () => {
  const result = await typecheck([page('/levels', 'levels.server.ts')], {
    'pages/levels.server.ts': pageWithSchema("{ [key: number]: 'on' | 'off'; q?: string }", '{}'),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/levels', { query: { 0: 'on', q: 'word' } });",
      '// @ts-expect-error invalid is outside the allowed values',
      "routeUrl('/levels', { query: { 0: 'invalid' } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('distinguishes the query contracts of unions and dictionaries', async () => {
  const result = await typecheck(
    [
      page('/a', 'a.server.ts'),
      page('/b', 'b.server.ts'),
      page('/c', 'c.server.ts'),
      page('/d', 'd.server.ts'),
      page('/e', 'e.server.ts'),
      page('/f', 'f.server.ts'),
      page('/g', 'g.server.ts'),
      page('/h', 'h.server.ts'),
    ],
    {
      'pages/a.server.ts': pageWithSchema(
        "{ view: 'list'; sort?: string } | { view: 'grid' }",
        '{}',
      ),
      'pages/b.server.ts': pageWithSchema(
        "{ view: 'list' } | { view: 'grid'; sort?: string }",
        '{}',
      ),
      'pages/c.server.ts': pageWithSchema(
        "{ [key: string]: string | undefined; mode?: 'exact' }",
        '{}',
      ),
      'pages/d.server.ts': pageWithSchema('{ [key: string]: string | undefined }', '{}'),
      'pages/e.server.ts': pageWithSchema('{ q: string }', '{}'),
      'pages/f.server.ts': pageWithSchema('{ q: string; [key: string]: string }', '{}'),
      'pages/g.server.ts': pageWithSchema(
        "{ view: 'list'; [key: string]: string } | { view: 'grid' }",
        '{}',
      ),
      'pages/h.server.ts': pageWithSchema(
        "{ view: 'list' } | { view: 'grid'; [key: string]: string }",
        '{}',
      ),
      'check.ts': [
        "import { routeUrl } from 'void/routes';",
        "declare const views: '/a' | '/b';",
        "declare const dictionaries: '/c' | '/d';",
        "declare const mixed: '/e' | '/f';",
        "declare const mixedViews: '/g' | '/h';",
        '// @ts-expect-error only /a accepts sort in list view',
        "routeUrl(views, { query: { view: 'list', sort: 'asc' } });",
        '// @ts-expect-error /c only accepts exact mode',
        "routeUrl(dictionaries, { query: { mode: 'typo' } });",
        '// @ts-expect-error only /f accepts arbitrary additional keys',
        "routeUrl(mixed, { query: { q: 'word', extra: 'no' } });",
        '// @ts-expect-error only /g accepts arbitrary keys in list view',
        "routeUrl(mixedViews, { query: { view: 'list', extra: 'no' } });",
        "routeUrl('/a', { query: { view: 'list', sort: 'asc' } });",
        "routeUrl('/d', { query: { mode: 'typo' } });",
        "routeUrl('/f', { query: { q: 'word', extra: 'yes' } });",
        "routeUrl('/g', { query: { view: 'list', extra: 'yes' } });",
        'routeUrl(dictionaries);',
      ].join('\n'),
    },
  );
  expectClean(result, result);
});

it('only accepts null for query fields that can be omitted', async () => {
  const result = await typecheck([page('/search', 'search.server.ts')], {
    'pages/search.server.ts': pageWithSchema('{ q: string | null; detail?: string | null }', '{}'),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/search', { query: { q: 'word', detail: null } });",
      '// @ts-expect-error null omits the required q key',
      "routeUrl('/search', { query: { q: null } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('can omit an optional dictionary key with a null value', async () => {
  const result = await typecheck([page('/search', 'search.server.ts')], {
    'pages/search.server.ts': pageWithSchema('Record<string, string | null>', '{}'),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/search');",
      "routeUrl('/search', { query: { tag: null } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('accepts arrays whose zero and one value encodings are accepted by the same schema', async () => {
  const fields = "{ tag?: string | string[]; all?: string[]; color?: 'red' | string[] }";
  const result = await typecheck([page('/filters', 'filters.server.ts')], {
    'pages/filters.server.ts': pageWithSchema(fields, fields),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      'declare const selected: string[];',
      "routeUrl('/filters', { query: { tag: selected, all: [], color: ['red'] } });",
      '// @ts-expect-error the only allowed scalar color is red',
      "routeUrl('/filters', { query: { color: ['blue'] } });",
      '// @ts-expect-error all does not accept a scalar',
      "routeUrl('/filters', { query: { all: ['one'] } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('keeps tuple length and positional values when converting query inputs', async () => {
  const result = await typecheck([page('/range', 'range.server.ts')], {
    'pages/range.server.ts': pageWithSchema("{ bounds: ['min', 'max'] }", '{ bounds: string[] }'),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/range', { query: { bounds: ['min', 'max'] } });",
      '// @ts-expect-error tuple positions are checked',
      "routeUrl('/range', { query: { bounds: ['max', 'min'] } });",
      '// @ts-expect-error tuple length is checked',
      "routeUrl('/range', { query: { bounds: ['min'] } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('types functional query updates and explicit query defaults', async () => {
  const input = "{ status: 'all' | 'open' | 'shipped'; sort?: 'newest' | 'oldest'; page?: number }";
  const output = "{ status: 'all' | 'open' | 'shipped'; sort: 'newest' | 'oldest'; page: number }";
  const result = await typecheck([page('/orders', 'orders.server.ts')], {
    'pages/orders.server.ts': `${pageWithSchema(input, output)}export const exposeQuery = true;\n`,
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "import type { VoidRouter } from 'void/pages-client';",
      'declare const router: VoidRouter;',
      "router.visit({ pathname: '/orders', query: (previous) => { const value: { status: 'all' | 'open' | 'shipped'; sort: 'newest' | 'oldest'; page: number } = previous; return { ...value, status: 'open', page: 1 }; } });",
      "router.visit({ pathname: '/orders', query: { status: 'open' }, queryDefaults: { sort: 'newest', page: 1 } });",
      "routeUrl('/orders', { query: { status: 'open' }, queryDefaults: { sort: 'newest', page: 1 } });",
      '// @ts-expect-error the updater result is checked against the schema input',
      "router.visit({ pathname: '/orders', query: (previous) => ({ ...previous, status: 'void' }) });",
      '// @ts-expect-error the updater must return the required keys',
      "router.visit({ pathname: '/orders', query: () => ({ page: 2 }) });",
      '// @ts-expect-error query defaults check schema keys',
      "routeUrl('/orders', { query: { status: 'open' }, queryDefaults: { statsu: 'newest' } });",
      '// @ts-expect-error query defaults check schema values',
      "router.visit({ pathname: '/orders', query: { status: 'open' }, queryDefaults: { page: '1' } });",
      '// @ts-expect-error query defaults cannot remove a required key',
      "routeUrl('/orders', { query: { status: 'open' }, queryDefaults: { status: 'open' } });",
      '// @ts-expect-error query defaults cannot remove a required key',
      "router.visit({ pathname: '/orders', query: { status: 'open' }, queryDefaults: { status: 'open' } });",
      "const defaults = { status: 'open', page: 1 } as const;",
      '// @ts-expect-error a shared defaults object cannot remove status either',
      "routeUrl('/orders', { query: defaults, queryDefaults: defaults });",
      '// @ts-expect-error spreading defaults into a visit must also preserve status',
      "router.visit({ pathname: '/orders', query: () => defaults, queryDefaults: { ...defaults } });",
      '// @ts-expect-error routeUrl does not accept a query updater',
      "routeUrl('/orders', { query: (previous: { status: 'open' }) => previous });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('rejects a query updater for destinations with different schemas', async () => {
  const result = await typecheck([page('/a', 'a.server.ts'), page('/b', 'b.server.ts')], {
    'pages/a.server.ts': pageWithSchema('{ q: string; debug?: string }', '{}'),
    'pages/b.server.ts': pageWithSchema('{ q: string }', '{}'),
    'check.ts': [
      "import type { VoidRouter } from 'void/pages-client';",
      'declare const router: VoidRouter;',
      "declare const path: '/a' | '/b';",
      '// @ts-expect-error narrow the destination before passing a query updater',
      "router.visit({ pathname: path, query: (previous: { q: string }) => ({ ...previous, debug: '1' }) });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('preserves required query keys when the schema also accepts arbitrary keys', async () => {
  const result = await typecheck([page('/orders', 'orders.server.ts')], {
    'pages/orders.server.ts': pageWithSchema(
      '{ status: string; page?: number; [key: string]: unknown }',
      '{ status: string; page: number }',
    ),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "const query = { status: 'paid', page: 1 };",
      "routeUrl('/orders', { query, queryDefaults: { page: 1, sort: 'newest' } });",
      '// @ts-expect-error the index signature does not make status optional',
      "routeUrl('/orders', { query, queryDefaults: { status: 'paid', page: 1 } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('rejects query defaults when the schema has no optional keys', async () => {
  const result = await typecheck([page('/required', 'required.server.ts')], {
    'pages/required.server.ts': `${pageWithSchema('{ status: string }', '{ status: string }')}export const exposeQuery = true;\n`,
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "import type { VoidRouter } from 'void/pages-client';",
      'declare const router: VoidRouter;',
      "routeUrl('/required', { query: { status: 'paid' } });",
      '// @ts-expect-error schema has no optional query keys',
      "routeUrl('/required', { query: { status: 'paid' }, queryDefaults: { status: 'paid' } });",
      '// @ts-expect-error schema has no optional query keys',
      "router.visit({ pathname: '/required', query: { status: 'paid' }, queryDefaults: { status: 'paid' } });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('types the updater result against the schema input when output differs', async () => {
  const result = await typecheck([page('/coerce', 'coerce.server.ts')], {
    'pages/coerce.server.ts': `${pageWithSchema('{ page: string }', '{ page: number }')}export const exposeQuery = true;\n`,
    'check.ts': [
      "import type { VoidRouter } from 'void/pages-client';",
      'declare const router: VoidRouter;',
      "router.visit({ pathname: '/coerce', query: (previous) => ({ page: String(previous.page) }) });",
      '// @ts-expect-error the updater returns schema input values',
      "router.visit({ pathname: '/coerce', query: (previous) => ({ page: previous.page }) });",
    ].join('\n'),
  });
  expectClean(result, result);
});

it('keeps URL values checked when the whole schema input is unknown', async () => {
  // A preprocessed object schema takes `unknown` as its input.
  const result = await typecheck([page('/search', 'search.server.ts')], {
    'pages/search.server.ts': pageWithSchema('unknown', '{ page: number }'),
    'check.ts': [
      "import { routeUrl } from 'void/routes';",
      "routeUrl('/search');",
      "routeUrl('/search', { query: { page: 2 } });",
      '// @ts-expect-error a query string cannot carry an object',
      "routeUrl('/search', { query: { page: { n: 2 } } });",
    ].join('\n'),
  });
  expectClean(result, result);
});
