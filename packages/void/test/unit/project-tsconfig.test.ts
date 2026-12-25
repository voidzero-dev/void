import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import {
  ensureProjectTsconfig,
  syncAuthTypesInProjectTsconfig,
} from '../../src/codegen/project-tsconfig.ts';

describe('ensureProjectTsconfig', () => {
  let root: string;

  beforeEach(async () => {
    root = join(
      tmpdir(),
      `void-tsconfig-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await mkdir(join(root, '.void'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function readTsconfig() {
    return JSON.parse(await readFile(join(root, '.void', 'tsconfig.json'), 'utf8')) as {
      files: Array<string>;
      compilerOptions: { paths: Record<string, Array<string>> };
    };
  }

  it('uses sourceDir conventions for route, queue, and schema paths', async () => {
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    await mkdir(join(root, 'src', 'routes'), { recursive: true });
    await mkdir(join(root, 'src', 'queues'), { recursive: true });
    await mkdir(join(root, 'src', 'db'), { recursive: true });
    await writeFile(join(root, 'src', 'db', 'schema.ts'), 'export const users = {};');

    ensureProjectTsconfig(root, undefined, true, true);
    const tsconfig = await readTsconfig();

    expect(tsconfig.files).toEqual(
      expect.arrayContaining(['routes.d.ts', 'queues.d.ts', 'db.d.ts']),
    );
    expect(tsconfig.compilerOptions.paths['@schema']).toEqual(['../src/db/schema.ts']);
    expect(tsconfig.compilerOptions.paths['@schema/*']).toEqual(['../src/db/schema/*']);
  });

  it('excludes routes.d.ts when no routes/ directory', async () => {
    ensureProjectTsconfig(root);
    const tsconfig = await readTsconfig();
    expect(tsconfig.files).not.toContain('routes.d.ts');
  });

  it('includes routes.d.ts when hasRouteTypes is explicitly true', async () => {
    ensureProjectTsconfig(root, true);
    const tsconfig = await readTsconfig();
    expect(tsconfig.files).toContain('routes.d.ts');
    expect(tsconfig.compilerOptions.paths['void/routes']).toEqual(['./routes.d.ts']);
  });

  it('excludes md.d.ts when file does not exist', async () => {
    ensureProjectTsconfig(root);
    const tsconfig = await readTsconfig();
    expect(tsconfig.files).not.toContain('md.d.ts');
    expect(tsconfig.compilerOptions?.paths?.['@void/md/pages']).toBeUndefined();
  });

  it('does not rewrite tsconfig.json when generated content is unchanged', async () => {
    const tsconfigPath = join(root, '.void', 'tsconfig.json');
    const oldTime = new Date('2024-01-01T00:00:00.000Z');

    ensureProjectTsconfig(root);
    await utimes(tsconfigPath, oldTime, oldTime);

    ensureProjectTsconfig(root);
    expect((await stat(tsconfigPath)).mtimeMs).toBe(oldTime.getTime());

    await mkdir(join(root, 'routes'), { recursive: true });
    ensureProjectTsconfig(root);
    expect((await stat(tsconfigPath)).mtimeMs).not.toBe(oldTime.getTime());
  });

  it('lists auth.d.ts only when the generated file already exists', async () => {
    await writeFile(
      join(root, 'auth.ts'),
      'import { defineAuth } from "void/auth";\nexport default defineAuth({});\n',
    );
    ensureProjectTsconfig(root);
    expect((await readTsconfig()).files).not.toContain('auth.d.ts');

    await writeFile(join(root, '.void', 'auth.d.ts'), 'export {};\n');
    ensureProjectTsconfig(root);
    expect((await readTsconfig()).files).toContain('auth.d.ts');

    await rm(join(root, '.void', 'auth.d.ts'));
    ensureProjectTsconfig(root);
    expect((await readTsconfig()).files).not.toContain('auth.d.ts');
  });

  it('maps @auth-schema only while the generated auth schema exists', async () => {
    const authSchema = join(root, '.void', 'better-auth-schema.ts');
    ensureProjectTsconfig(root);
    expect((await readTsconfig()).compilerOptions?.paths?.['@auth-schema']).toBeUndefined();

    await writeFile(authSchema, 'export const userTable = {};\n');
    ensureProjectTsconfig(root);
    expect((await readTsconfig()).compilerOptions.paths['@auth-schema']).toEqual([
      './better-auth-schema.ts',
    ]);

    await rm(authSchema);
    ensureProjectTsconfig(root);
    expect((await readTsconfig()).compilerOptions?.paths?.['@auth-schema']).toBeUndefined();
  });

  it('adds @auth-schema to an existing tsconfig once the auth schema is written', async () => {
    ensureProjectTsconfig(root, true, true, false);
    await writeFile(join(root, '.void', 'better-auth-schema.ts'), 'export const userTable = {};\n');
    syncAuthTypesInProjectTsconfig(root);
    expect((await readTsconfig()).compilerOptions.paths).toEqual({
      'void/db': ['./db.d.ts'],
      'void/routes': ['./routes.d.ts'],
      '@auth-schema': ['./better-auth-schema.ts'],
    });
  });

  it('keeps existing declaration order when syncing auth files', async () => {
    await writeFile(join(root, '.void', 'auth.d.ts'), 'export {};\n');
    await writeFile(join(root, '.void', 'bindings.d.ts'), 'export {};\n');
    await writeFile(join(root, '.void', 'better-auth-schema.ts'), 'export const userTable = {};\n');
    ensureProjectTsconfig(root, false, true, false);
    const before = await readTsconfig();
    expect(before.files).toEqual(['db.d.ts', 'auth.d.ts', 'bindings.d.ts']);

    syncAuthTypesInProjectTsconfig(root);
    expect((await readTsconfig()).files).toEqual(before.files);
  });

  it('combines routes, queues, and md when all present', async () => {
    await mkdir(join(root, 'routes'), { recursive: true });
    await mkdir(join(root, 'queues'), { recursive: true });
    await writeFile(join(root, '.void', 'md.d.ts'), 'export default [];');

    ensureProjectTsconfig(root, undefined, true);
    const tsconfig = await readTsconfig();

    expect(tsconfig.files).toContain('routes.d.ts');
    expect(tsconfig.files).toContain('db.d.ts');
    expect(tsconfig.files).toContain('queues.d.ts');
    expect(tsconfig.files).toContain('md.d.ts');
    expect(tsconfig.compilerOptions.paths['void/routes']).toEqual(['./routes.d.ts']);
    expect(tsconfig.compilerOptions.paths['void/db']).toEqual(['./db.d.ts']);
    expect(tsconfig.compilerOptions.paths['void/queues']).toEqual(['./queues.d.ts']);
    expect(tsconfig.compilerOptions.paths['@void/md/pages']).toEqual(['./md.d.ts']);
  });
});
