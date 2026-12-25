import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { pathExists } from '../../../../test/path-exists.ts';

const roots: Array<string> = [];

type PrepareOutput = { written: Array<string>; removed: Array<string> };

async function runPrepare(root: string): Promise<PrepareOutput> {
  const stdout = await execFileAsync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'const { prepareProject } = await import(process.argv[1]); console.log(JSON.stringify(await prepareProject(process.argv[2])));',
      new URL('../../src/codegen/prepare.ts', import.meta.url).href,
      root,
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as PrepareOutput;
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('auth types prepare lifecycle', () => {
  it('maps @auth-schema after one prepare on a fresh auth project', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-auth-prepare-'));
    roots.push(root);
    await writeFile(join(root, 'tsconfig.json'), '{ "extends": "./.void/tsconfig.json" }');
    await writeFile(join(root, 'void.json'), JSON.stringify({ auth: { providers: ['email'] } }));

    const first = await runPrepare(root);
    expect(first.written).toContain('.void/better-auth-schema.ts');
    const tsconfig = JSON.parse(await readFile(join(root, '.void', 'tsconfig.json'), 'utf8')) as {
      compilerOptions: { paths: Record<string, Array<string>> };
    };
    expect(tsconfig.compilerOptions.paths['@auth-schema']).toEqual(['./better-auth-schema.ts']);

    const second = await runPrepare(root);
    expect(second.written).not.toContain('.void/tsconfig.json');
  }, 30_000);

  it('writes auth.d.ts and updates tsconfig after prepare; removes both when auth.ts is gone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-auth-prepare-'));
    roots.push(root);
    await writeFile(join(root, 'tsconfig.json'), '{ "extends": "./.void/tsconfig.json" }');
    await writeFile(
      join(root, 'auth.ts'),
      'import type { VoidAuthConfig } from "void/auth";\nexport default {} satisfies VoidAuthConfig;\n',
    );

    expect((await runPrepare(root)).written).toContain('.void/auth.d.ts');
    expect(await pathExists(join(root, '.void', 'auth.d.ts'))).toBe(true);
    const withAuth = JSON.parse(await readFile(join(root, '.void', 'tsconfig.json'), 'utf8')) as {
      files: Array<string>;
    };
    expect(withAuth.files).toContain('auth.d.ts');

    await rm(join(root, 'auth.ts'));
    expect((await runPrepare(root)).removed).toContain('.void/auth.d.ts');
    expect(await pathExists(join(root, '.void', 'auth.d.ts'))).toBe(false);
    const withoutAuth = JSON.parse(
      await readFile(join(root, '.void', 'tsconfig.json'), 'utf8'),
    ) as {
      files: Array<string>;
    };
    expect(withoutAuth.files).not.toContain('auth.d.ts');
  }, 30_000);
});
