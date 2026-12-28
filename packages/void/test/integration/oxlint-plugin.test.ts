import { spawn } from 'node:child_process';
import { globSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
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

/** A `tsconfig.json` that names each file and package of its program. */
const tsconfig = (config: object = {}, compilerOptions: object = {}): string =>
  JSON.stringify({
    compilerOptions: { types: ['void/env'], ...compilerOptions },
    include: ['src'],
    ...config,
  });

type LintRun = {
  root: string;
  /** `file: message` for each report, sorted. */
  reports: Array<string>;
  read: (file: string) => Promise<string>;
};

/** Run `vp lint` in an app that loads the plugin from its installed `void` package. */
async function lint(
  name: string,
  rules: Record<string, string>,
  files: Record<string, string>,
  { args = [], config = '' }: { args?: Array<string>; config?: string } = {},
): Promise<LintRun> {
  const root = join(playground.root, `.tmp-lint-${name}`);
  const app = {
    'package.json': JSON.stringify({ type: 'module', dependencies: { '@void/react': '*' } }),
    'vite.config.ts': `import { defineConfig } from 'vite-plus';
export default defineConfig({ lint: { jsPlugins: ['void/oxlint-plugin'], categories: { correctness: 'off' }, rules: ${JSON.stringify(rules)}, ${config} } });
`,
    'tsconfig.json': tsconfig(),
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
      ...args,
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
    root,
    reports: diagnostics.map(({ filename, message }) => `${filename}: ${message}`).sort(),
    read: async (file) => await readFile(join(root, file), 'utf8'),
  };
}

/**
 * What the editor shows for `file` when it opens, and after each of `changes` to other files. The
 * language server runs until the end, as in an editor.
 */
async function lintInEditor(
  root: string,
  file: string,
  changes: Array<() => Promise<void>>,
): Promise<Array<Array<string>>> {
  const server = spawn(
    process.execPath,
    [join(workspaceRoot, 'packages/void/node_modules/vite-plus/bin/vp'), 'lint', '--lsp'],
    { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] },
  );
  type ServerMessage = {
    id?: number;
    method?: string;
    params?: { diagnostics?: Array<{ message: string }> };
  };
  let waiting: Array<{
    matches: (message: ServerMessage) => boolean;
    done: (message: ServerMessage) => void;
  }> = [];
  // The lengths count bytes. The test's messages are ASCII, so each character is one byte.
  let received = '';
  server.stdout.setEncoding('utf8').on('data', (data: string) => {
    received += data;
    for (;;) {
      const start = received.indexOf('\r\n\r\n') + 4;
      const length = Number(/Content-Length: (\d+)/.exec(received.slice(0, start))?.[1]);
      if (start < 4 || received.length < start + length) {
        return;
      }
      const message = JSON.parse(received.slice(start, start + length)) as ServerMessage;
      received = received.slice(start + length);
      waiting = waiting.filter(({ matches, done }) => {
        if (matches(message)) {
          done(message);
          return false;
        }
        return true;
      });
    }
  });
  const send = (message: object) => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    server.stdin.write(`Content-Length: ${body.length}\r\n\r\n${body}`);
  };
  const sendAndWait = async (message: object, matches: (answer: ServerMessage) => boolean) =>
    await new Promise<ServerMessage>((done) => {
      waiting.push({ matches, done });
      send(message);
    });
  const show = async (method: string, params: object) => {
    const isShown = (message: ServerMessage) =>
      message.method === 'textDocument/publishDiagnostics';
    const { params: shown } = await sendAndWait({ method, params }, isShown);
    return shown?.diagnostics?.map(({ message }) => message) ?? [];
  };
  try {
    const rootUri = pathToFileURL(root).href;
    const uri = pathToFileURL(join(root, file)).href;
    const text = await readFile(join(root, file), 'utf8');
    const params = {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: 'app' }],
      initializationOptions: [{ workspaceUri: rootUri, options: { run: 'onType' } }],
      capabilities: { textDocument: { publishDiagnostics: {} } },
    };
    await sendAndWait({ id: 1, method: 'initialize', params }, ({ id }) => id === 1);
    send({ method: 'initialized', params: {} });
    const textDocument = { uri, languageId: 'typescript', version: 1, text };
    const shown = [await show('textDocument/didOpen', { textDocument })];
    for (const [index, change] of changes.entries()) {
      await change();
      shown.push(
        await show('textDocument/didChange', {
          textDocument: { uri, version: index + 2 },
          contentChanges: [{ text }],
        }),
      );
    }
    return shown;
  } finally {
    server.kill();
  }
}

