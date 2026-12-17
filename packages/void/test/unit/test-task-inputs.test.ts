import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  integrationTestDirs,
  listIntegrationTestFiles,
} from '../../../../test/integration-files.ts';
import { globLiteral, otherTestFileExclusions } from '../../../../test/test-task-inputs.ts';

describe('globLiteral', () => {
  it('escapes the characters that are special in Vite Task globs', () => {
    expect(globLiteral('routes/[id]/a{b,c}$(x)*?:<y>.test.ts')).toBe(
      String.raw`routes/\[id\]/a\{b\,c\}\$\(x\)\*\?\:\<y\>.test.ts`,
    );
  });

  it('leaves other characters alone, since escaping them is an error', () => {
    const path = "a b!#%&'+-.;=@^_~é日.test.ts";
    expect(globLiteral(path)).toBe(path);
  });

  it('has no glob for a path with a backslash', () => {
    expect(globLiteral(String.raw`a\b.test.ts`)).toBeUndefined();
  });
});

describe('otherTestFileExclusions', () => {
  const exclude = otherTestFileExclusions([
    'pkg/test/unit/a.test.ts',
    'pkg/test/unit/route1.test.ts',
    'pkg/test/unit/route[1].test.ts',
    'pkg/test/unit/remote/b.test.ts',
    'pkg/test/integration/c.test.ts',
  ]);

  it('globs every directory without own files, including a parent of them', () => {
    expect(exclude(['pkg/test/unit/remote/b.test.ts'])).toEqual([
      '!pkg/test/unit/*.test.ts',
      '!pkg/test/integration/*.test.ts',
    ]);
  });

  it('names the other files of an own directory, escaped so they cannot match an own file', () => {
    expect(exclude(['pkg/test/unit/route1.test.ts'])).toEqual([
      '!pkg/test/unit/a.test.ts',
      String.raw`!pkg/test/unit/route\[1\].test.ts`,
      '!pkg/test/unit/remote/*.test.ts',
      '!pkg/test/integration/*.test.ts',
    ]);
  });

  it('keeps a file or directory without a glob as an input', () => {
    const excludeUnwritable = otherTestFileExclusions([
      'dir/a.test.ts',
      String.raw`dir/b\c.test.ts`,
      String.raw`back\slash/d.test.ts`,
    ]);
    expect(excludeUnwritable(['dir/a.test.ts'])).toEqual([]);
  });
});

describe('listIntegrationTestFiles', () => {
  const roots: Array<string> = [];
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  async function workspace(): Promise<{ root: string; tests: string; outside: string }> {
    const root = await mkdtemp(join(tmpdir(), 'void-integration-files-'));
    roots.push(root);
    await Promise.all(
      integrationTestDirs.map(async (dir) => {
        await mkdir(join(root, dir), { recursive: true });
      }),
    );
    const tests = join(root, 'packages/void/test/integration');
    const outside = join(root, 'outside');
    await Promise.all(
      [
        join(tests, 'a.test.ts'),
        join(tests, 'helper.ts'),
        join(tests, 'nested/b.test.ts'),
        join(outside, 'linked/c.test.ts'),
        join(outside, 'd.test.ts'),
      ].map(async (file) => {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, '');
      }),
    );
    return { root, tests, outside };
  }

  it('lists test files in nested and linked directories', async () => {
    const { root, tests, outside } = await workspace();
    await symlink(
      join(outside, 'linked'),
      join(tests, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect([...listIntegrationTestFiles(root)].sort()).toEqual([
      'packages/void/test/integration/a.test.ts',
      'packages/void/test/integration/linked/c.test.ts',
      'packages/void/test/integration/nested/b.test.ts',
    ]);
  });

  it.skipIf(process.platform === 'win32')('lists a linked test file', async () => {
    const { root, tests, outside } = await workspace();
    await symlink(join(outside, 'd.test.ts'), join(tests, 'd.test.ts'));
    expect([...listIntegrationTestFiles(root)].sort()).toEqual([
      'packages/void/test/integration/a.test.ts',
      'packages/void/test/integration/d.test.ts',
      'packages/void/test/integration/nested/b.test.ts',
    ]);
  });
});
