import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { findVoidAuthConfig } from '../../src/auth/config.ts';

const roots: Array<string> = [];
async function rootWithAuth(source: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-auth-source-'));
  roots.push(root);
  await writeFile(join(root, 'auth.ts'), source);
  return root;
}

describe('auth config discovery', () => {
  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map(async (root) => {
        await rm(root, { recursive: true, force: true });
      }),
    );
  });

  it('finds a real void/auth import', async () => {
    const root = await rootWithAuth(
      "import { betterAuth } from 'void/auth';\nexport default betterAuth;",
    );
    expect(findVoidAuthConfig(root)).toBe(toSlash(join(root, 'auth.ts')));
  });

  it('returns a void/auth file with a syntax error for the loader to report', async () => {
    const root = await rootWithAuth(
      "import { defineAuth } from 'void/auth';\nexport default defineAuth(({ defaults }) => ({\n  ...defaults,\n});",
    );
    expect(findVoidAuthConfig(root)).toBe(toSlash(join(root, 'auth.ts')));
  });

  it('ignores void/auth text in comments and strings', async () => {
    const root = await rootWithAuth(
      "// import { betterAuth } from 'void/auth';\nconst example = 'from \\\"void/auth\\\"';",
    );
    expect(findVoidAuthConfig(root)).toBeNull();
  });

  it('ignores a malformed auth file that only mentions void/auth in a comment', async () => {
    const root = await rootWithAuth(
      "// Not a void/auth config.\nconst = 1;\nimport { betterAuth } from 'better-auth';",
    );
    expect(findVoidAuthConfig(root)).toBeNull();
  });
});
