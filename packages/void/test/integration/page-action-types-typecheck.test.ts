import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import { scanPages } from '../../src/pages/scan.ts';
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

function page(env: 'dev' | 'prod', methods: Array<string>): PageDefinition {
  return {
    pattern: '/contact',
    componentPath: `contact.${env}.vue`,
    serverPath: `contact.${env}.server.ts`,
    componentId: `contact.${env}`,
    params: [],
    catchAll: false,
    methods,
    ssrMode: 'auto',
    prerenderMode: 'auto',
    renderMode: 'server',
    shouldPrerender: false,
    island: false,
    env,
  };
}

const schema = (body: string) =>
  [
    "import { defineHandler } from 'void';",
    'type Schema<T> = {',
    "  readonly '~standard': {",
    '    readonly version: 1;',
    '    readonly vendor: string;',
    '    readonly validate: (value: unknown) => { value: T };',
    '    readonly types?: { readonly input: T; readonly output: T };',
    '  };',
    '};',
    `declare const body: Schema<${body}>;`,
  ].join('\n');

async function typecheck(
  pages: Array<PageDefinition> | 'dev' | 'prod' | undefined,
  files: Record<string, string>,
) {
  const root = await mkdtemp(join(tmpdir(), 'void-page-action-types-'));
  roots.push(root);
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
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        paths: {
          void: [join(voidDist, 'index.d.mts')],
          '@void/react': [join(voidDist, '../../react/dist/index.d.mts')],
          // Shipped helper aliases must not hide defects in the generated helpers.
          'void/routes': [join(root, 'routes-base.d.ts')],
          'routes-stub': [join(voidDist, 'routes-stub.d.mts')],
        },
      },
      files: ['.void/routes.d.ts', 'check.ts'],
    }),
    'package.json': '{"type":"module"}',
    'routes-base.d.ts': 'export {};',
    ...files,
  };
  await Promise.all(
    Object.entries(all).map(async ([path, content]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), content);
    }),
  );
  const { dts } = generateRouteTypes(
    {
      routes: [],
      middleware: [],
      jobs: [],
      queues: [],
      pages: Array.isArray(pages)
        ? { pages, layouts: [], namedLayouts: [] }
        : await scanPages(root, { environment: pages }),
    } satisfies ScanResult,
    join(root, 'routes'),
    join(root, '.void'),
    join(root, 'pages'),
  );
  await mkdir(join(root, '.void'), { recursive: true });
  await writeFile(join(root, '.void/routes.d.ts'), dts);
  const tsrs = join(
    dirname(createRequire(import.meta.url).resolve('tsrs/package.json')),
    'bin/tsrs',
  );
  return await spawnAsync(process.execPath, [tsrs, '-p', join(root, 'tsconfig.json')], {
    encoding: 'utf8',
  });
}

// The same constraint every adapter's useForm puts on its URL.
const useForm = [
  "import type { ActionFormOptions, ActionUrl, ResolveActionBody } from 'void/routes';",
  'declare function useForm<U extends ActionUrl & string>(url: U, body: ResolveActionBody<U>, options?: ActionFormOptions<U>): void;',
];

it('accepts query parameters on generated named action URLs without losing body or route params', async () => {
  const result = await typecheck(
    [{ ...page('dev', ['actions']), pattern: '/contact/:id', params: ['id'] }],
    {
      'pages/contact.dev.server.ts': `${schema('{ title: string }')}
export const actions = { save: defineHandler.withValidator({ body })(() => ({ ok: true })) };`,
      'check.ts': [
        ...useForm,
        "import type { ParseActionUrl, ResolveActionParams } from 'void/routes';",
        "useForm('/contact/[id]?save&tab=profile&page=2', { title: 'Saved' });",
        "useForm('/contact/[id]?save', { title: 'Saved' }, { params: { id: '1' }, throwOnError: false });",
        '// @ts-expect-error the error-handling option is boolean',
        "useForm('/contact/[id]?save', { title: 'Saved' }, { params: { id: '1' }, throwOnError: 'false' });",
        "useForm('/contact/:id?save&tab=profile', { title: 'Saved' });",
        "const name: ParseActionUrl<'/contact/[id]?save&tab=profile'>['action'] = 'save';",
        "const params: ResolveActionParams<'/contact/[id]?save&tab=profile'> = { id: '1' };",
        '// @ts-expect-error the body remains typed',
        "useForm('/contact/[id]?save&tab=profile', { title: 1 });",
        '// @ts-expect-error only declared actions are accepted',
        "useForm('/contact/[id]?remove&tab=profile', { title: 'Saved' });",
        '// @ts-expect-error route parameters remain typed',
        "const wrongParams: ResolveActionParams<'/contact/[id]?save&tab=profile'> = { other: '1' };",
        '// @ts-expect-error the first query segment is the action name',
        "useForm('/contact/[id]?tab=profile&save', { title: 'Saved' });",
      ].join('\n'),
    },
  );
  expect(result.stdout + result.stderr).toBe('');
  expect(result.status).toBe(0);
});

