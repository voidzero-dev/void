import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { findVoidAuthConfig } from '../../src/auth/config.ts';

const roots: Array<string> = [];
function rootWithAuth(source: string): string {
  const root = mkdtempSync(join(tmpdir(), 'void-auth-source-'));
  roots.push(root);
  writeFileSync(join(root, 'auth.ts'), source);
  return root;
}

describe('auth config discovery', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('finds a real void/auth import', () => {
    const root = rootWithAuth(
      "import { betterAuth } from 'void/auth';\nexport default betterAuth;",
    );
    expect(findVoidAuthConfig(root)).toBe(toSlash(join(root, 'auth.ts')));
  });

  it('returns a void/auth file with a syntax error for the loader to report', () => {
    const root = rootWithAuth(
      "import { defineAuth } from 'void/auth';\nexport default defineAuth(({ defaults }) => ({\n  ...defaults,\n});",
    );
    expect(findVoidAuthConfig(root)).toBe(toSlash(join(root, 'auth.ts')));
  });

  it('ignores void/auth text in comments and strings', () => {
    const root = rootWithAuth(
      "// import { betterAuth } from 'void/auth';\nconst example = 'from \\\"void/auth\\\"';",
    );
    expect(findVoidAuthConfig(root)).toBeNull();
  });

  it('ignores a malformed auth file that only mentions void/auth in a comment', () => {
    const root = rootWithAuth(
      "// Not a void/auth config.\nconst = 1;\nimport { betterAuth } from 'better-auth';",
    );
    expect(findVoidAuthConfig(root)).toBeNull();
  });
});