/** The type errors of an app, as `file: code`. */
async function typecheck(root: string): Promise<Array<string>> {
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM'],
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        // Files without imports are scripts, as in an app that Vite builds.
        moduleDetection: 'legacy',
        jsx: 'preserve',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        allowImportingTsExtensions: true,
        types: ['void/env', join(workspaceRoot, 'node_modules/@types/node')],
      },
      include: ['src'],
    }),
  );
  const { stdout } = await spawnAsync(
    process.execPath,
    [join(workspaceRoot, 'node_modules/tsrs/bin/tsrs'), '--project', root, '--pretty', 'false'],
    { encoding: 'utf8', timeout: 60_000 },
  );
  return [...stdout.matchAll(/([\w-]+\.\w+)\(\d+,\d+\): error (TS\d+)/g)]
    .map(([, file, code]) => `${file}: ${code}`)
    .sort();
}

const useBucket = 'export const f = (bucket: R2Bucket) => bucket;\n';
const bucketImport = "import type { R2Bucket } from 'void/cloudflare';\n";

/** Each file as an app wrote it, and after `vp lint --fix`. No `after`: the import is a suggestion. */
const fixes: Record<string, { before: string; after?: string }> = {
  'plain.ts': { before: useBucket, after: bucketImport + useBucket },
  'imports.ts': {
    before:
      'import { x } from "./plain-value.ts";\n\nexport const f = (b: R2Bucket, c: ExecutionContext) => [b, c, x];\n',
    after:
      'import { x } from "./plain-value.ts";\nimport type { ExecutionContext, R2Bucket } from "void/cloudflare";\n\nexport const f = (b: R2Bucket, c: ExecutionContext) => [b, c, x];\n',
  },
  'existing.ts': {
    before: `import type { KVNamespace } from 'void/cloudflare';\nexport type Kv = KVNamespace;\n${useBucket}`,
    after: `import type { KVNamespace, R2Bucket } from 'void/cloudflare';\nexport type Kv = KVNamespace;\n${useBucket}`,
  },
  'directive.tsx': {
    before: `'use client';\n\n// A comment about the bucket.\n${useBucket}`,
    after: `'use client';\n${bucketImport}\n// A comment about the bucket.\n${useBucket}`,
  },
  // An import could move such a comment away from its error, or fix the error that it expects.
  'expected-type.ts': {
    before: `import { x } from './plain-value.ts';\nexport { x };\n// @ts-expect-error no import\n${useBucket}`,
  },
  'expected-type-existing.ts': {
    before: `import type { KVNamespace } from 'void/cloudflare';\nexport type Kv = KVNamespace;\n// @ts-expect-error no import\n${useBucket}`,
  },
  'expected-later.ts': {
    before: `${useBucket}// @ts-expect-error no import\n${useBucket.replace('f =', 'g =')}`,
  },
  'expected-import.ts': {
    before: `// @ts-expect-error untyped\nimport thing from './untyped.js';\nexport { thing };\n${useBucket}`,
  },
  'ignored-import.ts': {
    before: `import { x } from './plain-value.ts';\n// @ts-ignore\nimport thing from './untyped.js';\n// @ts-expect-error a number\nexport const n: number = 'x';\nexport { thing, x };\n${useBucket}`,
  },
  'expected-statement.ts': {
    before: `// A comment about the number.\n// @ts-expect-error a number\nexport const n: number = 'x';\n${useBucket}`,
  },
  'expected-gap.ts': {
    before: `// @ts-expect-error a number\n\nexport const n: number = 'x';\n${useBucket}`,
  },
  'expected-below-import.ts': {
    before: `import { x } from './plain-value.ts'; // @ts-expect-error a number\nexport const n: number = 'x';\nexport { x };\n${useBucket}`,
  },
  'expected-one-line.ts': {
    before: `// @ts-expect-error a number\nimport { x } from './plain-value.ts'; export const n: number = 'x';\nexport { x };\n${useBucket}`,
  },
  'same-line.ts': {
    before: `import { x } from './plain-value.ts'; // keep\nexport { x }; ${useBucket}`,
    after: `import { x } from './plain-value.ts'; // keep\n${bucketImport}export { x }; ${useBucket}`,
  },
  'one-line.ts': {
    before: `import { x } from './plain-value.ts'; export { x }; ${useBucket}`,
  },
  'open-comment.ts': {
    before: `import { x } from './plain-value.ts'; /* two\nlines */ export { x };\n${useBucket}`,
  },
  // A comment for the whole file stays on top.
  'unchecked.ts': {
    before: `// @ts-nocheck\n// @ts-expect-error a number\nexport const n: number = 'x';\nexport const m: number = 'x';\n${useBucket}`,
  },
  'license.ts': {
    before: `/** License */\n\n/** Returns the bucket. */\n${useBucket}`,
    after: `/** License */\n\n${bucketImport}/** Returns the bucket. */\n${useBucket}`,
  },
  'reference.ts': {
    before: `/// <reference types="node" />\n${useBucket}export const d = __dirname;\n`,
    after: `/// <reference types="node" />\n${bucketImport}${useBucket}export const d = __dirname;\n`,
  },
  'shebang.ts': {
    before: `#!/usr/bin/env node\n// Returns the bucket.\n${useBucket}`,
    after: `#!/usr/bin/env node\n${bucketImport}// Returns the bucket.\n${useBucket}`,
  },
  'empty-export.ts': {
    before: 'export {};\nconst f = (bucket: R2Bucket) => bucket;\nvoid f;\n',
    after: `${bucketImport}export {};\nconst f = (bucket: R2Bucket) => bucket;\nvoid f;\n`,
  },
  // With `module: Node16`, the import needs an attribute in a CommonJS file.
  'require.cts': {
    before:
      "import thing = require('./plain-value.ts');\nconst f = (bucket: R2Bucket) => [bucket, thing];\nexport = f;\n",
  },
  'assignment.cts': {
    before: 'const g = (bucket: R2Bucket) => bucket;\nexport = g;\n',
  },
  'windows.ts': {
    before:
      "import { x } from './plain-value.ts';\r\nexport const f = (b: R2Bucket) => [b, x];\r\n",
    after: `import { x } from './plain-value.ts';\r\n${bucketImport.trimEnd()}\r\nexport const f = (b: R2Bucket) => [b, x];\r\n`,
  },
  // An import would make the types of these files local to them.
  'script.ts': {
    before: 'interface BucketHolder { bucket: R2Bucket; store: KVNamespace }\n',
  },
  'script-alias.ts': {
    before:
      'import Settings = Intl.DateTimeFormat;\ninterface Alias { a: Settings; b: R2Bucket }\n',
  },
  'script-user.ts': {
    before: 'export const h = (holder: BucketHolder, alias: Alias) => [holder, alias];\n',
  },
};

