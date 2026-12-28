import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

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
