import { globSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { INTERNAL_ENTRIES } from '../../src/oxlint-plugin/rules/no-internals.ts';

const workspaceRoot = join(import.meta.dirname, '..', '..', '..', '..');
let playground: IsolatedPlayground;

beforeAll(async () => {
  playground = await createIsolatedPlayground(workspaceRoot, 'playground/react-pages');
});

afterAll(async () => {
  await playground?.cleanup();
});

type LintRun = {
  /** `file: message` for each report, sorted. */
  reports: Array<string>;
  read: (file: string) => Promise<string>;
};

/** Run `vp lint` in an app that loads the plugin from its installed `void` package. */
async function lint(
  name: string,
  rules: Record<string, string>,
  files: Record<string, string>,
  { fix = false, config = '' } = {},
): Promise<LintRun> {
  const root = join(playground.root, `.tmp-lint-${name}`);
  const app = {
    'package.json': JSON.stringify({ type: 'module', dependencies: { '@void/react': '*' } }),
    'vite.config.ts': `import { defineConfig } from 'vite-plus';
export default defineConfig({ lint: { jsPlugins: ['void/oxlint-plugin'], categories: { correctness: 'off' }, rules: ${JSON.stringify(rules)}, ${config} } });
`,
    ...files,
  };
  // Git ignores the test's folder, and oxlint skips ignored files. In a repository of its own, the
  // app doesn't get those ignore rules.
  await mkdir(join(root, '.git'), { recursive: true });
  for (const [file, source] of Object.entries(app)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), source);
  }
  const { stdout, stderr } = await spawnAsync(
    process.execPath,
    [
      join(workspaceRoot, 'packages/void/node_modules/vite-plus/bin/vp'),
      'lint',
      '--format',
      'json',
      ...(fix ? ['--fix'] : []),
    ],
    { cwd: root, encoding: 'utf8' },
  );
  const start = stdout.indexOf('{');
  if (start === -1) {
    throw new Error(`vp lint printed no JSON.\n${stdout}${stderr}`);
  }
  const { diagnostics, number_of_files } = JSON.parse(stdout.slice(start)) as {
    number_of_files: number;
    diagnostics: Array<{ filename: string; message: string; code?: string }>;
  };
  if (number_of_files === 0) {
    throw new Error(`vp lint found no files.\n${stdout}${stderr}`);
  }
  return {
    reports: diagnostics.map(({ filename, message }) => `${filename}: ${message}`).sort(),
    read: async (file) => await readFile(join(root, file), 'utf8'),
  };
}

