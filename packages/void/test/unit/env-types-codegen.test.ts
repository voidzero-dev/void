import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { describe, it, expect } from 'vite-plus/test';
import { generateEnvTypes, findEnvFile } from '../../src/codegen/env-types.ts';

async function withTempProject(setup: (root: string) => Promise<void> | void): Promise<{
  root: string;
  outDir: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'void-env-codegen-'));
  await setup(root);
  const outDir = join(root, '.void');
  await mkdir(outDir, { recursive: true });
  return {
    root,
    outDir,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

describe('findEnvFile', () => {
  it('returns null when no env file exists', async () => {
    const { root, cleanup } = await withTempProject(() => {});
    try {
      expect(findEnvFile(root)).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it('finds env.ts at project root', async () => {
    const { root, cleanup } = await withTempProject(async (r) => {
      await writeFile(join(r, 'env.ts'), 'export default {};');
    });
    try {
      expect(findEnvFile(root)).toBe(toSlash(join(root, 'env.ts')));
    } finally {
      await cleanup();
    }
  });

  it('prefers env.ts over env.js', async () => {
    const { root, cleanup } = await withTempProject(async (r) => {
      await writeFile(join(r, 'env.ts'), '');
      await writeFile(join(r, 'env.js'), '');
    });
    try {
      expect(findEnvFile(root)).toBe(toSlash(join(root, 'env.ts')));
    } finally {
      await cleanup();
    }
  });

  it('discovers env.ts inside src/ when no root-level file exists', async () => {
    const { root, cleanup } = await withTempProject(async (r) => {
      await mkdir(join(r, 'src'), { recursive: true });
      await writeFile(join(r, 'src', 'env.ts'), 'export default {};');
    });
    try {
      expect(findEnvFile(root)).toBe(toSlash(join(root, 'src', 'env.ts')));
    } finally {
      await cleanup();
    }
  });

  it('prefers root-level env.ts over src/env.ts', async () => {
    const { root, cleanup } = await withTempProject(async (r) => {
      await writeFile(join(r, 'env.ts'), '');
      await mkdir(join(r, 'src'), { recursive: true });
      await writeFile(join(r, 'src', 'env.ts'), '');
    });
    try {
      expect(findEnvFile(root)).toBe(toSlash(join(root, 'env.ts')));
    } finally {
      await cleanup();
    }
  });
});

describe('generateEnvTypes', () => {
  it('emits a module that augments void/env and void/handler', async () => {
    const { root, outDir, cleanup } = await withTempProject(async (r) => {
      await writeFile(join(r, 'env.ts'), 'export default {};');
    });
    try {
      const { dts } = generateEnvTypes(join(root, 'env.ts'), outDir);
      expect(dts).toContain('export {}');
      expect(dts).toContain('declare module "void/env"');
      expect(dts).toContain('declare module "void/handler"');
      expect(dts).toContain('interface ValidatedEnv extends _VoidEnvShape');
      expect(dts).toContain('interface CloudBindings extends _VoidEnvShape');
      // Path is relative to outDir and keeps the source extension for NodeNext.
      expect(dts).toContain('typeof import("../env.ts")');
      // Resolves both `export default defineEnv(...)` and
      // `export const env = defineEnv(...)` source forms.
      expect(dts).toContain(
        'type _VoidEnvShape = _VoidEnvSchema extends { default: infer D } ? D : _VoidEnvSchema extends { env: infer E } ? E : {};',
      );
    } finally {
      await cleanup();
    }
  });
});
