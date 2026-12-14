import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { expect, it } from 'vite-plus/test';

const platformRoot = resolve(import.meta.dirname, '../../..');
// Only the table definitions may name them, until the release that drops both tables.
const definitions = new Set(['api/src/schema.ts', 'api/src/security/schema.ts']);
const legacyTable =
  /\b(projectAccessEvents|securityProjectEvents|project_access_events|security_project_events)\b/;

function sourceFiles(directory: string): Array<string> {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', 'dist', 'test', 'drizzle'].includes(entry.name)
        ? []
        : sourceFiles(path);
    }
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

it('writes to the project audit log only through project_audit_events', () => {
  const offenders = sourceFiles(platformRoot)
    .map((path) => relative(platformRoot, path).replaceAll('\\', '/'))
    .filter(
      (path) =>
        !definitions.has(path) &&
        legacyTable.test(readFileSync(resolve(platformRoot, path), 'utf8')),
    );
  expect(offenders).toEqual([]);
});
