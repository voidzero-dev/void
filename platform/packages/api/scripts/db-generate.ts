/// <reference types="node" />
// Runs `drizzle-kit generate` and keeps only the newest schema snapshot, as
// `drizzle/meta/snapshot.json`. Arguments pass through, e.g. `--name add_flags` or `--custom`.
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { DRIZZLE_SNAPSHOT_NAME, drizzleSnapshotProblem } from './drizzle-snapshot.ts';

const packageRoot = resolve(import.meta.dirname, '..');
const drizzleRoot = join(packageRoot, 'drizzle');
const metaDir = join(drizzleRoot, 'meta');
const journalPath = join(metaDir, '_journal.json');

const problem = drizzleSnapshotProblem(metaDir);
if (problem) {
  console.error(problem);
  process.exit(1);
}

const filesBefore = {
  root: new Set(readdirSync(drizzleRoot)),
  meta: new Set(readdirSync(metaDir)),
};
const journalBefore = readFileSync(journalPath);
const drizzleKit = join(dirname(createRequire(import.meta.url).resolve('drizzle-kit')), 'bin.cjs');

const child = spawn(process.execPath, [drizzleKit, 'generate', ...process.argv.slice(2)], {
  cwd: packageRoot,
  stdio: 'inherit',
});
// The terminal sends Ctrl-C to drizzle-kit's prompts too. Stay alive to undo a partial write.
const ignore = () => {};
const forward = () => child.kill('SIGTERM');
process.on('SIGINT', ignore);
process.on('SIGTERM', forward);
const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
  (resolvePromise, reject) => {
    child
      .on('error', reject)
      .on('exit', (exitCode, exitSignal) => resolvePromise({ code: exitCode, signal: exitSignal }));
  },
);
process.off('SIGINT', ignore);
process.off('SIGTERM', forward);

const newFiles = (dir: string, before: Set<string>) =>
  readdirSync(dir).filter((name) => !before.has(name));
const addedRoot = newFiles(drizzleRoot, filesBefore.root);
const addedMeta = newFiles(metaDir, filesBefore.meta);
const journalAfter = readFileSync(journalPath);
const entries = (contents: Buffer): Array<{ tag: string }> => {
  try {
    return (JSON.parse(contents.toString('utf8')) as { entries: Array<{ tag: string }> }).entries;
  } catch {
    return [];
  }
};

// drizzle-kit exits 0 after some errors, so check what it wrote as well as how it exited.
const unchanged =
  addedRoot.length === 0 && addedMeta.length === 0 && journalAfter.equals(journalBefore);
const added = entries(journalAfter).slice(entries(journalBefore).length);
const generated =
  added.length === 1 &&
  addedRoot.length === 1 &&
  addedRoot[0] === `${added[0].tag}.sql` &&
  addedMeta.length === 1 &&
  addedMeta[0] === `${added[0].tag.split('_')[0]}_snapshot.json`;

if (code !== 0 || !(unchanged || generated)) {
  for (const name of addedRoot) {
    rmSync(join(drizzleRoot, name), { force: true, recursive: true });
  }
  for (const name of addedMeta) {
    rmSync(join(metaDir, name), { force: true, recursive: true });
  }
  writeFileSync(journalPath, journalBefore);
  const reason = code !== 0 ? (signal ?? `exit ${code}`) : 'unexpected output';
  console.error(
    `drizzle-kit generate failed (${reason}); restored drizzle/ to its previous state.`,
  );
  process.exit(code || 1);
}

if (generated) {
  const snapshotPath = join(metaDir, DRIZZLE_SNAPSHOT_NAME);
  renameSync(join(metaDir, addedMeta[0]), snapshotPath);
  console.log(`Moved drizzle/meta/${addedMeta[0]} to drizzle/meta/${DRIZZLE_SNAPSHOT_NAME}.`);
  // drizzle-kit writes JSON.stringify output; format it so the diff shows only the schema change.
  const format = spawnSync('vp', ['fmt', snapshotPath], {
    shell: process.platform === 'win32',
    stdio: 'ignore',
  });
  if (format.status !== 0) {
    console.warn(`Run \`vp fmt ${snapshotPath}\` to format the snapshot.`);
  }
}
