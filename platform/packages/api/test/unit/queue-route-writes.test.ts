import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { expect, it } from 'vite-plus/test';

const sourceRoot = resolve(import.meta.dirname, '../../src');
// A progress label, not a routing key.
const labels = new Set(['deploy/upload-worker.ts']);

async function sourceFiles(directory: string): Promise<Array<string>> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        return sourceFiles(path);
      }
      return /\.tsx?$/.test(entry.name) ? [path] : [];
    }),
  );
  return files.flat();
}

// The queue relay applies whatever limits a `queue:` entry carries, so an entry
// built by hand would run the project's queue consumer without its plan limits.
it('builds every queue routing key and entry in routing-records', async () => {
  const paths = (await sourceFiles(sourceRoot))
    .map((path) => relative(sourceRoot, path).replaceAll('\\', '/'))
    .filter((path) => path !== 'routing-records.ts' && !labels.has(path));
  const sources = await Promise.all(
    paths.map((path) => readFile(resolve(sourceRoot, path), 'utf8')),
  );
  const offenders = paths.filter((path, index) => {
    const source = sources[index];
    return (
      /[`'"]queue:(\$\{|['"])/.test(source) || /JSON\.stringify\(\{[^}]*\bqueueName\b/.test(source)
    );
  });
  expect(offenders).toEqual([]);
});
