import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../drizzle');
const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
  entries: Array<{ idx: number; tag: string }>;
};
const migration = journal.entries.find((entry) => entry.tag.endsWith('_project_audit_events_seq'))!;

it('numbers an existing installation’s audit events and the previous runtime’s new ones', async () => {
  const db = new PGlite();
  try {
    for (const entry of journal.entries) {
      if (entry.idx >= migration.idx) {
        break;
      }
      await db.exec(await readFile(resolve(root, `${entry.tag}.sql`), 'utf8'));
    }
    const insert = (id: string) =>
      db.exec(`
        INSERT INTO project_audit_events (id, project_id, project_slug, actor_kind, action, created_at)
        VALUES ('${id}', 'project', 'shop', 'system', 'secret_set', '2026-01-01T00:00:00Z')`);
    await insert('pau_z');
    await insert('pau_a');

    await db.exec(await readFile(resolve(root, `${migration.tag}.sql`), 'utf8'));
    await insert('pau_m');

    const { rows } = await db.query('SELECT id FROM project_audit_events ORDER BY created_at, seq');
    expect(rows).toEqual([{ id: 'pau_z' }, { id: 'pau_a' }, { id: 'pau_m' }]);
  } finally {
    await db.close();
  }
}, 30_000);
