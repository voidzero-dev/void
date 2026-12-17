import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import type { PageDefinition } from '../../src/pages/types.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const packages = join(import.meta.dirname, '..', '..', '..');
const roots: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

function page(pattern: string): PageDefinition {
  const base = pattern.slice(1);
  return {
    pattern,
    componentPath: `${base}.tsx`,
    serverPath: `${base}.server.ts`,
    componentId: base,
    params: [],
    catchAll: false,
    methods: ['loader'],
    ssrMode: 'auto',
    prerenderMode: 'auto',
    renderMode: 'server',
    shouldPrerender: false,
    island: false,
    clientProps: true,
  };
}

/** Type-checks `check.ts` against the routes generated for `servers` (page path to source). */
async function typecheck(servers: Record<string, string>, check: Array<string>) {
  const root = await mkdtemp(join(tmpdir(), 'void-page-client-props-types-'));
  roots.push(root);
  const { dts } = generateRouteTypes(
    {
      routes: [],
      middleware: [],
      jobs: [],
      queues: [],
      pages: { pages: Object.keys(servers).map(page), layouts: [], namedLayouts: [] },
    } satisfies ScanResult,
    join(root, 'routes'),
    join(root, '.void'),
    join(root, 'pages'),
  );
  const files: Record<string, string> = {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        lib: ['ES2022', 'DOM'],
        types: [],
        strict: true,
        noEmit: true,
        // `void` and the adapters' declarations need Workers and framework types
        // that this fixture does not load.
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        paths: {
          void: [join(packages, 'void/dist/index.d.mts')],
          'void/routes': [join(root, 'routes-base.d.ts')],
          '@void/react': [join(packages, 'react/dist/index.d.mts')],
          '@void/vue': [join(packages, 'vue/dist/index.d.mts')],
          '@void/svelte': [join(packages, 'svelte/dist/runtime/index.d.ts')],
          '@void/solid': [join(packages, 'solid/dist/runtime/index.d.mts')],
        },
      },
      files: ['.void/routes.d.ts', 'check.ts'],
    }),
    '.void/routes.d.ts': dts,
    'routes-base.d.ts': 'export {};',
    'check.ts': ["import type { PageClientProps } from 'void/routes';", ...check].join('\n'),
  };
  for (const [path, source] of Object.entries(servers)) {
    files[`pages${path}.server.ts`] = source;
  }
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
  const result = await spawnAsync(process.execPath, [tsrs, '-p', join(root, 'tsconfig.json')], {
    encoding: 'utf8',
    cwd: root,
  });
  return { output: result.stdout + result.stderr, status: result.status };
}

/**
 * A loader whose deferred props use `source`'s `Deferred` type: required, optional and in
 * a union. `status` is a plain prop with the members of a deferred state and more.
 */
const deferredLoader = (source: string) => `
import { defineHandler } from 'void';
import type { Deferred } from '${source}';

declare const props: {
  count: Deferred<number>;
  extra?: Deferred<number>;
  either: number | Deferred<number>;
  status: { loading: false; value: number; error: null; updatedAt: string };
};
export const loader = defineHandler(async () => props);
`;

const deferredChecks = (path: string) => {
  const name = path.slice(1);
  const page = `PageClientProps<'${path}'>`;
  const rest = [
    '  either: 24,',
    "  status: { loading: false, value: 24, error: null, updatedAt: 'now' },",
  ];
  return [
    `export const ${name}: ${page} = () => ({`,
    '  count: Promise.resolve(24),',
    ...rest,
    '});',
    `export const ${name}_optional: ${page} = () => ({`,
    '  count: Promise.resolve(24),',
    '  extra: Promise.resolve(24),',
    ...rest,
    '});',
    `export const ${name}_either: ${page} = () => ({`,
    '  count: Promise.resolve(24),',
    '  either: Promise.resolve(24),',
    rest[1],
    '});',
    `export const ${name}_value: ${page} = () => ({`,
    '  // @ts-expect-error a deferred prop must be a promise',
    '  count: 24,',
    ...rest,
    '});',
    `export const ${name}_wrong: ${page} = () => ({`,
    '  // @ts-expect-error a promise of another value',
    "  count: Promise.resolve('24'),",
    ...rest,
    '});',
    `export const ${name}_optional_value: ${page} = () => ({`,
    '  count: Promise.resolve(24),',
    '  // @ts-expect-error an optional deferred prop must be a promise too',
    '  extra: 24,',
    ...rest,
    '});',
    `export const ${name}_status: ${page} = () => ({`,
    '  count: Promise.resolve(24),',
    rest[0],
    '  // @ts-expect-error a plain prop shaped like a deferred state is not deferred',
    '  status: Promise.resolve(24),',
    '});',
  ];
};