describe('void/import-cloudflare-types', () => {
  const rules = { 'void/import-cloudflare-types': 'error' };

  it('reports a type without an import, and nothing that the app declares', async () => {
    const { reports } = await lint(
      'types',
      rules,
      {
        'src/missing.ts': 'export const f = (r2: R2Bucket, kv: KVNamespace) => [r2, kv];\n',
        'src/drizzle.ts': 'export const f = (db: D1Database, r: D1Result) => [db, r];\n',
        'src/imported.ts':
          "import type { R2Bucket } from 'void/cloudflare';\nexport const f = (db: R2Bucket) => db;\n",
        'src/own.ts':
          'interface Queue { size: number }\ntype Fetcher = string;\nexport const f = <Ai,>(q: Queue, s: Fetcher, a: Ai) => [q, s, a];\n',
        'src/global.d.ts': 'interface Workflow { mine: true }\n',
        'src/uses-global.ts': 'export const f = (w: Workflow) => w;\n',
        '.nuxt/types/imports.d.ts':
          "export {}\ndeclare global {\n  export type { Message } from '../../src/message'\n}\n",
        'src/auto-imported.ts': 'export const f = (m: Message) => m;\n',
        'src/namespace.ts': 'export const f = (env: Cloudflare.Env) => env;\n',
        'src/configured.ts': 'export const f = (c: Container) => c;\n',
        'src/browser.ts':
          'export const f = (r: Response, e: Element, h: HeadersInit, t: Text) => [r, e, h, t];\n',
        'src/standard.ts': 'export const f = (d: Disposable, p: Promise<void>) => [d, p];\n',
        'src/value.ts':
          'export const r = new HTMLRewriter();\nexport type W = typeof WebSocketPair;\n',
        'src/blocks.vue':
          '<script lang="ts">\nexport interface Pipeline { id: number }\n</script>\n<script setup lang="ts">\ndefineProps<{ pipeline: Pipeline; queue: Queue }>();\n</script>\n<template><p /></template>\n',
      },
      { config: "globals: { Container: 'readonly' }" },
    );
    expect(reports).toEqual([
      "src/blocks.vue: Import Queue from 'void/cloudflare'.",
      "src/missing.ts: Import KVNamespace, R2Bucket from 'void/cloudflare'.",
    ]);
  });

  it('adds the import where it belongs', async () => {
    const { reports, read } = await lint(
      'fix',
      rules,
      {
        'src/plain.ts': 'export const f = (db: R2Bucket) => db;\n',
        'src/imports.ts':
          'import { x } from "./x";\nexport const f = (db: R2Bucket, c: ExecutionContext) => [db, c, x];\n',
        'src/existing.ts':
          "import type { Fetcher } from 'void/cloudflare';\nexport const f = (s: Fetcher, db: R2Bucket) => [s, db];\n",
        'src/directive.tsx': "'use client';\n\nexport const f = (db: R2Bucket) => db;\n",
        'src/page.vue':
          '<script setup lang="ts">\nconst props = defineProps<{ db: R2Bucket }>();\n</script>\n<template><p>{{ props }}</p></template>\n',
        'src/page.svelte':
          '<script lang="ts">\nlet { db }: { db: R2Bucket } = $props();\n</script>\n<p>{db}</p>\n',
        'src/script.d.ts': 'interface Env { DB: R2Bucket }\n',
      },
      { fix: true },
    );
    // An import would make the file's own globals local, so this one is only reported.
    expect(reports).toEqual([
      expect.stringMatching(/^src\/script\.d\.ts: .*import\('void\/cloudflare'\)\.R2Bucket/),
    ]);
    expect(await read('src/plain.ts')).toBe(
      "import type { R2Bucket } from 'void/cloudflare';\nexport const f = (db: R2Bucket) => db;\n",
    );
    expect(await read('src/imports.ts')).toMatch(
      /^import type \{ ExecutionContext, R2Bucket \} from "void\/cloudflare";\nimport \{ x \} from "\.\/x";\n/,
    );
    expect(await read('src/existing.ts')).toMatch(
      /^import type \{ Fetcher, R2Bucket \} from 'void\/cloudflare';\n/,
    );
    expect(await read('src/directive.tsx')).toMatch(
      /^'use client';\nimport type \{ R2Bucket \} from 'void\/cloudflare';\n/,
    );
    expect(await read('src/page.vue')).toContain(
      '<script setup lang="ts">\nimport type { R2Bucket } from \'void/cloudflare\';\n',
    );
    expect(await read('src/page.svelte')).toContain(
      '<script lang="ts">\nimport type { R2Bucket } from \'void/cloudflare\';\n',
    );
    expect(await read('src/script.d.ts')).toBe('interface Env { DB: R2Bucket }\n');
  });
});

const handlers =
  "import { defineHandler, defineMiddleware, requestLocal } from 'void';\nimport { getSession, getUser } from 'void/auth';\nimport { kv } from 'void/kv';\n";