describe('void/import-cloudflare-types', () => {
  const rules = { 'void/import-cloudflare-types': 'error' };

  it('reports a type without an import, and nothing that the app declares', async () => {
    const { reports } = await lint(
      'types',
      rules,
      {
        'src/missing.ts': 'export const f = (r2: R2Bucket, kv: KVNamespace) => [r2, kv];\n',
        'src/globals.ts': 'export {};\ndeclare global {\n  interface RateLimit { mine: true }\n}\n',
        'src/uses-globals.ts': 'export const f = (r: RateLimit) => r;\n',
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
      "src/blocks.vue: Import Queue from 'void/cloudflare', or from your own code if you mean your app's type.",
      "src/missing.ts: Import KVNamespace, R2Bucket from 'void/cloudflare'.",
    ]);
  });

  it('fixes a file only where that adds no type error', async () => {
    const values = {
      'src/plain-value.ts': 'export const x = 1;\n',
      'src/untyped.js': 'module.exports = 1;\n',
    };
    const files = Object.entries(fixes).map(([file, { before }]) => [`src/${file}`, before]);
    const { root } = await lint('fix', rules, { ...Object.fromEntries(files), ...values });
    const errorsBefore = await typecheck(root);
    const { reports } = await lint(
      'fix',
      rules,
      { ...Object.fromEntries(files), ...values },
      { args: ['--fix'] },
    );
    const written = await Promise.all(
      Object.keys(fixes).map(async (file) => [
        file,
        await readFile(join(root, 'src', file), 'utf8'),
      ]),
    );
    expect(Object.fromEntries(written)).toEqual(
      Object.fromEntries(
        Object.entries(fixes).map(([file, { before, after }]) => [file, after ?? before]),
      ),
    );
    const fixed = Object.keys(fixes).filter((file) => fixes[file]?.after !== undefined);
    expect(errorsBefore).toEqual(expect.arrayContaining(fixed.map((file) => `${file}: TS2304`)));
    // The missing types were the only errors, and the fix removes them without adding any.
    expect(await typecheck(root)).toEqual(
      errorsBefore.filter((error) => !fixed.includes(error.split(':')[0] ?? '')),
    );
    const local = "An import statement would make this file's own types local.";
    const suggested = [
      'assignment.cts',
      'expected-below-import.ts',
      'expected-gap.ts',
      'expected-import.ts',
      'expected-later.ts',
      'expected-one-line.ts',
      'expected-statement.ts',
      'ignored-import.ts',
      'one-line.ts',
      'open-comment.ts',
      'require.cts',
    ];
    expect(reports).toEqual(
      [
        ...suggested.map((file) => `src/${file}: Import R2Bucket from 'void/cloudflare'.`),
        `src/script-alias.ts: Write import('void/cloudflare').R2Bucket. ${local}`,
        `src/script.ts: Write import('void/cloudflare').KVNamespace, and the same for R2Bucket. ${local}`,
      ].sort(),
    );
  });

  it('leaves a component with two script blocks as it is', async () => {
    const vue = (first: string, second: string, attributes = '') =>
      `<script lang="ts">\n${first}</script>\n<script setup lang="ts"${attributes}>\n${second}</script>\n<template><p /></template>\n`;
    const svelte = (first: string, second: string, attributes = '') =>
      `<script module lang="ts">\n${first}</script>\n<script lang="ts"${attributes}>\n${second}</script>\n<p />\n`;
    const first = 'export type First = R2Bucket;\n';
    const second = '  const b: R2Bucket | undefined = undefined;\n  void b;\n';
    const other = 'export const a = 1;\n';
    const imported = `  ${bucketImport}${second}`;
    // The blocks share an import, so adding one to each block would be an error.
    const shared = {
      'src/two.vue': vue(first, second),
      'src/two.svelte': svelte(first, second),
      'src/imported.vue': vue(first, imported),
      'src/arrow.vue': vue(`export const same = <T>(value: T) => value;\n${first}`, second),
      'src/cast.vue': vue(`export const a = <unknown>1;\n${first}`, second),
      'src/generic.vue': vue(first, second, ' generic="T extends Array<string>"'),
      'src/generic.svelte': svelte(first, second, ' generics="T extends Array<string>"'),
      'src/extends.vue': vue('export interface Mine extends R2Bucket {}\n', second),
    };
    const files = {
      ...shared,
      'src/one.vue': `<script setup lang="ts">\n${second}</script>\n`,
      'src/second.vue': vue(other, second),
      'src/second.svelte': svelte(other, second),
      'src/astro.astro': `---\n${second}---\n<p />\n<script>\n${second}</script>\n`,
    };
    const readAll = async ({ read }: LintRun) =>
      Object.fromEntries(
        await Promise.all(Object.keys(files).map(async (file) => [file, await read(file)])),
      ) as typeof files;
    // Each script of an Astro page is a module.
    const fixed = {
      ...files,
      'src/one.vue': `<script setup lang="ts">\n${imported}</script>\n`,
      'src/astro.astro': `---\n${imported}---\n<p />\n<script>\n${imported}</script>\n`,
    };
    const run = await lint('components', rules, files, { args: ['--fix'] });
    expect(run.reports).toEqual([
      "src/second.svelte: Import R2Bucket from 'void/cloudflare'.",
      "src/second.vue: Import R2Bucket from 'void/cloudflare'.",
    ]);
    expect(await readAll(run)).toEqual(fixed);
    const suggested = await lint('components', rules, fixed, { args: ['--fix-suggestions'] });
    expect(suggested.reports).toEqual([]);
    expect(await readAll(suggested)).toEqual({
      ...fixed,
      'src/second.vue': vue(other, imported),
      'src/second.svelte': svelte(other, imported),
    });
  });

  it('knows the global types of declaration files', async () => {
    const wrangler = join(playground.root, '.tmp-wrangler-types');
    await mkdir(wrangler);
    await writeFile(
      join(wrangler, 'wrangler.json'),
      JSON.stringify({ name: 'app', compatibility_date: '2026-06-01' }),
    );
    await spawnAsync(
      process.execPath,
      [join(workspaceRoot, 'packages/void/node_modules/wrangler/bin/wrangler.js'), 'types'],
      { cwd: wrangler, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
    );
    const types = await readFile(join(wrangler, 'worker-configuration.d.ts'), 'utf8');
    const { reports } = await lint('declarations', rules, {
      'packages/a/package.json': '{}',
      'packages/a/tsconfig.json': tsconfig({ include: ['src', 'worker-configuration.d.ts'] }),
      'packages/a/worker-configuration.d.ts': types,
      'packages/a/src/index.ts':
        'export const f = (kv: KVNamespace, b: R2Bucket, m: Message) => [kv, b, m];\n',
      'packages/b/package.json': '{}',
      'packages/b/tsconfig.json': tsconfig({ include: ['**/*.ts'] }),
      'packages/b/types.d.ts':
        "interface KVNamespace { mine: 1 }\ndeclare module '*.sql' {\n  const text: string;\n  export default text;\n}\n",
      'packages/b/src/index.ts': 'export const f = (kv: KVNamespace) => kv;\n',
    });
    expect(reports).toEqual([]);
  });

  it('knows where a declaration is global', async () => {
    const holder = (name: string) => `export const f = (value: ${name}) => value;\n`;
    const files = {
      // Global: an exported declaration, and a block in the declaration of another module.
      'src/exported.ts':
        'export {};\ndeclare global {\n  export interface RateLimit { tenant: string }\n  export type ExecutionContext = { user: string };\n}\n',
      'src/nested.d.ts':
        "declare module 'some-package' {\n  global {\n    interface WorkerLoader { mine: true }\n  }\n  interface DispatchNamespace { local: true }\n  export const a: 1;\n}\n",
      'src/template.ts':
        'const code = `\nimport a\n`;\ninterface SecretsStoreSecret { code: string }\n',
      'src/Limits.vue':
        '<script lang="ts">\nexport {};\ndeclare global { interface VectorizeIndex { mine: 1 } }\n</script>\n',
      'src/broken.ts': 'interface AnalyticsEngineDataset {\n',
      'src/uses/rate-limit.ts': `export const f = (value: RateLimit) => value.tenant;\n`,
      'src/uses/context.ts': `export const f = (value: ExecutionContext) => value.user;\n`,
      'src/uses/loader.ts': holder('WorkerLoader'),
      'src/uses/secret.ts': holder('SecretsStoreSecret'),
      'src/uses/vectorize.ts': holder('VectorizeIndex'),
      'src/uses/analytics.ts': holder('AnalyticsEngineDataset'),
      // Not global. The app has its own type with the name, so the import is only a suggestion.
      'src/bucket.mts': 'interface R2Bucket { mine: true }\n',
      'src/kv.ts': 'export interface KVNamespace { mine: true }\n',
      'src/loader.d.mts': 'interface DurableObjectState { mine: true }\n',
      'src/uses/bucket.ts': holder('R2Bucket'),
      'src/uses/kv.ts': holder('KVNamespace'),
      'src/uses/state.ts': holder('DurableObjectState'),
      'src/uses/dispatch.ts': holder('DispatchNamespace'),
      // A module by its name. An import doesn't change what is local to it.
      'src/uses/named-module.mts': 'const f = (value: DurableObjectId) => value;\nvoid f;\n',
      'src/routes/feed.ts/index.ts': 'export const a = 1;\n',
    };
    const { reports, read } = await lint('scopes', rules, files, { args: ['--fix'] });
    const own = "or from your own code if you mean your app's type.";
    expect(reports.filter((report) => !report.startsWith('src/broken.ts'))).toEqual([
      `src/uses/bucket.ts: Import R2Bucket from 'void/cloudflare', ${own}`,
      `src/uses/dispatch.ts: Import DispatchNamespace from 'void/cloudflare', ${own}`,
      `src/uses/kv.ts: Import KVNamespace from 'void/cloudflare', ${own}`,
    ]);
    const module = 'src/uses/named-module.mts';
    const fixed = `import type { DurableObjectId } from 'void/cloudflare';\n${files[module]}`;
    for (const [file, source] of Object.entries(files)) {
      expect(await read(file), file).toBe(file === module ? fixed : source);
    }
  });

  it('reports only in a program whose files it knows', async () => {
    const known: Record<string, Record<string, string>> = {
      plain: { 'tsconfig.json': tsconfig() },
      void: {
        'tsconfig.json': `{\n  // Not generated yet.\n  "extends": "./.void/tsconfig.json",\n  "compilerOptions": { "types": ["vite/client", "void/env"], },\n}\n`,
      },
      references: {
        'tsconfig.json': JSON.stringify({
          files: [],
          references: [{ path: './tsconfig.app.json' }],
        }),
        'tsconfig.app.json': tsconfig({ extends: './config/base' }),
        'config/base.json': JSON.stringify({ compilerOptions: { strict: true } }),
      },
      import: {
        'tsconfig.json': tsconfig(),
        'src/kv.ts':
          "import type { KVNamespace } from '@cloudflare/workers-types';\nexport const f = (kv: KVNamespace) => kv;\n",
      },
    };
    const outer = '../../types';
    const unknown: Record<string, Record<string, string>> = {
      'no-config': {},
      'no-types': { 'tsconfig.json': '{ "include": ["src"] }' },
      invalid: { 'tsconfig.json': '{ "include": ["src"' },
      include: { 'tsconfig.json': tsconfig({ include: ['src', outer] }) },
      files: { 'tsconfig.json': tsconfig({ files: [`${outer}/globals.d.ts`] }) },
      absolute: { 'tsconfig.json': tsconfig({ include: ['src', '/types'] }) },
      variable: { 'tsconfig.json': tsconfig({ include: ['src', `\${configDir}/${outer}`] }) },
      'extends-outer': { 'tsconfig.json': tsconfig({ extends: '../../tsconfig.json' }) },
      'extends-package': { 'tsconfig.json': tsconfig({ extends: '@acme/tsconfig/worker.json' }) },
      'extends-missing': { 'tsconfig.json': tsconfig({ extends: './missing.json' }) },
      'extended-include': {
        'tsconfig.json': JSON.stringify({ extends: ['./base.json'] }),
        'base.json': tsconfig({ include: ['src', outer] }),
      },
      reference: { 'tsconfig.json': tsconfig({ references: [{ path: '../plain' }] }) },
      types: { 'tsconfig.json': tsconfig({}, { types: ['@acme/globals'] }) },
      'type-roots': { 'tsconfig.json': tsconfig({}, { typeRoots: [outer] }) },
      'workers-types': {
        'tsconfig.json': tsconfig(),
        'tsconfig.app.json': tsconfig({}, { types: ['void/env', '@cloudflare/workers-types'] }),
      },
      'reference-types': {
        'tsconfig.json': tsconfig(),
        'src/env.d.ts': '/// <reference types="@cloudflare/workers-types" />\n',
      },
      'reference-path': {
        'tsconfig.json': tsconfig(),
        'src/env.d.ts': `/// <reference path="../${outer}/globals.d.ts" />\n`,
      },
      'reference-mode': {
        'tsconfig.json': tsconfig(),
        'src/env.d.ts': '/// <reference resolution-mode="import" types="@acme/globals" />\n',
      },
      'imported-file': {
        'tsconfig.json': tsconfig(),
        'src/env.ts': `import '../${outer}/globals.d.ts';\n`,
      },
      'built-types': {
        'tsconfig.json': tsconfig(),
        'src/dist/index.d.ts': 'interface R2Bucket { mine: true }\n',
      },
      'library-global': {
        'tsconfig.json': tsconfig(),
        'src/bucket.d.ts': 'export interface Item {}\nexport as namespace R2Bucket;\n',
      },
      'nested-package': {
        'tsconfig.json': tsconfig({ include: ['src', 'typings'] }),
        'typings/package.json': '{}',
        'typings/index.d.ts': 'interface R2Bucket { mine: true }\n',
      },
      'javascript-class': {
        'tsconfig.json': tsconfig({}, { allowJs: true }),
        'src/bucket.js': 'class R2Bucket {}\n',
      },
      'typed-javascript': {
        'tsconfig.json': tsconfig({}, { allowJs: true }),
        'src/types.js': '/** @typedef {{ mine: true }} R2Bucket */\n',
      },
    };
    const files: Record<string, string> = {
      'types/globals.d.ts': 'interface R2Bucket { mine: true }\n',
    };
    for (const [name, app] of Object.entries({ ...known, ...unknown })) {
      const all = { 'package.json': '{}', 'src/index.ts': useBucket, ...app };
      for (const [file, source] of Object.entries(all)) {
        files[`apps/${name}/${file}`] = source;
      }
    }
    const { reports } = await lint('programs', rules, files);
    expect(reports).toEqual(
      Object.keys(known)
        .map((name) => `apps/${name}/src/index.ts: Import R2Bucket from 'void/cloudflare'.`)
        .sort(),
    );
  });

  it('sees a new global type and a new tsconfig.json in an open editor', async () => {
    const { root } = await lint('editor', rules, { 'src/index.ts': useBucket });
    const missing = ["Import R2Bucket from 'void/cloudflare'."];
    const types = join(root, 'src/env.d.ts');
    const shown = await lintInEditor(root, 'src/index.ts', [
      async () => await writeFile(types, 'interface R2Bucket { mine: true }\n'),
      async () => await writeFile(types, 'interface Another { mine: true }\n'),
      async () => await writeFile(join(root, 'tsconfig.json'), tsconfig({ include: ['..'] })),
    ]);
    expect(shown).toEqual([missing, [], missing, []]);
  });

  it('is quiet where TypeScript reports nothing, or can find another type', async () => {
    const { reports } = await lint('no-error', rules, {
      'src/unchecked.ts': `// @ts-nocheck\n${useBucket}`,
      'src/ignored.ts': `// @ts-ignore old code\n${useBucket}`,
      'src/expected.ts': `/* @ts-expect-error old code */\n// More about it.\n\n${useBucket}`,
      'src/thread.ts':
        'export interface Message { id: number }\nexport interface Thread { first: Message }\n',
      'src/augment.ts':
        "export {};\ndeclare module './thread.ts' {\n  interface Thread { last: Message }\n}\n",
      'src/api.d.ts': 'declare namespace API {\n  interface RateLimit { left: number }\n}\n',
      'src/api-user.d.ts': 'declare namespace API {\n  interface User { limit: RateLimit }\n}\n',
      // An error that no comment is about, and a block for the names that every file can use.
      'src/later.ts': `// @ts-ignore\nexport const a: string = 1;\n${useBucket}`,
      'src/global.ts': 'export {};\ndeclare global {\n  interface Env { bucket: R2Bucket }\n}\n',
    });
    expect(reports).toEqual([
      "src/global.ts: Import R2Bucket from 'void/cloudflare'.",
      "src/later.ts: Import R2Bucket from 'void/cloudflare'.",
    ]);
  });

  it('knows the type parameters of a component', async () => {
    const files = {
      'src/Vue.vue':
        '<script setup lang="ts" generic="Message, RateLimit extends { id: number }">\ndefineProps<{ message: Message; limit: RateLimit }>();\n</script>\n<template><p /></template>\n',
      'src/Svelte.svelte':
        '<script lang="ts" generics="Message, RateLimit extends { id: number }">\n  let { message, limit }: { message: Message; limit: RateLimit } = $props();\n</script>\n<p>{message}{limit.id}</p>\n',
      'src/Other.vue':
        '<script setup lang="ts" generic="T extends Array<string>">\ndefineProps<{ value: T; bucket: R2Bucket }>();\n</script>\n<template><p /></template>\n',
    };
    const { reports, read } = await lint('type-parameters', rules, files, { args: ['--fix'] });
    expect(reports).toEqual([]);
    expect(await read('src/Vue.vue')).toBe(files['src/Vue.vue']);
    expect(await read('src/Svelte.svelte')).toBe(files['src/Svelte.svelte']);
    expect(await read('src/Other.vue')).toBe(
      files['src/Other.vue'].replace('defineProps', `${bucketImport}defineProps`),
    );
  });

  it("looks for global types only in the file's own package", async () => {
    const { reports } = await lint('monorepo', rules, {
      'packages/a/package.json': '{}',
      'packages/a/tsconfig.json': tsconfig({ include: ['src', '*.d.ts'] }),
      'packages/a/worker-configuration.d.ts': 'interface R2Bucket { a: 1 }\n',
      'packages/a/src/index.ts': useBucket,
      'packages/b/package.json': '{}',
      'packages/b/tsconfig.json': tsconfig(),
      'packages/b/src/index.ts': useBucket,
      'packages/b/src/globals.ts':
        'export {};\ndeclare global {\n  interface KVNamespace { b: 1 }\n}\n',
      'packages/b/src/uses-globals.ts': 'export const f = (kv: KVNamespace) => kv;\n',
      // The program of the outer package can include the global type of `packages/a`.
      'scripts/index.ts': useBucket,
    });
    expect(reports).toEqual(["packages/b/src/index.ts: Import R2Bucket from 'void/cloudflare'."]);
  });

  it("suggests a name that is common for an app's own types", async () => {
    const files = {
      'src/chat.ts': 'export const f = (m: Message, u: UserMessage, b: R2Bucket) => [m, u, b];\n',
    };
    const fixed = await lint('ambiguous', rules, files, { args: ['--fix'] });
    expect(fixed.reports).toEqual([
      "src/chat.ts: Import Message, UserMessage from 'void/cloudflare', or from your own code if you mean your app's type.",
    ]);
    const source = await fixed.read('src/chat.ts');
    expect(source).toBe(bucketImport + files['src/chat.ts']);
    const suggested = await lint(
      'ambiguous',
      rules,
      { 'src/chat.ts': source },
      { args: ['--fix-suggestions'] },
    );
    expect(suggested.reports).toEqual([]);
    expect(await typecheck(suggested.root)).toEqual([]);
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
      required:
        "import { requireAuth } from 'void/auth';\nlet user;\nexport const GET = defineHandler((c) => { user = requireAuth(c); });",
      'required-field':
        "import { requireAuth } from 'void/auth';\nlet name;\nexport const GET = defineHandler((c) => { name = requireAuth(c).name; });",
      'raw-header':
        "let language;\nexport const GET = defineHandler((c) => { language = c.req.raw.headers.get('accept-language'); });",
      'constant-key':
        "const key = 'current';\nconst cache = new Map();\nexport const GET = defineHandler(() => { cache.set(key, getUser()); });",
      'selected-field':
        "let user;\nexport const GET = defineHandler(() => { const data = { origin: 'https://example.org', user: getUser() }; user = data.user; });",
      destructured:
        'let id;\nexport const GET = defineHandler((c) => { const { user: { id: userId } } = c.var; id = userId; });',
      'destructured-request':
        "let token;\nexport const GET = defineHandler((c) => { const { req } = c; token = req.header('authorization'); });",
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
      "'user' is shared by all requests, so the next one can read the signed-in user. Keep it in requestLocal() from 'void', or in a database if other requests need it.",
    );
    const read = reports.map((report) => /can read (.+?)\. Keep/.exec(report)?.[1]);
    expect(read).toEqual(expect.arrayContaining(["the request's JSON body", 'a request header']));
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
      'context-field':
        'let api;\nexport const GET = defineHandler((c) => { const { env } = c; api ??= env.API; });',
      'context-nested':
        'let api;\nexport const GET = defineHandler((c) => { const { env: { API = "x" } } = c; api ??= API; });',
      'other-field':
        "let origin;\nexport const GET = defineHandler(() => { const data = { origin: 'https://example.org', user: getUser() }; origin ??= data.origin; });",
      'other-field-destructured':
        "let origin;\nexport const GET = defineHandler(() => { const { origin: from } = { origin: 'https://example.org', user: getUser() }; origin ??= from; });",
      'replaced-field':
        'let user;\nexport const GET = defineHandler(() => { const data = { user: getUser(), ...defaults }; user ??= data.user; });',
      'unknown-field':
        'let value;\nexport const GET = defineHandler((c) => { const data = { limit: 1, user: getUser() }; value = data[c.env.FIELD]; });',
      'rest-field':
        'let rest;\nexport const GET = defineHandler(() => { const { user, ...others } = { limit: 1, user: getUser() }; rest = others; });',
      guarded:
        'let api;\nexport const GET = defineHandler((c) => { api ??= getUser() && c.env.API; });',
      'request-key':
        'const users = new Map();\nexport const GET = defineHandler(() => { const key = getUser().id; const { id } = getUser(); users.set(key, getUser()); users.set(id, getUser()); });',
      cycle:
        'let value;\nexport const GET = defineHandler(() => { const a = () => a; const b = { b }; value = b; value = a; });',
      'auth.test': 'let user;\nexport const GET = defineHandler(() => { user = getUser(); });',
      'auth.spec': 'let user;\nexport const GET = defineHandler(() => { user = getUser(); });',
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
      'pages/shop/_not-found.tsx': useDb,
      'pages/_layouts/admin.tsx': useDb,
      'pages/about.vue':
        "<script setup>\nimport { kv } from 'void/kv';\n</script>\n<template>{{ kv }}</template>\n",
      'pages/files.svelte':
        "<script>\nimport { storage } from 'void/storage';\n</script>\n{storage}\n",
    });
    const shared = 'Load the data in middleware, and read it with useShared().';
    const loader = (page: string) => `Use it in ${page}.server.ts, and pass the result as a prop.`;
    expect(reports).toEqual([
      `pages/_error.tsx: This error page also runs in the browser, where 'void/db' doesn't work. ${shared}`,
      `pages/_layouts/admin.tsx: This layout also runs in the browser, where 'void/db' doesn't work. ${shared}`,
      `pages/about.vue: This page also runs in the browser, where 'void/kv' doesn't work. ${loader('about')}`,
      `pages/files.svelte: This page also runs in the browser, where 'void/storage' doesn't work. ${loader('files')}`,
      `pages/index.tsx: This page also runs in the browser, where 'void/db' doesn't work. ${loader('index')}`,
      `pages/layout.jsx: This layout also runs in the browser, where 'void/db' doesn't work. ${shared}`,
      `pages/shop/_not-found.tsx: This error page also runs in the browser, where 'void/db' doesn't work. ${shared}`,
    ]);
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
      'pages/exported-type.tsx': "export { type KVClient } from 'void/kv';\n",
      'pages/unmarked-type.tsx':
        "import { VoidAi } from 'void/ai';\nimport { kv } from 'void/kv';\nexport const f = (a: VoidAi, b: typeof kv) => [a, b];\n",
      'pages/unmarked-type.vue':
        '<script setup lang="ts">\nimport { VoidAi } from \'void/ai\';\ndefineProps<{ ai: VoidAi }>();\n</script>\n<template>VoidAi</template>\n',
      'pages/window.tsx':
        "export async function load() {\n  if (typeof window !== 'undefined') return null;\n  return await import('void/kv');\n}\n",
      'pages/branch.tsx':
        "import { kv } from 'void/kv';\nexport const n = import.meta.env.SSR ? kv.get('n') : null;\n",
      'src/Component.tsx': useDb,
    });
    expect(reports).toEqual([]);
  });

  it('finds the pages in the configured source folder', async () => {
    const page = 'src/pages/index.tsx';
    const config = (sourceDir: string) =>
      `import { defineConfig } from 'void/config';\nconst sourceDir = ${sourceDir};\nexport default defineConfig({ sourceDir });\n`;
    const files = { [page]: useDb, 'pages/index.tsx': useDb };
    const configured = await lint('pages-source', rules, {
      ...files,
      'void.config.ts': config("'src'"),
    });
    expect(configured.reports.map((report) => report.split(':')[0])).toEqual([page]);
    // The rule doesn't know where the pages are.
    const broken = await lint('pages-broken-config', rules, {
      ...files,
      'void.config.ts': config('missing'),
    });
    expect(broken.reports).toEqual([]);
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
  it('warns about internal entries, and names what to use', async () => {
    const { reports } = await lint(
      'internals',
      { 'void/no-internals': 'warn' },
      {
        'src/wrong.ts':
          "import { db } from 'void/_db';\nexport * from 'void/edge';\nexport const load = () => import('void/pages-client');\nexport { db };\n",
        'src/right.ts':
          "import { db } from 'void/db';\nimport type { KVNamespace } from 'void/cloudflare';\nexport const state = Symbol.for('void.authState.v1');\nexport { db, type KVNamespace };\n",
        '.void/db.d.ts': "export type { DrizzleD1Database } from 'void/_db';\n",
      },
    );
    const warning = 'is internal to Void, and an upgrade can change it without notice.';
    expect(reports).toEqual([
      `src/wrong.ts: 'void/_db' ${warning} Import from void/db instead.`,
      `src/wrong.ts: 'void/edge' ${warning}`,
      `src/wrong.ts: 'void/pages-client' ${warning} Import from your adapter, such as @void/react instead.`,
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
