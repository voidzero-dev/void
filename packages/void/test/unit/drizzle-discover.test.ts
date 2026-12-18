import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import { discoverSchema, schemaSpecifier } from '../../src/drizzle/discover.ts';

describe('discoverSchema', () => {
  let root: string;

  beforeEach(async () => {
    root = join(tmpdir(), `void-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('finds db/schema.ts', async () => {
    await mkdir(join(root, 'db'), { recursive: true });
    await writeFile(join(root, 'db/schema.ts'), 'export const users = {};');
    const result = discoverSchema(root);
    expect(result).toEqual({ type: 'file', path: toSlash(join(root, 'db/schema.ts')) });
  });

  it('finds db/schema/ directory', async () => {
    await mkdir(join(root, 'db/schema'), { recursive: true });
    await writeFile(join(root, 'db/schema/users.ts'), 'export const users = {};');
    await writeFile(join(root, 'db/schema/posts.ts'), 'export const posts = {};');
    const result = discoverSchema(root);
    expect(result).toEqual({
      type: 'directory',
      path: toSlash(join(root, 'db/schema')),
    });
  });

  it('prefers db/schema.ts over db/schema/ directory', async () => {
    await mkdir(join(root, 'db/schema'), { recursive: true });
    await writeFile(join(root, 'db/schema.ts'), 'export const users = {};');
    await writeFile(join(root, 'db/schema/users.ts'), 'export const users = {};');
    const result = discoverSchema(root);
    expect(result).toEqual({ type: 'file', path: toSlash(join(root, 'db/schema.ts')) });
  });

  it('returns null when no schema found', () => {
    const result = discoverSchema(root);
    expect(result).toBeNull();
  });

  it('finds schema under configured sourceDir', async () => {
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    await mkdir(join(root, 'src', 'db'), { recursive: true });
    await writeFile(join(root, 'src', 'db', 'schema.ts'), 'export const users = {};');

    const result = discoverSchema(root);
    expect(result).toEqual({ type: 'file', path: toSlash(join(root, 'src', 'db', 'schema.ts')) });
    expect(schemaSpecifier(result!, root)).toBe('./src/db/schema.ts');
  });

  it('ignores root schema when sourceDir is configured', async () => {
    await writeFile(join(root, 'void.json'), JSON.stringify({ sourceDir: 'src' }));
    await mkdir(join(root, 'db'), { recursive: true });
    await writeFile(join(root, 'db', 'schema.ts'), 'export const rootSchema = {};');

    expect(discoverSchema(root)).toBeNull();
  });
});
