import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { loadUserEnvFile } from '../../src/host/load-user-env.ts';

/**
 * Coverage for the env.ts loader. The loader uses Node's native `import()`,
 * so only relative + bare-package imports resolve. tsconfig path aliases
 * are intentionally unsupported — they get detected and produce a friendly
 * error with a pointer to the offending specifier.
 */

/** Bun's `node:module` has no `registerHooks`. Importing that name fails before any code runs. */
const BUN_MODULE = `data:text/javascript,${encodeURIComponent(`
import nodeModule from 'node:module';
const { registerHooks, ...rest } = nodeModule;
const url = 'data:text/javascript,' + encodeURIComponent(
  'const { registerHooks, ...rest } = process.getBuiltinModule("node:module");' +
  'export default rest; export const { createRequire } = rest;'
);
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'node:module' ? { url, shortCircuit: true } : next(specifier, context),
});
`)}`;

const roots: Array<string> = [];

async function createTempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-load-user-env-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0, roots.length).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('loadUserEnvFile', () => {
  it('loads env.ts with relative imports', async () => {
    const root = await createTempProject();
    const sentinel = join(root, 'sentinel.txt');
    await writeFile(join(root, 'helper.ts'), 'export const APP = "relative-ok";\n');
    await writeFile(
      join(root, 'env.ts'),
      'import { writeFileSync } from "node:fs";\n' +
        'import { APP } from "./helper.ts";\n' +
        `writeFileSync(${JSON.stringify(sentinel)}, APP);\n`,
    );

    await loadUserEnvFile(join(root, 'env.ts'));

    expect(await pathExists(sentinel)).toBe(true);
    expect(await readFile(sentinel, 'utf8')).toBe('relative-ok');
  });

  it('re-evaluates the file on repeat loads so HMR picks up edits', async () => {
    const root = await createTempProject();
    const sentinel = join(root, 'sentinel.txt');
    const envPath = join(root, 'env.ts');

    await writeFile(
      envPath,
      'import { writeFileSync } from "node:fs";\n' +
        `writeFileSync(${JSON.stringify(sentinel)}, "first");\n`,
    );
    await loadUserEnvFile(envPath);
    expect(await readFile(sentinel, 'utf8')).toBe('first');

    await writeFile(
      envPath,
      'import { writeFileSync } from "node:fs";\n' +
        `writeFileSync(${JSON.stringify(sentinel)}, "second");\n`,
    );
    await loadUserEnvFile(envPath);
    expect(await readFile(sentinel, 'utf8')).toBe('second');
  });

  // In its own process, because Vitest loads these files itself and an app's Vite config doesn't.
  it.each([
    [
      'Node.js',
      [],
      ['PACKAGED', 'PACKAGED', 'FIRST', 'SECOND', 'FIRST', 'SECOND', 'FIRST', 'EDITED', ''],
    ],
    // A file that env.ts imports runs once there. Its first schema stays, or the last one of any file.
    [
      'Bun',
      ['--import', BUN_MODULE],
      ['PACKAGED', 'PACKAGED', 'FIRST', 'SECOND', 'FIRST', 'SECOND', 'SECOND', 'FIRST', 'FIRST'],
    ],
  ])(
    'reads a schema from a file that env.ts imports on every load in %s',
    async (_name, args, expected) => {
      const root = await createTempProject();
      const source = (file: string) =>
        JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src', file)).href);
      const script = join(root, 'load.ts');
      await writeFile(
        script,
        `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAppEnvSchema } from ${source('host/load-user-env.ts')};

const write = (file, text) => writeFileSync(join(import.meta.dirname, file), text);
const declare = (file, key) =>
  write(file, 'import { defineEnv, string } from ${source('runtime/env/public.ts')};' +
    'export const env = defineEnv({ ' + key + ': string() });');
const load = async (file) =>
  Object.keys((await loadAppEnvSchema(join(import.meta.dirname, file))) ?? {}).join();

// The Vite config can use the package first. Node runs no TypeScript in node_modules.
const folder = join(import.meta.dirname, 'node_modules/shared-env');
mkdirSync(folder, { recursive: true });
write('node_modules/shared-env/package.json', '{ "type": "module", "exports": "./index.js" }');
declare('node_modules/shared-env/index.js', 'PACKAGED');
write('packaged.ts', "export * from 'shared-env';");
await import('shared-env');
const loaded = [await load('packaged.ts'), await load('packaged.ts')];

declare('schema.ts', 'FIRST');
write('first.ts', "export * from './schema.ts';");
declare('second.ts', 'SECOND');
// Another app of the workspace that uses the same file.
write('same.ts', "import './schema.ts';");
loaded.push(await load('first.ts'), await load('second.ts'));
// A restarted dev server and each environment of a build load the file again.
loaded.push(...(await Promise.all([load('first.ts'), load('second.ts'), load('same.ts')])));
declare('schema.ts', 'EDITED');
loaded.push(await load('first.ts'));
write('first.ts', '');
loaded.push(await load('first.ts'));
console.log(JSON.stringify(loaded));
`,
      );
      const { stdout, stderr } = await spawnAsync(process.execPath, [...args, script], {
        encoding: 'utf8',
      });
      expect(stderr).toBe('');
      expect(JSON.parse(stdout)).toEqual(expected);
    },
  );

  it.each([
    ['Node.js', []],
    ['Bun', ['--import', BUN_MODULE]],
  ])('reads a schema from CommonJS files on every load in %s', async (_name, args) => {
    const root = await createTempProject();
    const source = (file: string) =>
      JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src', file)).href);
    const publicEnv = JSON.stringify(join(import.meta.dirname, '../../src/runtime/env/public.ts'));
    const script = join(root, 'load.mjs');
    await writeFile(
      script,
      `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadAppEnvSchema } from ${source('host/load-user-env.ts')};

const write = (file, text) => {
  mkdirSync(dirname(join(import.meta.dirname, file)), { recursive: true });
  writeFileSync(join(import.meta.dirname, file), text);
};
const declare = (file, key) =>
  write(file, 'const { defineEnv, string } = require(' + ${JSON.stringify(publicEnv)} + ');' +
    'module.exports = defineEnv({ ' + key + ': string() });');
const load = async (file) =>
  Object.keys((await loadAppEnvSchema(join(import.meta.dirname, file))) ?? {}).join();

write('package.json', '{ "type": "commonjs" }');
declare('first/env.js', 'FIRST');
declare('second/env.js', 'SECOND');
declare('shared/schema.js', 'SHARED');
// Two apps, and a file for each that only passes the schema on.
write('third/env.js', "module.exports = require('../shared/schema.js');");
write('fourth/env.js', "module.exports = require('../shared/schema.js');");
write('node_modules/packaged/index.js', "module.exports = require('./schema.js');");
declare('node_modules/packaged/schema.js', 'PACKAGED');
write('fifth/env.js', "require('packaged');");
// Node never runs this one again.
write('shared/schema.mjs', "import { defineEnv, string } from " +
  JSON.stringify(${source('runtime/env/public.ts')}) + "; defineEnv({ ES_MODULE: string() });");
write('sixth/env.js', "require('../shared/schema.mjs');");

const apps = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
const loaded = [];
for (const app of [...apps, ...apps, 'third']) {
  loaded.push(await load(app + '/env.js'));
}
declare('first/env.js', 'EDITED');
declare('shared/schema.js', 'SHARED_EDITED');
for (const app of ['first', 'third', 'fourth', 'second']) {
  loaded.push(await load(app + '/env.js'));
}
console.log(JSON.stringify(loaded));
`,
    );
    const { stdout, stderr } = await spawnAsync(process.execPath, [...args, script], {
      encoding: 'utf8',
    });
    expect(stderr).toBe('');
    const first = ['FIRST', 'SECOND', 'SHARED', 'SHARED', 'PACKAGED', 'ES_MODULE'];
    const edited = ['EDITED', 'SHARED_EDITED', 'SHARED_EDITED', 'SECOND'];
    expect(JSON.parse(stdout)).toEqual([...first, ...first, 'SHARED', ...edited]);
  });

  it('wraps runtime failures with the source file path', async () => {
    const root = await createTempProject();
    const envPath = join(root, 'env.ts');
    await writeFile(envPath, 'throw new Error("boom from env.ts");\n');

    await expect(loadUserEnvFile(envPath)).rejects.toThrow(
      /Failed to load.*env\.ts.*boom from env\.ts/s,
    );
  });

  it('gives a targeted hint when env.ts imports through a tsconfig path alias', async () => {
    const root = await createTempProject();
    const envPath = join(root, 'env.ts');
    // `@/shared/env-keys` is the classic tsconfig-paths shape: starts with
    // `@` but has no scope segment, so it isn't a valid bare package.
    await writeFile(envPath, 'import { X } from "@/shared/env-keys";\nconsole.log(X);\n');

    await expect(loadUserEnvFile(envPath)).rejects.toThrow(
      /tsconfig path alias.*use a relative import/s,
    );
  });

  it('does not add the alias hint for a genuine missing bare package', async () => {
    const root = await createTempProject();
    const envPath = join(root, 'env.ts');
    // `@scope/name` is scoped-package-shaped — a missing module of this
    // form is a real dependency problem, not an alias, so we shouldn't
    // mislead the user with alias guidance.
    await writeFile(envPath, 'import "@definitely-not-installed/pkg";\n');

    await expect(loadUserEnvFile(envPath)).rejects.toThrow(/Failed to load.*env\.ts/s);
    await expect(loadUserEnvFile(envPath)).rejects.not.toThrow(/tsconfig path alias/);
  });
});
