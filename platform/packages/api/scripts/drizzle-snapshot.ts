/// <reference types="node" />
import { readdirSync } from 'node:fs';
import { relative } from 'node:path';

/** The only drizzle-kit snapshot kept in `drizzle/meta/`. */
export const DRIZZLE_SNAPSHOT_NAME = 'snapshot.json';

/**
 * drizzle-kit reads every `meta/` file that doesn't start with `_` as a snapshot and diffs
 * the schema against the last one in sort order. `snapshot.json` sorts after
 * `NNNN_snapshot.json`, so a stray numbered snapshot would make the next generate diff
 * against a stale schema and repeat the same changes.
 */
export function listDrizzleSnapshots(metaDir: string): Array<string> {
  return readdirSync(metaDir)
    .filter((name) => !name.startsWith('_'))
    .sort();
}

/** Describes how `meta/` differs from a single `snapshot.json`, with the fix. */
export function drizzleSnapshotProblem(metaDir: string): string | undefined {
  const snapshots = listDrizzleSnapshots(metaDir);
  const dir = relative(process.cwd(), metaDir) || '.';
  if (snapshots.length === 1 && snapshots[0] === DRIZZLE_SNAPSHOT_NAME) {
    return undefined;
  }
  const strays = snapshots.filter((name) => name !== DRIZZLE_SNAPSHOT_NAME);
  const found = snapshots.length === 0 ? 'no snapshot' : snapshots.join(', ');
  const newest = strays.filter((name) => /^\d+_snapshot\.json$/.test(name)).at(-1);
  const fix = newest
    ? `If a bare \`drizzle-kit generate\` wrote ${newest}, move it over the old snapshot ` +
      `(\`mv ${dir}/${newest} ${dir}/${DRIZZLE_SNAPSHOT_NAME}\`) and delete any other extra files.`
    : `Restore ${DRIZZLE_SNAPSHOT_NAME} from git and delete any other files that don't start with \`_\`.`;
  return (
    `${dir} must hold exactly one drizzle snapshot, named ${DRIZZLE_SNAPSHOT_NAME}, but has ${found}. ` +
    `${fix} Generate migrations with \`vp run --filter @voidcloud/api db:generate\`, ` +
    `which keeps the newest snapshot in ${DRIZZLE_SNAPSHOT_NAME}.`
  );
}
