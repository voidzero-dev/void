import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../drizzle');
const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
  entries: Array<{ idx: number; tag: string }>;
};

// Deleting a project, a report or a trimmed revision runs one DELETE per
// cascading foreign key. Without an index led by the key column, each one
// reads the whole child table.
it('indexes every cascading foreign key of the custom report tables', async () => {
  const db = new PGlite();
  try {
    for (const entry of journal.entries) {
      await db.exec(await readFile(resolve(root, `${entry.tag}.sql`), 'utf8'));
    }
    const { rows } = await db.query<{ relation: string; key: string; indexed: boolean }>(`
      SELECT c.conrelid::regclass::text AS relation, a.attname AS key,
        EXISTS (
          SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1]
        ) AS indexed
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confdeltype = 'c'
        AND c.conrelid::regclass::text LIKE 'custom_report%'
      ORDER BY relation, key`);
    expect(rows).toEqual([
      { relation: 'custom_report_owner_events', key: 'owner_id', indexed: true },
      { relation: 'custom_report_revisions', key: 'project_id', indexed: true },
      { relation: 'custom_report_revisions', key: 'report_id', indexed: true },
      { relation: 'custom_report_runs', key: 'project_id', indexed: true },
      { relation: 'custom_report_runs', key: 'report_id', indexed: true },
      { relation: 'custom_report_runs', key: 'revision_id', indexed: true },
      { relation: 'custom_reports', key: 'project_id', indexed: true },
    ]);
  } finally {
    await db.close();
  }
}, 30_000);
