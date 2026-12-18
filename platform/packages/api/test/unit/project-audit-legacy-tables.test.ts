import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { expect, it } from 'vite-plus/test';

const platformRoot = resolve(import.meta.dirname, '../../..');
// Only the table definitions may name them, until the release that drops both tables.
const definitions = new Set(['api/src/schema.ts', 'api/src/security/schema.ts']);
const legacyTable =
  /\b(projectAccessEvents|securityProjectEvents|project_access_events|security_project_events)\b/;

async function sourceFiles(directory: string): Promise<Array<string>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        return ['node_modules', 'dist', 'test', 'drizzle'].includes(entry.name)
          ? []
          : sourceFiles(path);
      }
      return /\.tsx?$/.test(entry.name) ? [path] : [];
    }),
  );
  return files.flat();
}

it('writes to the project audit log only through project_audit_events', async () => {
  const paths = (await sourceFiles(platformRoot)).map((path) =>
    relative(platformRoot, path).replaceAll('\\', '/'),
  );
  const sources = await Promise.all(
    paths.map((path) => readFile(resolve(platformRoot, path), 'utf8')),
  );
  const offenders = paths.filter(
    (path, index) => !definitions.has(path) && legacyTable.test(sources[index]),
  );
  expect(offenders).toEqual([]);
});