describe('page action types for a .dev + .prod page pair', () => {
  it('accepts the body of each page when the two bodies differ', async () => {
    const companion = (age: string) =>
      `${schema(`{ email: string; age: ${age} }`)}
export const action = defineHandler.withValidator({ body })(() => ({ ok: true }));`;
    const result = await typecheck([page('dev', ['action']), page('prod', ['action'])], {
      'pages/contact.dev.server.ts': companion('string'),
      'pages/contact.prod.server.ts': companion('number'),
      'check.ts': [
        ...useForm,
        "useForm('/contact', { email: 'a@b.c', age: '1' });",
        "useForm('/contact', { email: 'a@b.c', age: 1 });",
        '// @ts-expect-error the body is still typed',
        "useForm('/contact', { email: 1, age: 1 });",
      ].join('\n'),
    });
    expect(result.stdout + result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('accepts both URLs when only one page of the pair has named actions', async () => {
    const result = await typecheck([page('dev', ['action']), page('prod', ['actions'])], {
      'pages/contact.dev.server.ts': `${schema('{ email: string }')}
export const action = defineHandler.withValidator({ body })(() => ({ ok: true }));`,
      'pages/contact.prod.server.ts': `${schema('{ title: string }')}
export const actions = { save: defineHandler.withValidator({ body })(() => ({ ok: true })) };`,
      'check.ts': [
        ...useForm,
        "useForm('/contact', { email: 'a@b.c' });",
        '// @ts-expect-error the single action body is still typed',
        "useForm('/contact', { email: 1 });",
        "useForm('/contact?save', { title: 'x' });",
        '// @ts-expect-error the named action body is still typed',
        "useForm('/contact?save', { title: 1 });",
      ].join('\n'),
    });
    expect(result.stdout + result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('accepts the named actions of each page when the two sets differ', async () => {
    const companion = (name: string) =>
      `${schema('{ title: string }')}
export const actions = { ${name}: defineHandler.withValidator({ body })(() => ({ ok: true })) };`;
    const result = await typecheck([page('dev', ['actions']), page('prod', ['actions'])], {
      'pages/contact.dev.server.ts': companion('save'),
      'pages/contact.prod.server.ts': companion('publish'),
      'check.ts': [
        ...useForm,
        "useForm('/contact?save', { title: 'x' });",
        "useForm('/contact?publish', { title: 'x' });",
        '// @ts-expect-error neither page has this action',
        "useForm('/contact?remove', { title: 'x' });",
      ].join('\n'),
    });
    expect(result.stdout + result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});

it.each(['dev', 'prod', undefined] as const)(
  'infers action results in the real React adapter for a %s scan',
  async (environment) => {
    const result = await typecheck(environment, {
      'pages/items/[id].dev.vue': '<template><p>dev</p></template>',
      'pages/items/[id].prod.vue': '<template><p>prod</p></template>',
      'pages/items/[id].dev.server.ts': `${schema('{ title: string }')}
import { definePageAction, defineMiddleware } from 'void';
export const action = definePageAction(defineHandler(defineMiddleware((_c, next) => next()),
  defineHandler.withValidator({ body })(() => ({ total: 1n }))), { reload: false });`,
      'pages/items/[id].prod.server.ts': `${schema('{ title: string }')}
import { definePageAction } from 'void';
export const actions = {
  default: definePageAction(defineHandler.withValidator({ body })(() => new Date()), { reload: false }),
  empty: definePageAction(defineHandler(() => {}), { reload: false }),
  unwrapped: defineHandler(() => ({ hidden: true })),
};`,
      'check.ts': [
        "import { action } from '@void/react';",
        "import type { PageActionMap as GeneratedActions, ResolveActionResult } from 'void/routes';",
        "import type { ResolveActionResult as StubResult } from 'routes-stub';",
        "declare module 'routes-stub' { interface PageActionMap extends GeneratedActions {} }",
        'type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;',
        'type Assert<T extends true> = T;',
        'type Single = { total: bigint };',
        `type Default = ${environment === 'dev' ? 'Single' : environment === 'prod' ? 'Date' : 'Single | Date'};`,
        "type GeneratedBare = Assert<Equal<ResolveActionResult<'/items/[id]'>, Default>>;",
        "type GeneratedEmptyQuery = Assert<Equal<ResolveActionResult<'/items/[id]?'>, Default>>;",
        "type StubBare = Assert<Equal<StubResult<'/items/[id]'>, Default>>;",
        "type StubEmptyQuery = Assert<Equal<StubResult<'/items/[id]?'>, Default>>;",
        "type StubNamed = Assert<Equal<StubResult<'/items/[id]?default&tab=profile'>, Default>>;",
        `type Unlisted = Assert<Equal<ResolveActionResult<'/items/[id]?missing'>, ${environment === 'prod' ? 'never' : 'Single'}>>;`,
        'const params = { id: "1" };',
        'const data = { title: "draft" };',
        ...(environment !== 'prod'
          ? [
              "const single = await action('/items/[id]', { params, data });",
              'if (single.ok) { type Result = Assert<Equal<typeof single.result, Default | undefined>>; }',
              '// @ts-expect-error validator body is still checked',
              "await action('/items/[id]', { params, data: { title: 42 } });",
            ]
          : []),
        ...(environment !== 'dev'
          ? [
              "const named = await action('/items/[id]?default&tab=profile', { params, data });",
              'if (named.ok) { type Result = Assert<Equal<typeof named.result, Default | undefined>>; }',
              "const empty = await action('/items/[id]?empty', { params });",
              `if (empty.ok) { type Result = Assert<Equal<typeof empty.result, ${environment === 'prod' ? '' : 'Single | '}void | undefined>>; }`,
              "const unwrapped = await action('/items/[id]?unwrapped', { params });",
              `if (unwrapped.ok) { type Result = Assert<Equal<typeof unwrapped.result, ${environment === 'prod' ? 'undefined' : 'Single | undefined'}>>; }`,
              '// @ts-expect-error the route requires params',
              "await action('/items/[id]?default', { data });",
            ]
          : []),
      ].join('\n'),
    });
    expect(result.stdout + result.stderr).toBe('');
    expect(result.status).toBe(0);
  },
);
