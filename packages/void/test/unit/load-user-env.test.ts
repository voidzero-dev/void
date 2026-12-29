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
      ['PACKAGED', 'PACKAGED', 'FIRST', 'SECOND', 'FIRST', 'SECOND', 'FIRST', 'EDITED', 'EDITED'],
    ],
    // Bun itself runs the files again. Node without import hooks can't, so an edit doesn't show and a
    // second app that uses the file fails.
    [
      'Bun',
      ['--import', BUN_MODULE],
      [
        'PACKAGED',
        'PACKAGED',
        'FIRST',
        'SECOND',
        'FIRST',
        'SECOND',
        'no defineEnv',
        'FIRST',
        'FIRST',
      ],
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
const load = (file) =>
  loadAppEnvSchema(join(import.meta.dirname, file)).then(
    (schema) => Object.keys(schema).join(),
    (error) => (error.message.includes("didn't call defineEnv()") ? 'no defineEnv' : error.message),
  );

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
// This looks the same as a file that didn't run again, so the schema stays.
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
    ['Node.js', [], 'SHARED_EDITED'],
    // Bun itself reads the edited file. Node without import hooks doesn't.
    ['Bun', ['--import', BUN_MODULE], 'SHARED'],
  ])('reads a schema from CommonJS files on every load in %s', async (_name, args, sharedEdit) => {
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
// Node's import hooks don't see this one.
declare('seventh/schema.js', 'CREATE_REQUIRE');
write('seventh/env.mjs', "import { createRequire } from 'node:module';" +
  "export default createRequire(import.meta.url)('./schema.js');");

const apps = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'].map((app) => app + '/env.js');
apps.push('seventh/env.mjs');
const loaded = [];
for (const file of [...apps, ...apps, 'third/env.js']) {
  loaded.push(await load(file));
}
declare('first/env.js', 'EDITED');
declare('shared/schema.js', 'SHARED_EDITED');
declare('seventh/schema.js', 'CREATE_REQUIRE_EDITED');
for (const file of ['first/env.js', 'third/env.js', 'fourth/env.js', 'seventh/env.mjs', 'second/env.js']) {
  loaded.push(await load(file));
}
console.log(JSON.stringify(loaded));
`,
    );
    const { stdout, stderr } = await spawnAsync(process.execPath, [...args, script], {
      encoding: 'utf8',
    });
    expect(stderr).toBe('');
    const first = [
      'FIRST',
      'SECOND',
      'SHARED',
      'SHARED',
      'PACKAGED',
      'ES_MODULE',
      'CREATE_REQUIRE',
    ];
    const edited = ['EDITED', sharedEdit, sharedEdit, 'CREATE_REQUIRE_EDITED', 'SECOND'];
    expect(JSON.parse(stdout)).toEqual([...first, ...first, 'SHARED', ...edited]);
  });

  it("fails instead of using another app's schema", async () => {
    const root = await createTempProject();
    const source = (file: string) =>
      JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../src', file)).href);
    const script = join(root, 'load.mjs');
    await writeFile(
      script,
      `import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAppEnvSchema } from ${source('host/load-user-env.ts')};

const load = (name, text) => {
  const file = join(import.meta.dirname, name);
  writeFileSync(file, text);
  return loadAppEnvSchema(file).then(
    (schema) => schema && Object.keys(schema).join(),
    (error) => error.message.replace(file, name),
  );
};
const declare = (keys) => 'import { defineEnv, string } from ' +
  JSON.stringify(${source('runtime/env/public.ts')}) + '; defineEnv({' + keys + '});';
console.log(JSON.stringify([
  await load('without.ts', ''),
  await load('first.ts', declare('FIRST: string()')),
  await load('without.ts', ''),
  await load('empty.ts', declare('')),
  await load('without.ts', declare('')),
]));
`,
    );
    const { stdout } = await spawnAsync(process.execPath, [script], { encoding: 'utf8' });
    expect(JSON.parse(stdout)).toEqual([
      null,
      'FIRST',
      "env: 'without.ts' didn't call defineEnv(), and another app in this process did. Call defineEnv() in this file itself. If the app has no variables, call defineEnv({}).",
      '',
      '',
    ]);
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
