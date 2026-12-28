import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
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
