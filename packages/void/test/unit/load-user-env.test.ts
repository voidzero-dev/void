import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { loadAppEnvSchema, loadUserEnvFile } from '../../src/host/load-user-env.ts';

/**
 * Coverage for the env.ts loader. The loader uses Node's native `import()`,
 * so only relative + bare-package imports resolve. tsconfig path aliases
 * are intentionally unsupported — they get detected and produce a friendly
 * error with a pointer to the offending specifier.
 */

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

  it('keeps the schema of an app that declares it in a file that env.ts imports', async () => {
    const root = await createTempProject();
    const envModule = pathToFileURL(
      join(import.meta.dirname, '../../src/runtime/env/public.ts'),
    ).href;
    const writeSchema = (file: string, key: string) =>
      writeFile(
        join(root, file),
        `import { defineEnv, string } from ${JSON.stringify(envModule)};\nexport const env = defineEnv({ ${key}: string() });\n`,
      );
    await writeSchema('schema.ts', 'FIRST');
    await writeFile(join(root, 'first.ts'), "export * from './schema.ts';\n");
    await writeSchema('second.ts', 'SECOND');
    const load = async (file: string) =>
      Object.keys((await loadAppEnvSchema(join(root, file))) ?? {});

    expect(await load('first.ts')).toEqual(['FIRST']);
    expect(await load('second.ts')).toEqual(['SECOND']);
    // A restarted dev server and each environment of a build load the file again.
    expect(await load('first.ts')).toEqual(['FIRST']);
    // Another app of the workspace that uses the same file. Node doesn't run the file again.
    await writeFile(join(root, 'same.ts'), "export * from './schema.ts';\n");
    await expect(load('same.ts')).rejects.toThrow(
      /same\.ts' doesn't call defineEnv\(\), .* call defineEnv\(\) in the env\.ts of each app/,
    );
    expect(await load('first.ts')).toEqual(['FIRST']);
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
