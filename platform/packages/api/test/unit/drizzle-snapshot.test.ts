import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { drizzleSnapshotProblem } from '../../scripts/drizzle-snapshot.ts';

const temporaryDirectories: Array<string> = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

function metaDirectory(files: Array<string>) {
  const directory = mkdtempSync(join(tmpdir(), 'void-drizzle-meta-'));
  temporaryDirectories.push(directory);
  for (const file of files) {
    writeFileSync(join(directory, file), '{}');
  }
  return directory;
}

it('keeps a single drizzle snapshot named snapshot.json', () => {
  // A failure here prints how to fix the folder; generate migrations with `db:generate`.
  expect(drizzleSnapshotProblem(resolve(import.meta.dirname, '../../drizzle/meta'))).toBe(
    undefined,
  );
});

it('explains how to fix a stray numbered snapshot', () => {
  const problem = drizzleSnapshotProblem(
    metaDirectory(['_journal.json', '0072_snapshot.json', 'snapshot.json']),
  );
  expect(problem).toContain('has 0072_snapshot.json, snapshot.json');
  expect(problem).toMatch(/`mv \S*0072_snapshot\.json \S*snapshot\.json`/);
  expect(problem).toContain('vp run --filter @voidcloud/api db:generate');
});

it('reports a missing snapshot', () => {
  expect(drizzleSnapshotProblem(metaDirectory(['_journal.json']))).toContain(
    'has no snapshot. Restore snapshot.json from git',
  );
});
