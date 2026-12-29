import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const workspaceRoot = join(import.meta.dirname, '..', '..', '..', '..');
const typescript7 = join(workspaceRoot, 'node_modules/tsrs/bin/tsrs');
const typescript6 = createRequire(join(workspaceRoot, 'playground/sveltekit/package.json')).resolve(
  'typescript/lib/tsc.js',
);
let playground: IsolatedPlayground;

beforeAll(async () => {
  playground = await createIsolatedPlayground(workspaceRoot, 'playground/react-pages');
});

afterAll(async () => {
  await playground?.cleanup();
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
  env: NodeJS.ProcessEnv = {},
): Promise<Array<Array<string>>> {
  const server = spawn(
    process.execPath,
    [join(workspaceRoot, 'packages/void/node_modules/vite-plus/bin/vp'), 'lint', '--lsp'],
    { cwd: root, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] },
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
async function typecheck(root: string, compiler: string): Promise<Array<string>> {
  // The rule doesn't read a file with this name, so its paths outside the app don't matter.
  const project = join(root, 'typecheck.json');
  await writeFile(
    project,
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
    [compiler, '--project', project, '--pretty', 'false'],
    { encoding: 'utf8', timeout: 60_000 },
  );
  return [...stdout.matchAll(/([\w-]+\.\w+)\(\d+,\d+\): error (TS\d+)/g)]
    .map(([, file, code]) => `${file}: ${code}`)
    .sort();
}

const useBucket = 'export const f = (bucket: R2Bucket) => bucket;\n';
const bucketImport = "import type { R2Bucket } from 'void/cloudflare';\n";

/** Each file as an app wrote it, and after `vp lint --fix`. No `after`: the rule doesn't change it. */
const fixes: Record<string, { before: string; after?: string }> = {
  'plain.ts': { before: useBucket, after: bucketImport + useBucket },
  'imports.ts': {
    before:
      'import { x } from "./plain-value.ts";\n\nexport const f = (b: R2Bucket, c: KVNamespace) => [b, c, x];\n',
    after:
      'import { x } from "./plain-value.ts";\nimport type { KVNamespace, R2Bucket } from "void/cloudflare";\n\nexport const f = (b: R2Bucket, c: KVNamespace) => [b, c, x];\n',
  },
  'existing.ts': {
    before: `import type { KVNamespace } from 'void/cloudflare';\nexport type Kv = KVNamespace;\n${useBucket}`,
    after: `import type { KVNamespace, R2Bucket } from 'void/cloudflare';\nexport type Kv = KVNamespace;\n${useBucket}`,
  },
  'directive.tsx': {
    before: `'use client';\n\n// A comment about the bucket.\n${useBucket}`,
    after: `'use client';\n${bucketImport}\n// A comment about the bucket.\n${useBucket}`,
  },
  'same-line.ts': {
    before: `import { x } from './plain-value.ts'; // keep\nexport { x }; ${useBucket}`,
    after: `import { x } from './plain-value.ts'; // keep\n${bucketImport}export { x }; ${useBucket}`,
  },
  'one-line.ts': {
    before: `import { x } from './plain-value.ts'; export { x }; ${useBucket}`,
    after: `import { x } from './plain-value.ts';\n${bucketImport.trimEnd()} export { x }; ${useBucket}`,
  },
  'open-comment.ts': {
    before: `import { x } from './plain-value.ts'; /* two\nlines */ export { x };\n${useBucket}`,
    after: `import { x } from './plain-value.ts';\n${bucketImport.trimEnd()} /* two\nlines */ export { x };\n${useBucket}`,
  },
  // A comment for the whole file stays on top.
  'license.ts': {
    before: `/** License */\n\n/** Returns the bucket. */\n${useBucket}`,
    after: `/** License */\n\n${bucketImport}/** Returns the bucket. */\n${useBucket}`,
  },
  'copyright.ts': {
    before: `/** Copyright 2026 Acme Inc. */\n${useBucket}`,
    after: `/** Copyright 2026 Acme Inc. */\n${bucketImport}${useBucket}`,
  },
  'generated.ts': {
    before: `// Code generated by acme. DO NOT EDIT.\n${useBucket}`,
    after: `// Code generated by acme. DO NOT EDIT.\n${bucketImport}${useBucket}`,
  },
  'jest.ts': {
    before: `/** @jest-environment node */\n${useBucket}`,
    after: `/** @jest-environment node */\n${bucketImport}${useBucket}`,
  },
  'biome.ts': {
    before: `// biome-ignore-all lint: generated\n${useBucket}`,
    after: `// biome-ignore-all lint: generated\n${bucketImport}${useBucket}`,
  },
  'deno.ts': {
    before: `// deno-lint-ignore-file\n${useBucket}`,
    after: `// deno-lint-ignore-file\n${bucketImport}${useBucket}`,
  },
  'typedoc.ts': {
    before: `/** @module */\n${useBucket}`,
    after: `/** @module */\n${bucketImport}${useBucket}`,
  },
  'package-doc.ts': {
    before: `/** Buckets.\n * @packageDocumentation */\n${useBucket}`,
    after: `/** Buckets.\n * @packageDocumentation */\n${bucketImport}${useBucket}`,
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
  // The decorators of an exported class start before the export.
  'decorated.ts': {
    before: `@Object.freeze\nexport class Holder { bucket?: R2Bucket }\n`,
    after: `${bucketImport}@Object.freeze\nexport class Holder { bucket?: R2Bucket }\n`,
  },
  'decorated-default.ts': {
    before: `// é 🪣\n\n/** Holds the bucket. */\n@Object.seal // first\n@Object.freeze /* second */ export default class { bucket?: R2Bucket }\n`,
    after: `// é 🪣\n\n${bucketImport}/** Holds the bucket. */\n@Object.seal // first\n@Object.freeze /* second */ export default class { bucket?: R2Bucket }\n`,
  },
  'decorated-inside.ts': {
    before: `export @Object.freeze class Holder { bucket?: R2Bucket }\n`,
    after: `${bucketImport}export @Object.freeze class Holder { bucket?: R2Bucket }\n`,
  },
  'decorated-local.ts': {
    before: `@Object.freeze\nclass Holder { bucket?: R2Bucket }\nexport { Holder };\n`,
    after: `${bucketImport}@Object.freeze\nclass Holder { bucket?: R2Bucket }\nexport { Holder };\n`,
  },
  'windows.ts': {
    before:
      "import { x } from './plain-value.ts';\r\nexport const f = (b: R2Bucket) => [b, x];\r\n",
    after: `import { x } from './plain-value.ts';\r\n${bucketImport.trimEnd()}\r\nexport const f = (b: R2Bucket) => [b, x];\r\n`,
  },
  // The import would hide a global value with the same name.
  'value.ts': {
    before: `${useBucket}export const isBucket = (b: unknown) => b instanceof R2Bucket;\n`,
  },
  // With `module: Node16`, the import needs an attribute in a CommonJS file.
  'require.cts': {
    before:
      "import thing = require('./plain-value.ts');\nconst f = (bucket: R2Bucket) => [bucket, thing];\nexport = f;\n",
  },
  // An import would make the types of these files local to them.
  'script.ts': {
    before: 'interface BucketHolder { bucket: R2Bucket; store: KVNamespace }\n',
  },
  'script-alias.ts': {
    before:
      'import Settings = Intl.DateTimeFormat;\ninterface Alias { a: Settings; b: R2Bucket }\n',
  },
  // With `moduleDetection: legacy`, the extension doesn't make it a module.
  'script-named.mts': { before: 'interface Named { id: DurableObjectId }\n' },
  'script-user.ts': {
    before: 'export const h = (...all: [BucketHolder, Alias, Named]) => all;\n',
  },
  // An import could fix the error that such a comment expects.
  'expected-type.ts': { before: `// @ts-expect-error no import\n${useBucket}` },
  'expected-later.ts': {
    before: `${useBucket}// @ts-expect-error no import\n${useBucket.replace('f =', 'g =')}`,
  },
  'ignored.ts': { before: `// @ts-ignore old code\n${useBucket}` },
  'unchecked.ts': { before: `// @ts-nocheck\n${useBucket}` },
};

describe('void/import-cloudflare-types', () => {
  const rules = { 'void/import-cloudflare-types': 'error' };

  it('reports a type without an import, and no name that others could use', async () => {
    const { reports } = await lint('types', rules, {
      'tsconfig.json': '{ "compilerOptions": { "types": ["void/env"] }, "include": ["src"] }',
      'src/missing.ts': 'export const f = (r2: R2Bucket, kv: KVNamespace) => [r2, kv];\n',
      'src/global.ts': 'export {};\ndeclare global {\n  interface Env { bucket: R2Bucket }\n}\n',
      'src/drizzle.ts': 'export const f = (db: D1Database, r: D1Result) => [db, r];\n',
      'src/imported.ts': `${bucketImport}${useBucket}`,
      'src/own.ts':
        'interface R2Object { size: number }\nexport const f = <Hyperdrive,>(o: R2Object, h: Hyperdrive) => [o, h];\n',
      // These could be global types of another runtime, a library or the app.
      'src/others.ts':
        'export type All = [HTMLRewriter, ExecutionContext, RateLimit, Message, Queue, WebSearch, Response, Element];\n',
      'src/namespace.ts': 'export const f = (env: Cloudflare.Env) => env;\n',
      'src/value.ts': 'export const r = new HTMLRewriter();\n',
      // The package can have a type with this name.
      'src/augment.ts':
        "import type { Config } from 'acme-db';\nexport type { Config };\ndeclare module 'acme-db' {\n  interface Config { files: R2Bucket }\n}\n",
    });
    expect(reports).toEqual([
      "src/global.ts: Import R2Bucket from 'void/cloudflare'.",
      "src/missing.ts: Import KVNamespace, R2Bucket from 'void/cloudflare'.",
    ]);
  });

  it('fixes a file only where that adds no type error', async () => {
    const values = {
      'src/plain-value.ts': 'export const x = 1;\n',
    };
    const files = {
      ...Object.fromEntries(
        Object.entries(fixes).map(([file, { before }]) => [`src/${file}`, before]),
      ),
      ...values,
    };
    const { root } = await lint('fix', rules, files);
    const compilers = [typescript6, typescript7];
    const before = await Promise.all(compilers.map((compiler) => typecheck(root, compiler)));
    const { reports, read } = await lint('fix', rules, files, { args: ['--fix'] });
    const written = await Promise.all(
      Object.keys(fixes).map(async (file) => [file, await read(`src/${file}`)]),
    );
    expect(Object.fromEntries(written)).toEqual(
      Object.fromEntries(
        Object.entries(fixes).map(([file, { before: source, after }]) => [file, after ?? source]),
      ),
    );
    const fixed = Object.keys(fixes).filter((file) => fixes[file]?.after !== undefined);
    const after = await Promise.all(compilers.map((compiler) => typecheck(root, compiler)));
    for (const [index, errors] of before.entries()) {
      expect(errors).toEqual(expect.arrayContaining(fixed.map((file) => `${file}: TS2304`)));
      // The missing types were the only errors, and the fix removes them without adding any.
      expect(after[index]).toEqual(
        errors.filter((error) => !fixed.includes(error.split(':')[0] ?? '')),
      );
    }
    const local = "An import statement can make this file's own types local.";
    expect(reports).toEqual([
      "src/require.cts: Import R2Bucket from 'void/cloudflare'.",
      `src/script-alias.ts: Write import('void/cloudflare').R2Bucket. ${local}`,
      `src/script-named.mts: Write import('void/cloudflare').DurableObjectId. ${local}`,
      `src/script.ts: Write import('void/cloudflare').KVNamespace, and the same for R2Bucket. ${local}`,
      "src/value.ts: Import R2Bucket from 'void/cloudflare'.",
    ]);
  });

  it('adds the import to the script block that needs it', async () => {
    const vue = (first: string, second: string, attributes = '') =>
      `<script lang="ts">\n${first}</script>\n<script setup lang="ts"${attributes}>\n${second}</script>\n<template><p /></template>\n`;
    const svelte = (first: string, second: string) =>
      `<script module lang="ts">\n${first}</script>\n<script lang="ts">\n${second}</script>\n<p />\n`;
    const first = 'export type First = R2Bucket;\n';
    const second = '  const b: R2Bucket | undefined = undefined;\n  void b;\n';
    const other = 'export const a = 1;\n';
    const imported = `  ${bucketImport}${second}`;
    const files = {
      // The blocks share an import, so adding one to each block would be an error.
      'src/two.vue': vue(first, second),
      'src/two.svelte': svelte(first, second),
      'src/imported.vue': vue(first, imported),
      'src/generic.vue': vue(other, second, ' generic="R2Bucket extends { id: number }"'),
      'src/one.vue': `<script setup lang="ts">\n${second}</script>\n`,
      'src/second.vue': vue(other, second),
      'src/second.svelte': svelte(other, second),
      'src/astro.astro': `---\n${second}---\n<p />\n<script>\n${second}</script>\n`,
    };
    const { reports, read } = await lint('components', rules, files, { args: ['--fix'] });
    expect(reports).toEqual([]);
    const written = await Promise.all(
      Object.keys(files).map(async (file) => [file, await read(file)]),
    );
    expect(Object.fromEntries(written)).toEqual({
      ...files,
      'src/one.vue': `<script setup lang="ts">\n${imported}</script>\n`,
      'src/second.vue': vue(other, imported),
      'src/second.svelte': svelte(other, imported),
      // Each script of an Astro page is a module.
      'src/astro.astro': `---\n${imported}---\n<p />\n<script>\n${imported}</script>\n`,
    });
  });

  it('reports nothing in a repository that declares the type or uses the global types', async () => {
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
    const globalTypes = '@cloudflare/workers-types';
    const dependent = JSON.stringify({ devDependencies: { [globalTypes]: '*' } });
    const member = { 'app/package.json': '{"type":"module"}', 'app/src/index.ts': useBucket };
    const ownType = 'interface R2Bucket { mine: true }\n';
    const quiet: Record<string, Record<string, string>> = {
      wrangler: {
        'worker-configuration.d.ts': await readFile(
          join(wrangler, 'worker-configuration.d.ts'),
          'utf8',
        ),
      },
      'declare-global': {
        'src/types.ts': 'export {};\ndeclare global { export interface R2Bucket { mine: true } }\n',
      },
      generated: { '.app/types/globals.d.ts': 'declare class R2Bucket {}\n' },
      'generated-module': { 'src/.app/globals.d.mts': ownType },
      'generated-commonjs': { 'src/.app/globals.d.cts': ownType },
      'hidden-file': { 'src/.globals.d.ts': ownType },
      component: {
        'src/Bucket.vue': '<script lang="ts">\nexport interface R2Bucket { id: 1 }\n</script>\n',
      },
      'comment-on-the-line': { 'src/env.d.ts': `/** For the tests. */ ${ownType}` },
      'import-alias': {
        'src/env.d.ts':
          'declare namespace Acme { interface Bucket { id: 1 } }\nimport R2Bucket = Acme.Bucket;\n',
      },
      'global-export': {
        'src/files.ts': 'export interface Files { mine: true }\n',
        'src/env.d.ts':
          "export {};\ndeclare global {\n  // @ts-ignore\n  export type { Files as R2Bucket } from './files.ts';\n}\n",
      },
      'types-at-the-root': { ...member, 'types/env.d.ts': ownType },
      'nested-package': { ...member, 'app/src/package.json': '{}', 'app/env.d.ts': ownType },
      dependency: { 'package.json': dependent },
      'dependency-at-the-root': { ...member, 'package.json': dependent },
      'dependency-of-another-package': { ...member, 'tooling/package.json': dependent },
      // `wrangler types` hasn't written the file yet.
      'not-generated': {
        'tsconfig.json': '{ "compilerOptions": { "types": ["./worker-configuration.d.ts"] } }',
      },
      'environment-types': {
        'tsconfig.json': '{ "compilerOptions": { "types": ["./worker-configuration"] } }',
        '.void/db.d.ts': `/// <reference types="${globalTypes}" />\n`,
      },
      config: { 'tsconfig.app.json': `{ "compilerOptions": { "types": ["${globalTypes}"] } }` },
      'config-path': {
        'tsconfig.json': `{ "files": ["./node_modules/${globalTypes}/index.d.ts"] }`,
      },
      reference: { 'src/env.d.ts': `/// <reference types="${globalTypes}" />\n` },
    };
    const reported: Record<string, Record<string, string>> = {
      'use-in-declarations': {
        'src/env.ts': '// The type R2Bucket\nexport interface Env { STORAGE: number }\n',
        'src/imported.ts':
          "import { type R2Bucket } from 'void/cloudflare';\nexport { type R2Bucket };\n",
        // The folder of a route can have a name like a file.
        'src/routes/feed.ts/index.ts': 'export const a = 1;\n',
      },
      // Another branch of the repository, which isn't part of the app.
      worktree: {
        '.claude/worktrees/other/.git': 'gitdir: ../../../.git/worktrees/other\n',
        '.claude/worktrees/other/src/env.d.ts': ownType,
      },
    };
    // Void 1.21 wrote this file, and `void prepare` hasn't run in this app since.
    reported['old-void'] = {
      ...member,
      'other/.void/db.d.ts': `/// <reference types="${globalTypes}" />\n`,
    };
    // Builds write ignored files, which the rule may not be able to read.
    reported.locked = { '.gitignore': 'dist' };
    // A home folder can be a repository, with apps that have nothing to do with each other.
    const files: Record<string, string> = {
      'home/.git/HEAD': '',
      'home/other/env.d.ts': ownType,
      'home/app/package.json': '{"type":"module"}',
      'home/app/src/index.ts': useBucket,
    };
    for (const [name, app] of Object.entries({ ...quiet, linked: {}, ...reported })) {
      const all = {
        '.git/HEAD': '',
        'package.json': '{"type":"module"}',
        'src/index.ts': useBucket,
        ...app,
      };
      for (const [file, source] of Object.entries(all)) {
        files[`${name}/${file}`] = source;
      }
    }
    // A link to a file that Git doesn't have, and one to a file that is gone.
    const linked = join(playground.root, '.tmp-lint-packages/linked/src');
    await mkdir(linked, { recursive: true });
    await writeFile(join(playground.root, '.tmp-linked-types.d.ts'), ownType);
    await symlink(
      join(playground.root, '.tmp-linked-types.d.ts'),
      join(linked, 'env.d.ts'),
      'file',
    );
    await symlink(join(playground.root, '.tmp-missing.d.ts'), join(linked, 'missing.d.ts'), 'file');
    const locked = join(playground.root, '.tmp-lint-packages/locked/dist/index.d.ts');
    await mkdir(dirname(locked), { recursive: true });
    await writeFile(locked, 'export {};\n');
    await chmod(locked, 0);
    const { reports } = await lint('packages', rules, files);
    expect(reports).toEqual([
      "home/app/src/index.ts: Import R2Bucket from 'void/cloudflare'.",
      "locked/src/index.ts: Import R2Bucket from 'void/cloudflare'.",
      "old-void/app/src/index.ts: Import R2Bucket from 'void/cloudflare'.",
      "old-void/src/index.ts: Import R2Bucket from 'void/cloudflare'.",
      "use-in-declarations/src/index.ts: Import R2Bucket from 'void/cloudflare'.",
      "worktree/src/index.ts: Import R2Bucket from 'void/cloudflare'.",
    ]);
  });

  it('finds a declaration however it is written', async () => {
    const files = 'export interface Files { mine: true }\n';
    const quiet: Record<string, string> = {
      'type-comment': 'type R2Bucket /* storage adapter */ = { tenant: string };\n',
      'type-comments':
        '/*1*/ declare /*2*/ type /*3*/ R2Bucket /*4*/ < /*5*/ T /*6*/ = /*7*/ 1 /*8*/ > /*9*/ = /*10*/ { a: T };\n',
      'type-lines': 'type R2Bucket // two\n  = // three\n  { tenant: string };\n',
      'type-exported': "export type /* a */ R2Bucket /* b */ = import('./files.ts').Files;\n",
      'type-generic': 'type R2Bucket<T extends { a: "=" } = { a: "=" }> = T;\n',
      'interface-comments': 'declare /*1*/ interface /*2*/ R2Bucket /*3*/ { /*4*/ a: 1 }\n',
      'interface-merged': 'interface R2Bucket { a: 1 }\ninterface R2Bucket { b: 2 }\n',
      'interface-extends': 'interface /*1*/ R2Bucket extends Array<string> {}\n',
      class: 'declare /*1*/ abstract /*2*/ class /*3*/ R2Bucket /*4*/ { a: 1 }\n',
      enum: 'declare /*1*/ const /*2*/ enum /*3*/ R2Bucket /*4*/ { A }\n',
      namespace: 'declare /*1*/ namespace /*2*/ R2Bucket.Files { type A = 1 }\n',
      global:
        'export {};\ndeclare /*1*/ global /*2*/ { /*3*/ type /*4*/ R2Bucket /*5*/ = { a: 1 } }\n',
      'global-in-a-module':
        "export {};\ndeclare module 'x' { global { interface /*1*/ R2Bucket { a: 1 } } }\n",
      'global-export':
        "export {};\ndeclare global { export /*1*/ type /*2*/ { /*3*/ Files /*4*/ as /*5*/ R2Bucket /*6*/ } from './files.ts' }\n",
      'global-import': 'import /*1*/ R2Bucket /*2*/ = Acme.Bucket;\n',
      library: 'export type A = 1;\nexport /*1*/ as /*2*/ namespace /*3*/ R2Bucket;\n',
      // The rule can't tell what this file declares.
      broken: 'type R2Bucket = { tenant: ;\n',
    };
    const reported: Record<string, string> = {
      strings:
        'export const text = [\'interface R2Bucket {}\', "type R2Bucket = 1", `class R2Bucket {}`];\n',
      comments:
        '// interface R2Bucket {}\n/* type R2Bucket = 1 */\n/** class R2Bucket {} */\nexport {};\n',
      members:
        'export const list = { type: R2BucketList, interface: 1 };\ndeclare const R2BucketList: 1;\n',
      reexport: "export type { Files as R2Bucket } from './files.ts';\n",
      // A generated file with more levels than a recursive function can enter.
      deep: `// R2Bucket\nexport const text = ${Array.from({ length: 20_000 }, () => '"a"').join('+')};\n`,
    };
    const components: Record<string, Record<string, string>> = {
      vue: {
        'src/A.vue':
          '<script setup lang="tsx">\ndeclare global { type R2Bucket /* a */ = { a: 1 } }\nconst view = <p />;\n</script>\n<template><p /></template>\n',
      },
      svelte: {
        'src/A.svelte':
          '<script lang="ts" module>\ndeclare global { type R2Bucket /* a */ = { a: 1 } }\n</script>\n<p />\n',
      },
      astro: {
        'src/A.astro':
          '---\ndeclare global { type R2Bucket /* a */ = { a: 1 } }\nif (Astro.url) return Astro.redirect("/");\n---\n<p />\n',
      },
      'astro-text': {
        'src/A.astro': '---\nconst a = 1;\n---\n<p>The interface R2Bucket {a}</p>\n',
      },
      'vue-text': { 'src/A.vue': '<template><p>The interface R2Bucket</p></template>\n' },
    };
    const apps = {
      ...Object.fromEntries(
        Object.entries({ ...quiet, ...reported }).map(([name, source]) => [
          name,
          { 'src/env.ts': source },
        ]),
      ),
      ...components,
    };
    const all: Record<string, string> = {};
    for (const [name, app] of Object.entries(apps)) {
      const base = {
        '.git/HEAD': '',
        'package.json': '{"type":"module"}',
        'src/files.ts': files,
        'src/index.ts': useBucket,
      };
      for (const [file, source] of Object.entries({ ...base, ...app })) {
        all[`${name}/${file}`] = source;
      }
    }
    const { reports, read } = await lint('declarations', rules, all, {
      args: ['--fix'],
      // oxlint can't lint a file with so many levels.
      config: "ignorePatterns: ['deep/src/env.ts']",
    });
    expect(reports.filter((report) => report.includes('R2Bucket from'))).toEqual([]);
    const fixed = await Promise.all(
      Object.keys(apps).map(async (name) =>
        (await read(`${name}/src/index.ts`)) === useBucket ? [] : [name],
      ),
    );
    expect(fixed.flat()).toEqual([...Object.keys(reported), 'astro-text', 'vue-text']);
  });

  it('reads the workspace of an app that has no Git repository', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'void-lint-'));
    const files = {
      'npm/package.json': '{ "workspaces": ["app"] }',
      'npm/types/env.d.ts': 'interface R2Bucket { mine: true }\n',
      'pnpm/package.json': '{}',
      'pnpm/pnpm-workspace.yaml': 'packages: [app]\n',
      'pnpm/types/env.d.ts': 'interface R2Bucket { mine: true }\n',
      // pnpm doesn't need a `package.json` at the root of a workspace.
      'bare/pnpm-workspace.yaml': 'packages: [app]\n',
      'bare/types/env.d.ts': 'interface R2Bucket { mine: true }\n',
      // A home folder can have a `package.json` that has nothing to do with the app.
      'home/package.json': '{}',
      'home/types/env.d.ts': 'interface R2Bucket { mine: true }\n',
    };
    const apps = ['npm', 'pnpm', 'bare', 'home'];
    try {
      for (const app of apps) {
        await mkdir(join(folder, app, 'app/src'), { recursive: true });
        await mkdir(join(folder, app, 'types'));
        await writeFile(join(folder, app, 'app/package.json'), '{ "type": "module" }');
        await writeFile(join(folder, app, 'app/src/index.ts'), useBucket);
      }
      for (const [file, source] of Object.entries(files)) {
        await writeFile(join(folder, file), source);
      }
      await lint('no-git', rules, {}, { args: ['--fix', folder] });
      const written = await Promise.all(
        apps.map(async (app) => await readFile(join(folder, app, 'app/src/index.ts'), 'utf8')),
      );
      expect(written).toEqual([useBucket, useBucket, useBucket, bucketImport + useBucket]);
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  it('reports nothing if the app uses files outside the folder that it reads', async () => {
    const sharedTypes = 'interface R2Bucket { tenant: string }\n';
    const quiet: Record<string, Record<string, string>> = {
      include: {
        'tsconfig.json': '{\n  // The "shared types\n  "include": ["src", "../shared"],\n}\n',
      },
      extends: { 'tsconfig.app.json': '{ "extends": "../tsconfig.base.json" }' },
      'config-folder': { 'tsconfig.json': '{ "files": ["${configDir}/../shared/globals.d.ts"] }' },
      'nested-config': { 'src/tsconfig.json': '{ "include": [".", "../../shared"] }' },
      reference: { 'src/env.d.ts': '/// <reference path="../../shared/globals.d.ts" />\n' },
      import: { 'src/env.ts': "import '../../shared/globals.d.ts';\n" },
    };
    const reported: Record<string, Record<string, string>> = {
      inside: {
        'src/tsconfig.json': '{ "extends": "../tsconfig.json", "include": ["../src", "..name"] }',
        'src/env.ts': "import '../src/index.ts';\n",
      },
    };
    const files: Record<string, string> = {};
    for (const [name, app] of Object.entries({ ...quiet, ...reported })) {
      const all = {
        '.git/HEAD': '',
        'shared/globals.d.ts': sharedTypes,
        'frontend/package.json': '{"type":"module"}',
        'frontend/src/index.ts': useBucket,
      };
      for (const [file, source] of Object.entries(all)) {
        files[`${name}/${file}`] = source;
      }
      for (const [file, source] of Object.entries(app)) {
        files[`${name}/frontend/${file}`] = source;
      }
    }
    const { reports } = await lint('outside', rules, files);
    expect(reports).toEqual([
      "inside/frontend/src/index.ts: Import R2Bucket from 'void/cloudflare'.",
    ]);
  });

  it('reads a package.json that is not strict JSON', async () => {
    const manifests = {
      mark: '\uFEFF{ "type": "module" }',
      comma: '{ "type": "module", }',
      empty: '',
    };
    const files: Record<string, string> = {};
    for (const [name, manifest] of Object.entries(manifests)) {
      files[`${name}/package.json`] = manifest;
      files[`${name}/src/index.ts`] = useBucket;
    }
    const { reports, read } = await lint('manifests', rules, files, { args: ['--fix'] });
    expect(reports).toEqual(["empty/src/index.ts: Import R2Bucket from 'void/cloudflare'."]);
    expect(await read('mark/src/index.ts')).toBe(bucketImport + useBucket);
    expect(await read('comma/src/index.ts')).toBe(bucketImport + useBucket);
  });

  it('keeps a value that the file exports', async () => {
    const files = {
      'src/globals.d.ts': 'declare const R2Bucket: { binding: string };\n',
      'src/value.ts': 'export default R2Bucket;\n',
      'src/both.ts': 'export default R2Bucket;\nexport const f = (bucket: R2Bucket) => bucket;\n',
      // The value is in the same file.
      'src/own.ts': 'declare global { const R2Bucket: 1 }\nexport default R2Bucket;\n',
    };
    const { reports, read } = await lint('values', rules, files, { args: ['--fix'] });
    expect(reports).toEqual(["src/both.ts: Import R2Bucket from 'void/cloudflare'."]);
    for (const [file, source] of Object.entries(files)) {
      expect(await read(file)).toBe(source);
    }
  });

  // TypeScript refuses the import in CommonJS with `module: Node16`.
  it('leaves the import to you in a CommonJS package', async () => {
    const manifest = JSON.stringify({ publishConfig: { type: 'module' } });
    const files = {
      'package.json': manifest,
      'src/index.ts': useBucket,
      'src/module.mts': useBucket,
    };
    const { reports, read } = await lint('commonjs', rules, files, { args: ['--fix'] });
    expect(reports).toEqual(["src/index.ts: Import R2Bucket from 'void/cloudflare'."]);
    expect(await read('src/index.ts')).toBe(useBucket);
    expect(await read('src/module.mts')).toBe(bucketImport + useBucket);
  });

  it('sees a new global type in an open editor', async () => {
    const { root } = await lint('editor', rules, { 'src/index.ts': useBucket });
    const missing = ["Import R2Bucket from 'void/cloudflare'."];
    const write = async (source: string) => {
      await writeFile(join(root, 'src/env.d.ts'), source);
      // The rule reads the package again after a second.
      await setTimeout(1100);
    };
    const shown = await lintInEditor(root, 'src/index.ts', [
      async () => await write('interface R2Bucket { mine: true }\n'),
      async () => await write('interface Another { mine: true }\n'),
    ]);
    expect(shown).toEqual([missing, [], missing]);
  });

  it('keeps the types of a repository that takes long to read', async () => {
    const { root } = await lint('slow', rules, { 'src/index.ts': useBucket });
    const reads = join(root, 'reads.log');
    // Reading one of the files takes half a second.
    await writeFile(
      join(root, 'slow.mjs'),
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { readFileSync, appendFileSync } = fs;
fs.readFileSync = (file, ...rest) => {
  if (String(file).endsWith('/src/slow.d.ts')) {
    appendFileSync(${JSON.stringify(reads)}, 'read\\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  return readFileSync(file, ...rest);
};
syncBuiltinESMExports();
`,
    );
    await writeFile(join(root, 'src/slow.d.ts'), 'export {};\n');
    const wait = async () => await setTimeout(1100);
    await lintInEditor(root, 'src/index.ts', [wait, wait], {
      NODE_OPTIONS: `--import=${pathToFileURL(join(root, 'slow.mjs')).href}`,
    });
    expect(await readFile(reads, 'utf8')).toBe('read\n');
  });
});

const handlers =
  "import { defineHandler, defineMiddleware, requestLocal } from 'void';\nimport * as auth from 'void/auth';\nimport { getSession, getUser, requireAuth } from 'void/auth';\nimport { kv } from 'void/kv';\n";

const keepUser =
  "import { getUser } from 'void/auth';\nlet user;\nexport function load() { user ??= getUser(); return user; }\n";

describe('void/no-shared-request-state', () => {
  const rules = { 'void/no-shared-request-state': 'warn' };

  it('warns about a function that can read the user or session of another request', async () => {
    const wrong = {
      user: "let user;\nexport const loader = defineHandler(async () => { user = getUser(); const theme = await kv.get('theme'); return { theme, user }; });",
      var: 'var user;\nexport const GET = defineHandler((c) => { user ??= requireAuth(c); return user; });',
      session:
        "let session;\nexport const GET = defineHandler(async () => { session = await getSession(); await kv.get('theme'); return session; });",
      email:
        "let email;\nexport const GET = defineHandler(async () => { email = (await getSession())?.user.email; await kv.get('theme'); return email; });",
      fallback:
        "let name;\nexport const GET = defineHandler(async () => { name = getUser()?.name ?? 'Guest'; await kv.get('theme'); return name; });",
      typed:
        "let id: string;\nexport const GET = defineHandler(async () => { id = getUser()!.id as string; await kv.get('theme'); return id; });",
      namespace: 'let user;\nexport const currentUser = () => (user ||= auth.getUser());',
      unset:
        'let user;\nexport function currentUser() { if (!user) user = getUser(); return user; }',
      'unset-block':
        "let user;\nexport const GET = defineHandler(async () => { if (typeof user === 'undefined') { user = getUser(); await kv.get('theme'); } return { user }; });",
      'unset-and':
        'let user;\nexport function currentUser() { !user && (user = getUser()); return user; }',
      'unset-or':
        'let user;\nexport function currentUser() { user || (user = getUser()); return user; }',
      'used-in-a-branch':
        'let user;\nexport function previous(all) { const shown = all ? user : null; user = getUser(); return shown; }',
      'read-first':
        'let user;\nexport function logPrevious() { console.log(user); user = getUser(); }',
      // The first `await` is safe, and the second one isn't.
      'set-between':
        "let user;\nexport const GET = defineHandler(async () => { await kv.get('a'); user = getUser(); await kv.get('b'); return user; });",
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
    expect(reports).toContain(
      "routes/user.ts: 'user' is shared by all requests, so one request can read the signed-in user of another. Keep it in requestLocal() from 'void', or in a database if other requests need it.",
    );
    expect(reports.join('\n')).toContain(
      "'session' is shared by all requests, so one request can read the signed-in session of another.",
    );
  });

  it('is quiet about everything that can be right', async () => {
    const right = {
      // A getter or setter can keep the value apart for each request.
      accessor:
        'const slot = requestLocal(() => ({}));\nconst state = { get slot() { return slot.get(); }, set user(user) { slot.set({ user }); } };\nexport const GET = defineHandler(() => { state.slot.current = getUser(); state.user = getUser(); return state.slot; });',
      // This Map returns a changed copy.
      immutable:
        "import { Map } from 'immutable';\nconst defaults = new Map();\nexport const GET = defineHandler(() => defaults.set('user', getUser()));",
      keyed:
        'const users = new Map();\nconst byId = {};\nexport const GET = defineHandler(() => { const user = getUser(); users.set(user.id, user); byId[user.id] = user; });',
      compared:
        'let previous: string | undefined;\ntype Previous = typeof previous;\nlet switches = 0;\nexport const GET = defineHandler(() => { const next: Previous = getUser()?.id; if (previous !== next) switches++; previous = getUser()?.id; return { switches }; });',
      'compared-field':
        'let last;\nlet switches = 0;\nexport const GET = defineHandler(() => { if (last?.id !== getUser()?.id) switches++; last = getUser(); return { switches }; });',
      'compared-with-types':
        'let previous: string | undefined;\nlet last: { id: string } | undefined;\nlet switches = 0;\nexport const GET = defineHandler(() => { if (previous! !== getUser()?.id) switches++; if ((previous as string) !== "a") switches++; if ("b" !== (previous satisfies unknown)) switches++; if ((last as { id: string }).id! !== "c") switches++; previous = getUser()?.id; last = getUser(); return { switches }; });',
      // A test shows no one the user of another request.
      'tested-and-compared':
        'let last;\nlet changes = 0;\nexport const GET = defineHandler(() => { if (last && last !== getUser()?.id) changes++; last = getUser()?.id; return { changes }; });',
      'tested-then-returned':
        'let last;\nlet changes = 0;\nexport const GET = defineHandler(() => { if (last) changes++; last = getUser()?.id; return { last, changes }; });',
      'set-if-different':
        'let last;\nexport const GET = defineHandler(() => { if (!last || last !== getUser()?.id) last = getUser()?.id; return { last }; });',
      'first-user':
        "let firstUser;\nexport const GET = defineHandler(() => { if (!firstUser) { firstUser = getUser(); console.log('first'); } return null; });",
      'tested-with-not':
        'let seen;\nexport const GET = defineHandler(() => { const first = !seen; seen = getUser(); return { first }; });',
      'tested-with-typeof':
        "let seen;\nexport const GET = defineHandler(() => { const first = typeof seen === 'undefined'; seen = getUser(); return { first }; });",
      'tested-with-boolean':
        'let seen;\nexport const GET = defineHandler(() => { const again = Boolean(seen); seen = getUser(); return { again }; });',
      'tested-with-object-is':
        'let last;\nlet changes = 0;\nexport const GET = defineHandler(() => { if (!Object.is(last, getUser()?.id)) changes++; last = getUser()?.id; return { changes }; });',
      'tested-for-a-value':
        "let seen;\nexport const GET = defineHandler(() => { const text = seen ? 'again' : 'first'; const greet = seen && 'hi'; seen = getUser(); return { text, greet }; });",
      'set-then-read':
        'let user;\nexport const loader = defineHandler(() => { user = getUser(); return user; });',
      'set-after-await':
        "let user;\nexport const GET = defineHandler(async (c) => { const theme = await kv.get('theme'); user = requireAuth(c); return { theme, user }; });",
      'set-by-await':
        'let session;\nexport const GET = defineHandler(async () => { session = await getSession(); return session; });',
      'set-again':
        'let user;\nexport const GET = defineHandler(async () => { user = getUser(); await kv.get(user.id); user = getUser(); return user; });',
      'await-after-reads':
        'let id;\nexport const GET = defineHandler(async () => { id = getUser()?.id; if (!id) return null; const key = id; return await kv.get(key); });',
      'await-in-a-branch':
        "let user;\nexport const GET = defineHandler(async () => { user = getUser(); if (!user) { await kv.get('guests'); return null; } return user; });",
      helpers:
        "let name = 'Guest';\nconst header = () => `Hi ${name}`;\nexport const GET = defineHandler((c) => { name = getUser()?.name ?? 'Guest'; return c.html(header()); });",
      callback:
        'let user;\nexport const GET = defineHandler(() => { [1].forEach(() => { user = getUser(); }); return user; });',
      // Nothing in the file shows whether another request can read it.
      exported: 'export let user;\nexport const GET = defineHandler(() => { user = getUser(); });',
      middleware:
        'let user;\nexport const currentUser = () => user;\nexport default defineMiddleware(async (_c, next) => { user = getUser(); await next(); });',
      'last-editor':
        "let last = 'nobody';\nexport function save() { last = getUser()?.name ?? last; }\nexport const lastEditor = () => last;",
      // This code runs once.
      script:
        "let who = getUser()?.name;\nwho = getUser()?.name ?? 'nobody';\nawait kv.get('theme');\nconsole.log(who);\nfor (const title of ['a', 'b']) { console.log(who); who = getUser()?.id ?? title; }",
      'cleared-by-pattern':
        'let user = null;\nexport async function load() { user = getUser(); try { return await kv.get(user.id) + user.name; } finally { [user] = [null]; } }',
      'cleared-by-loop':
        "let user = null;\nexport function clear() { for (user of [null]); }\nexport async function load() { user = getUser(); await kv.get('theme'); return user; }",
      class:
        'export class RequestInfo { user = null; load() { this.user ??= getUser(); return this.user; } }',
      'variable-of-a-function':
        'export function createSession() { let user; return { get user() { return (user ??= getUser()); } }; }',
      parameter:
        'let user;\nexport function load(getUser: () => string) { user ??= getUser(); return user; }',
      'only-a-type':
        "let user: ReturnType<typeof getUser>;\nexport async function load() { user = getUser(); await kv.get('theme'); type Current = typeof user; return null as Current; }",
      'write-only': 'let user;\nexport const GET = defineHandler(() => { user = getUser(); });',
      cleared:
        'let user = null;\nexport const GET = defineHandler(() => { user = getUser(); try { return String(user); } finally { user = null; } });',
      restored:
        'let user = null;\nexport const GET = defineHandler(() => { const previous = user; user = getUser(); try { return String(user); } finally { user = previous; } });',
      inside:
        'let user = 1;\nexport const GET = defineHandler(() => { let user; user = getUser(); return user; });\nexport { user };',
      shadowed:
        'let user;\nexport const GET = defineHandler(() => { const getUser = () => "robot"; user = getUser(); return user; });',
      'signed-in':
        'let seen = false;\nexport const GET = defineHandler(() => { seen ||= getUser() !== null; return seen; });',
      guarded:
        'let api;\nexport const GET = defineHandler((c) => { api ??= getUser() && c.env.API; return api; });',
      'other-field':
        'let value;\nexport const GET = defineHandler(() => { value = getUser().emailVerified; value = getUser().name.length; value = auth.createAuth(); return value; });',
      'other-data':
        'let last;\nexport const PUT = defineHandler(async (c) => { last = await c.req.json(); last = await loadPlans(getUser()); return last; });',
      'other-module':
        "import { getUser as getRobot } from './robots';\nlet robot;\nexport const GET = defineHandler(() => { robot ??= getRobot(); return robot; });",
      'browser-client':
        "import { getSession as loadSession } from 'void/auth/client';\nlet session;\nexport async function load() { session ??= await loadSession(); return session; }",
    };
    const { reports } = await lint('state-right', rules, {
      ...Object.fromEntries(
        Object.entries(right).map(([name, source]) => [`routes/${name}.ts`, handlers + source]),
      ),
      'pages/Widget.vue': `<script setup lang="ts">\n${keepUser}</script>\n<template><p /></template>\n`,
      'pages/Widget.svelte': `<script lang="ts">\n${keepUser}</script>\n<p />\n`,
      'routes/auth.test.ts': keepUser,
      'tests/server.ts': keepUser,
      'src/mocks/handlers.ts': keepUser,
      'src/test-helpers/app.ts': keepUser,
      'src/createTestApp.ts': keepUser,
      'test-utils/app.ts': keepUser,
      'vitest/setup.ts': keepUser,
      // Not names of tests.
      'src/latest.ts': keepUser,
      'src/inspector/contest.ts': keepUser,
      'src/specials.ts': keepUser,
    });
    expect(reports.map((report) => report.split(':')[0])).toEqual([
      'src/inspector/contest.ts',
      'src/latest.ts',
      'src/specials.ts',
    ]);
  });
});

describe('void/no-server-import-in-page', () => {
  const rules = { 'void/no-server-import-in-page': 'warn' };
  const useDb = "import { db } from 'void/db';\nexport default () => String(db.select());\n";

  it('warns about pages in every framework', async () => {
    const { reports } = await lint('pages-wrong', rules, {
      'pages/index.tsx': useDb,
      'pages/shop/cart.jsx': useDb,
      // These strings say nothing about where the code runs.
      'pages/shop/strings.tsx': `'use client';\nimport type { Props } from './strings.server';\n${useDb}`,
      'pages/shop/sandbox.tsx':
        "import { sandbox, SandboxLimitError } from 'void/sandbox';\nexport default () => [sandbox.get('x'), SandboxLimitError];\n",
      'pages/shop/namespace.tsx':
        "import * as box from 'void/sandbox';\nexport default ({ error }) => [error instanceof box.SandboxLimitError, box.sandbox.get('x')];\n",
      // Text on the page says nothing about it either.
      'pages/shop/text.tsx':
        "import { db } from 'void/db';\nexport default () => <p>Don't restart the server {String(db.select())}</p>;\n",
      'pages/shop/path.vue':
        "<script setup lang=\"ts\">\nimport type { Props } from './path.server';\nimport { kv } from 'void/kv';\ndefineProps<Props>();\nconst theme = kv.get('theme');\n</script>\n<template>{{ theme }}</template>\n",
      // A name that says something about the server is no check either.
      'pages/shop/names.tsx':
        "import { kv } from 'void/kv';\nimport { QueryClient } from '../../src/query';\nconst queryClient = new QueryClient();\nfunction Page() {\n  const theme = kv.get('theme');\n  return <p>{[theme, queryClient, typeof theme]}</p>;\n}\nexport default Page;\n",
      'pages/shop/handler.tsx':
        "import { kv } from 'void/kv';\nexport default () => <button onClick={async () => { await kv.put('theme', 'dark'); }}>Dark</button>;\n",
      'pages/shop/condition.tsx':
        "import { kv } from 'void/kv';\nconst Page = () => { if (kv.get('theme')) return <p />; return null; };\nexport default Page;\n",
      'pages/about.vue':
        "<script setup>\nimport { kv } from 'void/kv';\nconst theme = kv.get('theme');\n</script>\n<template>{{ theme }}</template>\n",
      'pages/files.svelte':
        "<script>\nimport { storage } from 'void/storage';\nconst files = storage.list();\n</script>\n{files}\n",
    });
    const loader = (page: string) => `Use it in ${page}.server.ts, and pass the result as a prop.`;
    expect(reports).toEqual([
      `pages/about.vue: This page also runs in the browser, where 'void/kv' doesn't work. ${loader('about')}`,
      `pages/files.svelte: This page also runs in the browser, where 'void/storage' doesn't work. ${loader('files')}`,
      `pages/index.tsx: This page also runs in the browser, where 'void/db' doesn't work. ${loader('index')}`,
      `pages/shop/cart.jsx: This page also runs in the browser, where 'void/db' doesn't work. ${loader('cart')}`,
      `pages/shop/condition.tsx: This page also runs in the browser, where 'void/kv' doesn't work. ${loader('condition')}`,
      `pages/shop/handler.tsx: This page also runs in the browser, where 'void/kv' doesn't work. ${loader('handler')}`,
      `pages/shop/names.tsx: This page also runs in the browser, where 'void/kv' doesn't work. ${loader('names')}`,
      `pages/shop/namespace.tsx: This page also runs in the browser, where 'void/sandbox' doesn't work. ${loader('namespace')}`,
      `pages/shop/path.vue: This page also runs in the browser, where 'void/kv' doesn't work. ${loader('path')}`,
      `pages/shop/sandbox.tsx: This page also runs in the browser, where 'void/sandbox' doesn't work. ${loader('sandbox')}`,
      `pages/shop/strings.tsx: This page also runs in the browser, where 'void/db' doesn't work. ${loader('strings')}`,
      `pages/shop/text.tsx: This page also runs in the browser, where 'void/db' doesn't work. ${loader('text')}`,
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
      'pages/typeof-member.tsx':
        "import { kv } from 'void/kv';\nimport { db } from 'void/db';\nexport type Theme = Awaited<ReturnType<typeof kv.get>>;\nexport type Posts = typeof db.query.posts;\n",
      'pages/typeof-member.svelte':
        '<script lang="ts">\n  import { kv } from \'void/kv\';\n  let { theme }: { theme: ReturnType<typeof kv.get> } = $props();\n</script>\n<p>{theme}</p>\n',
      'pages/namespace-type.tsx':
        "import * as Kv from 'void/kv';\nexport const f = (kv: Kv.KVClient) => kv;\n",
      'pages/other-block.vue':
        '<script lang="ts">\nimport { kv } from \'void/kv\';\n</script>\n<script setup lang="ts">\ndefineProps<{ theme: ReturnType<typeof kv.get> }>();\n</script>\n<template><p /></template>\n',
      'pages/template-type.vue':
        '<script setup lang="ts">\nimport { type PutOptions } from \'void/kv\';\nconst props = defineProps<{ settings: unknown }>();\n</script>\n<template>{{ props.settings as PutOptions }}</template>\n',
      'pages/template-text.vue':
        "<script setup>\nimport { kv } from 'void/kv';\n</script>\n<template><p>Using kv today</p></template>\n",
      'pages/template-only.svelte': "<script>\nimport { kv } from 'void/kv';\n</script>\n{kv}\n",
      'pages/unused.tsx':
        "import { kv } from 'void/kv';\nimport 'void/db';\nexport default () => null;\n",
      'pages/dynamic.tsx': "export const load = async () => await import('void/kv');\n",
      'pages/on-server.tsx':
        "import { kv } from 'void/kv';\nimport { onServer } from '../src/env';\nexport default () => { if (onServer) void kv.get('x'); return null; };\n",
      'pages/location.tsx':
        "import { kv } from 'void/kv';\nexport default () => <p>Don't {typeof location === 'undefined' ? String(kv.get('x')) : ''}</p>;\n",
      'pages/component.tsx':
        "import * as Ui from '../src/ui';\nimport { kv } from 'void/kv';\nexport default () => <Ui.ServerOnly>{() => String(kv.get('theme'))}</Ui.ServerOnly>;\n",
      'pages/template-guard.vue':
        "<script setup>\nimport { kv } from 'void/kv';\nconst load = () => kv.get('theme');\n</script>\n<template><p>Don't {{ $isServer ? load() : '' }}</p></template>\n",
      // A word before quoted text doesn't make it an import.
      'pages/quoted-guard.vue':
        "<script setup>\nimport { kv } from 'void/kv';\nconst load = () => kv.get('theme');\n</script>\n<template><p>A theme from \"{{ $isServer ? load() : 0 }}\"</p></template>\n",
      'pages/template-guard.svelte':
        "<script>\nimport { kv } from 'void/kv';\nconst load = () => kv.get('theme');\n</script>\n<p>Don't {import.meta.env['SSR'] ? load() : ''}</p>\n",
      // Any condition can check where the page runs, whatever its name is.
      ...Object.fromEntries(
        Object.entries({
          if: "export default () => { if (onWorker) void kv.get('x'); return null; };",
          else: "export default () => { if (hasDOM) return null; else return String(kv.get('x')); };",
          ternary: "export default ({ hydrated }) => <p>{hydrated ? '' : String(kv.get('x'))}</p>;",
          compared: "export const theme = runtime === 'workerd' ? kv.get('x') : null;",
          and: "export const theme = onWorker && kv.get('x');",
          or: "export const theme = hasDOM || kv.get('x');",
          nullish: "export const theme = cached ?? kv.get('x');",
          assignment: "let theme = cached;\ntheme ??= kv.get('x');\nexport { theme };",
          switch:
            "switch (runtime) { case 'workerd': void kv.get('x'); }\nexport default () => null;",
          loop: 'for (const key of keys) void kv.get(key);\nexport default () => null;',
          try: "export default () => { try { return String(kv.get('x')); } catch { return null; } };",
          return: "export default () => { if (hasDOM) return null; return String(kv.get('x')); };",
          'return-in-a-block':
            "function Page() { if (hasDOM) { console.log('browser'); return null; } const x = kv.get('x'); return <p>{String(x)}</p>; }\nexport default Page;",
          throws: "export default () => { if (hasDOM) stop(); return String(kv.get('x')); };",
          default: "export default ({ theme = kv.get('x') }) => String(theme);",
          optional: "export default () => cached?.set(kv.get('x'));",
          // Another function can check it before it calls this one.
          function:
            "const load = () => kv.get('x');\nexport default () => (onWorker ? String(load()) : null);",
          callback: "export default () => { onWorker(() => kv.get('x')); return null; };",
          'handler-of-a-component': "export default () => <Guard onWorker={() => kv.get('x')} />;",
          // Solid runs the children only if the component renders them.
          children: "export default () => <Show when={onWorker}>{String(kv.get('x'))}</Show>;",
          passed: 'export default () => String(loadTheme(kv));',
          class: "export default class { load() { return kv.get('x'); } }",
        }).map(([name, source]) => [
          `pages/check-${name}.tsx`,
          `import { kv } from 'void/kv';\nimport { cached, hasDOM, keys, loadTheme, onWorker, runtime, stop } from '../src/env';\nimport { Guard, Show } from '../src/ui';\n${source}\n`,
        ]),
      ),
      // The page scanner skips these.
      'pages/.pieces/info.tsx': useDb,
      'pages/shop/.draft.tsx': useDb,
      'pages/inline-test.tsx':
        "import { createEmailTestHarness } from 'void/email/testing';\nexport default () => null;\nif (import.meta.vitest) import.meta.vitest.it('mails', () => createEmailTestHarness());\n",
      'pages/svelte.svelte':
        "<script>\nimport { BROWSER } from 'esm-env';\nimport { kv } from 'void/kv';\nconst theme = BROWSER ? null : kv.get('theme');\n</script>\n{#await theme then value}{value}{/await}\n",
      'pages/prefetch.vue':
        "<script setup>\nimport { onServerPrefetch, ref } from 'vue';\nimport { kv } from 'void/kv';\nconst theme = ref();\nonServerPrefetch(async () => { theme.value = await kv.get('theme'); });\n</script>\n<template>{{ theme }}</template>\n",
      'pages/sandbox-error.tsx':
        "import { SandboxLimitError, SandboxUnavailableError as Unavailable } from 'void/sandbox';\nexport default ({ error }) => error instanceof SandboxLimitError || error instanceof Unavailable;\n",
      'pages/sandbox-namespace.tsx':
        "import * as errors from 'void/sandbox';\nexport default ({ error }) => error instanceof errors.SandboxLimitError;\n",
      'pages/index.test.tsx': useDb,
      'pages/index.spec.tsx': useDb,
      'pages/index.stories.tsx': useDb,
      // Island pages use layouts and error pages only on the server.
      'pages/layout.tsx': useDb,
      'pages/shop/layout.jsx': useDb,
      'pages/_layouts/docs.tsx': useDb,
      'pages/_error.tsx': useDb,
      'pages/branch.tsx':
        "import { kv } from 'void/kv';\nexport const n = import.meta.env.SSR ? kv.get('n') : null;\n",
      'src/Component.tsx': useDb,
    });
    expect(reports).toEqual([]);
  });

  it('finds the pages in the configured source folder', async () => {
    const page = 'src/pages/index.tsx';
    const define = "import { defineConfig } from 'void/config';\n";
    const files = { [page]: useDb, 'pages/index.tsx': useDb };
    const pagesWith = async (name: string, config: Record<string, string>) => {
      const { reports } = await lint(`pages-${name}`, rules, { ...files, ...config });
      return reports.map((report) => report.split(':')[0]);
    };
    const typed = (config: string) => ({ 'void.config.ts': define + config });
    expect(
      await pagesWith('typed', typed("export default defineConfig({ 'sourceDir': `src` });\n")),
    ).toEqual([page]);
    expect(await pagesWith('json', { 'void.json': '{ "sourceDir": "src" }' })).toEqual([page]);
    expect(
      await pagesWith('unset', typed('// No sourceDir.\nexport default { target: "node" };\n')),
    ).toEqual(['pages/index.tsx']);
    // Only running the config would tell where the pages are, and that can stop the linter.
    const unknown = [
      "const sourceDir = 'src';\nexport default defineConfig({ sourceDir });\nprocess.exit(1);\n",
      'export default defineConfig({ ...shared });\n',
      'export default defineConfig(() => ({}));\n',
    ];
    for (const [index, config] of unknown.entries()) {
      expect(await pagesWith(`unknown-${index}`, typed(config)), config).toEqual([]);
    }
  });

  it('sees a new source folder in an open editor', async () => {
    const { root } = await lint('pages-editor', rules, { 'pages/index.tsx': useDb });
    const shown = await lintInEditor(root, 'pages/index.tsx', [
      async () =>
        await writeFile(join(root, 'void.config.ts'), "export default { sourceDir: 'src' };\n"),
    ]);
    expect(shown.map((messages) => messages.length)).toEqual([1, 0]);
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
  it('warns about an internal entry only if a public one exports the same names', async () => {
    const { reports } = await lint(
      'internals',
      { 'void/no-internals': 'warn' },
      {
        'src/wrong.ts':
          "import { db } from 'void/_db';\nexport * from 'void/_db';\nexport const load = () => import('void/_db');\nexport { db };\n",
        'src/types.ts': "export type Db = typeof import('void/_db');\n",
        'src/template.ts': 'export const load = () => import(`void/_db`);\n',
        // No public entry exports these names.
        'src/no-replacement.ts':
          "export type { VoidRouter } from 'void/pages-client';\nexport { requireRuntimeBinding, withRuntimeEnv } from 'void/_env';\nexport { parseCacheFor } from 'void/pages-prefetch';\nexport type { NodePgDatabase } from 'void/_db-pg';\nexport * from 'void/_sandbox-container';\nexport * from 'void/_unknown';\n",
        'src/built.ts': 'export const load = (name: string) => import(`void/${name}`);\n',
        'src/right.ts':
          "import { db } from 'void/db';\nexport type Db = typeof import('void/db');\nimport type { KVNamespace } from 'void/cloudflare';\nexport const state = Symbol.for('void.authState.v1');\nexport { db, type KVNamespace };\n",
        '.void/db.d.ts': "export type { DrizzleD1Database } from 'void/_db';\n",
      },
    );
    const warning =
      "'void/_db' is internal to Void, and an upgrade can change it without notice. Import from 'void/db' instead.";
    expect(reports).toEqual([
      `src/template.ts: ${warning}`,
      `src/types.ts: ${warning}`,
      `src/wrong.ts: ${warning}`,
      `src/wrong.ts: ${warning}`,
      `src/wrong.ts: ${warning}`,
    ]);
  });
});
