import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vite-plus/test';
import { drizzleSnapshotProblem } from '../../scripts/drizzle-snapshot.ts';

const temporaryDirectories: Array<string> = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await rm(directory, { force: true, recursive: true });
    }),
  );
});

async function metaDirectory(files: Array<string>) {
  const directory = await mkdtemp(join(tmpdir(), 'void-drizzle-meta-'));
  temporaryDirectories.push(directory);
  await Promise.all(
    files.map(async (file) => {
      await writeFile(join(directory, file), '{}');
    }),
  );
  return directory;
}

it('keeps a single drizzle snapshot named snapshot.json', () => {
  // A failure here prints how to fix the folder; generate migrations with `db:generate`.
  expect(drizzleSnapshotProblem(resolve(import.meta.dirname, '../../drizzle/meta'))).toBe(
    undefined,
  );
});

it('explains how to fix a stray numbered snapshot', async () => {
  const problem = drizzleSnapshotProblem(
    await metaDirectory(['_journal.json', '0072_snapshot.json', 'snapshot.json']),
  );
  expect(problem).toContain('has 0072_snapshot.json, snapshot.json');
  expect(problem).toMatch(/`mv \S*0072_snapshot\.json \S*snapshot\.json`/);
  expect(problem).toContain('vp run --filter @voidcloud/api db:generate');
});

it('reports a missing snapshot', async () => {
  expect(drizzleSnapshotProblem(await metaDirectory(['_journal.json']))).toContain(
    'has no snapshot. Restore snapshot.json from git',
  );
});
