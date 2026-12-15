import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { expect, it } from 'vite-plus/test';

const sourceRoot = resolve(import.meta.dirname, '../../src');
// A progress label, not a routing key.
const labels = new Set(['deploy/upload-worker.ts']);

function sourceFiles(directory: string): Array<string> {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(path);
    }
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

// The queue relay applies whatever limits a `queue:` entry carries, so an entry
// built by hand would run the project's queue consumer without its plan limits.
it('builds every queue routing key and entry in routing-records', () => {
  const offenders = sourceFiles(sourceRoot)
    .map((path) => relative(sourceRoot, path).replaceAll('\\', '/'))
    .filter((path) => path !== 'routing-records.ts' && !labels.has(path))
    .filter((path) => {
      const source = readFileSync(resolve(sourceRoot, path), 'utf8');
      return (
        /[`'"]queue:(\$\{|['"])/.test(source) ||
        /JSON\.stringify\(\{[^}]*\bqueueName\b/.test(source)
      );
    });
  expect(offenders).toEqual([]);
});