describe('void/no-shared-request-state', () => {
  const rules = { 'void/no-shared-request-state': 'warn' };

  it('warns about request data in a module variable', async () => {
    const wrong = {
      user: 'let user;\nexport const loader = defineHandler(() => { user = getUser(); });',
      lazy: "let user;\nexport const GET = defineHandler((c) => { user ??= c.get('user'); });",
      field:
        'const state = {};\nexport const GET = defineHandler((c) => { state.user = c.var.user; });',
      map: "const cache = new Map();\nexport const GET = defineHandler(() => { cache.set('current', getSession()); });",
      array:
        'const seen = [];\nexport const POST = defineHandler(async (c) => { const body = await c.req.json(); seen.push({ body }); });',
      header:
        "let token;\nexport default defineMiddleware((c, next) => { token = c.req.header('authorization')?.slice(7); return next(); });",
      context:
        'let context;\nexport default defineMiddleware((c, next) => { context = c; return next(); });',
      input:
        'let last;\nexport const action = defineHandler.withValidator({})((c, { body }) => { last = body.text.trim(); });',
      callback:
        "let user;\nexport const GET = defineHandler((c) => { [1].forEach(() => { user = c.get('user'); }); });",
    };
    const { reports } = await lint(
      'state-wrong',
      rules,
      Object.fromEntries(
        Object.entries(wrong).map(([name, source]) => [`routes/${name}.ts`, handlers + source]),
      ),
    );
    expect(reports.map((report) => report.split(':')[0])).toEqual(
      Object.keys(wrong)
        .map((name) => `routes/${name}.ts`)
        .sort(),
    );
    expect(reports.join('\n')).toContain(
      "'user' is shared by all requests, so the next one can read the signed-in user. Keep it in requestLocal() from 'void'.",
    );
  });

  it('is quiet about what requests can share', async () => {
    const right = {
      cache:
        "const posts = new Map();\nexport const GET = defineHandler(async (c) => { const slug = c.req.param('slug'); posts.set(slug, await kv.get('post:' + slug)); });",
      config:
        "let config;\nexport const GET = defineHandler(async () => { config ??= await kv.get('config'); });",
      client:
        "let client;\nexport const GET = defineHandler((c) => { client ??= new URL(c.env.API); client ??= c.get('client'); });",
      counter:
        'let hits = 0;\nconst paths = {};\nexport const GET = defineHandler((c) => { hits += 1; paths[c.req.path] = (paths[c.req.path] ?? 0) + 1; });',
      local:
        "const current = requestLocal(() => null);\nexport const GET = defineHandler((c) => { current.set(c.get('user')); });",
      keyed:
        'const users = new Map();\nconst byId = {};\nexport const GET = defineHandler(() => { const user = getUser(); users.set(user.id, user); byId[user.id] = user; });',
      collections:
        "const ids = new Set();\nconst seen = new WeakMap();\nexport const GET = defineHandler((c) => { ids.add(c.req.param('id')); seen.set(c, getUser()); });",
      inside:
        "let user = 1;\nexport const GET = defineHandler((c) => { let user; user = c.get('user'); const list = []; list.push(user); });\nexport { user };",
      derived:
        "let plans;\nexport const GET = defineHandler(async (c) => { plans = await loadPlans(c.get('user')); });",
    };
    const { reports } = await lint(
      'state-right',
      rules,
      Object.fromEntries(
        Object.entries(right).map(([name, source]) => [`routes/${name}.ts`, handlers + source]),
      ),
    );
    expect(reports).toEqual([]);
  });
});