it('takes a promise for deferred props typed with void or any adapter, and only for those', async () => {
  const sources = {
    '/core': 'void',
    '/react': '@void/react',
    '/vue': '@void/vue',
    '/svelte': '@void/svelte',
    '/solid': '@void/solid',
  };
  const result = await typecheck(
    Object.fromEntries(
      Object.entries(sources).map(([path, source]) => [path, deferredLoader(source)]),
    ),
    Object.keys(sources).flatMap(deferredChecks),
  );
  expect(result.output).toBe('');
  expect(result.status).toBe(0);
});

it('keeps the type of a plain prop shaped like a deferred state', async () => {
  const result = await typecheck(
    {
      '/status': [
        "import { defineHandler } from 'void';",
        '',
        'declare const props: { status: { loading: boolean; value: string; error: null } };',
        'export const loader = defineHandler(async () => props);',
      ].join('\n'),
    },
    [
      "export const status: PageClientProps<'/status'> = () => ({",
      "  status: { loading: false, value: 'ready', error: null },",
      '});',
      "export const promised: PageClientProps<'/status'> = () => ({",
      '  // @ts-expect-error the prop is not deferred',
      "  status: Promise.resolve('ready'),",
      '});',
    ],
  );
  expect(result.output).toBe('');
  expect(result.status).toBe(0);
});

it('keeps the type of any, unknown and index-signature props', async () => {
  const result = await typecheck(
    {
      '/loose': [
        "import { defineHandler } from 'void';",
        '',
        'declare const props: {',
        '  json: any;',
        '  meta: unknown;',
        '  counts: Record<string, number>;',
        '  bag: { [key: string]: unknown };',
        '};',
        'export const loader = defineHandler(async () => props);',
      ].join('\n'),
    },
    [
      "export const loose: PageClientProps<'/loose'> = () => ({",
      '  json: 24,',
      '  meta: 24,',
      '  counts: { x: 1 },',
      '  bag: { x: 1 },',
      '});',
      "export const wrongCount: PageClientProps<'/loose'> = () => ({",
      '  json: 24,',
      '  meta: 24,',
      '  counts: {',
      '    // @ts-expect-error an index signature keeps its value type',
      "    x: 'one',",
      '  },',
      '  bag: {},',
      '});',
    ],
  );
  expect(result.output).toBe('');
  expect(result.status).toBe(0);
});

it('reads the props of a loader not wrapped in defineHandler()', async () => {
  const result = await typecheck(
    {
      '/declaration': 'export async function loader() {\n  return { count: 24 };\n}\n',
      '/arrow': [
        'export const loader = async (c: { req: unknown }) =>',
        "  c.req ? { count: 24 } : new Response(null, { status: 302, headers: { location: '/' } });",
      ].join('\n'),
    },
    [
      "export const declaration: PageClientProps<'/declaration'> = () => ({ count: 24 });",
      "export const arrow: PageClientProps<'/arrow'> = () => ({ count: 24 });",
      '// @ts-expect-error a prop the loader returns is missing',
      "export const missing: PageClientProps<'/declaration'> = () => ({});",
      "export const wrong: PageClientProps<'/arrow'> = () => ({",
      '  // @ts-expect-error a value the loader never returns',
      "  count: '24',",
      '});',
    ],
  );
  expect(result.output).toBe('');
  expect(result.status).toBe(0);
});