describe('void/no-server-import-in-page', () => {
  const rules = { 'void/no-server-import-in-page': 'warn' };
  const useDb = "import { db } from 'void/db';\nexport default () => String(db);\n";

  it('warns about pages, layouts and error pages in every framework', async () => {
    const { reports } = await lint('pages-wrong', rules, {
      'pages/index.tsx': useDb,
      'pages/layout.jsx': useDb,
      'pages/_error.tsx': useDb,
      'pages/_layouts/admin.tsx': useDb,
      'pages/about.vue':
        "<script setup>\nimport { kv } from 'void/kv';\n</script>\n<template>{{ kv }}</template>\n",
      'pages/files.svelte':
        "<script>\nimport { storage } from 'void/storage';\n</script>\n{storage}\n",
    });
    expect(reports.map((report) => report.split(':')[0])).toEqual([
      'pages/_error.tsx',
      'pages/_layouts/admin.tsx',
      'pages/about.vue',
      'pages/files.svelte',
      'pages/index.tsx',
      'pages/layout.jsx',
    ]);
    expect(reports.at(-2)).toBe(
      "pages/index.tsx: This page also runs in the browser, where 'void/db' doesn't work. Use it in index.server.ts, and pass the result as a prop.",
    );
  });

  it('is quiet about server code', async () => {
    const { reports } = await lint('pages-right', rules, {
      'pages/index.server.ts': useDb,
      'pages/index.server.tsx': useDb,
      'pages/static.island.tsx': useDb,
      'pages/_Post.tsx': useDb,
      'pages/_parts/Post.tsx': useDb,
      'pages/_middleware.tsx': useDb,
      'pages/types.tsx':
        "import type { DrizzleD1Database } from 'void/db';\nimport { type VoidAi } from 'void/ai';\nexport const f = (d: DrizzleD1Database, a: VoidAi) => [d, a];\n",
      'pages/branch.tsx':
        "import { kv } from 'void/kv';\nexport const n = import.meta.env.SSR ? kv.get('n') : null;\n",
      'src/Component.tsx': useDb,
    });
    expect(reports).toEqual([]);
  });

  it("is quiet about another framework's pages", async () => {
    const { reports } = await lint('pages-other', rules, {
      'package.json': JSON.stringify({ type: 'module', dependencies: { nuxt: '*' } }),
      'pages/index.vue':
        "<script setup>\nimport { db } from 'void/db';\n</script>\n<template>{{ db }}</template>\n",
    });
    expect(reports).toEqual([]);
  });
});

describe('void/no-internals', () => {
  it('warns about internal entries and symbols, and names what to use', async () => {
    const { reports } = await lint(
      'internals',
      { 'void/no-internals': 'warn' },
      {
        'src/wrong.ts':
          "import { db } from 'void/_db';\nexport * from 'void/edge';\nexport const state = Symbol.for('void.authState.v1');\nexport const load = () => import('void/pages-client');\nexport { db };\n",
        'src/right.ts':
          "import { db } from 'void/db';\nexport const state = Symbol.for('app.state');\nexport { db };\n",
        '.void/db.d.ts': "export type { DrizzleD1Database } from 'void/_db';\n",
      },
    );
    const warning = 'is internal to Void, and an upgrade can change it without notice.';
    expect(reports).toEqual([
      `src/wrong.ts: 'void/_db' ${warning} Import from void/db instead.`,
      `src/wrong.ts: 'void/edge' ${warning}`,
      `src/wrong.ts: 'void/pages-client' ${warning} Import from your adapter, such as @void/react instead.`,
      `src/wrong.ts: Symbol.for('void.authState.v1') ${warning}`,
    ]);
  });

  it('lists every entry that the docs leave out', async () => {
    const { exports } = JSON.parse(
      await readFile(join(workspaceRoot, 'packages/void/package.json'), 'utf8'),
    ) as { exports: Record<string, unknown> };
    const docs = join(workspaceRoot, 'docs');
    const text = await Promise.all(
      globSync('{guide,integrations,reference}/**/*.md', { cwd: docs })
        .filter((page) => basename(page) !== 'lint-rules.md')
        .map(async (page) => await readFile(join(docs, page), 'utf8')),
    );
    const documented = new Set(text.join('\n').match(/(?<=['"`])void(?:\/[\w/-]+)?(?=['"`])/g));
    const undocumented = Object.keys(exports)
      .map((entry) => entry.replace(/^\./, 'void'))
      // The compiler writes the JSX imports, and editors read the schema.
      .filter((entry) => !/^void\/(?:jsx\/|schema\.json$|client\/)/.test(entry))
      .filter((entry) => !documented.has(entry));
    expect(undocumented.sort()).toEqual([...INTERNAL_ENTRIES.keys()].sort());
  });
});
