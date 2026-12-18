import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vite-plus/test';

const drizzleRoot = new URL('../../drizzle/', import.meta.url);

async function migration(tag: string): Promise<string> {
  return await readFile(fileURLToPath(new URL(`${tag}.sql`, drizzleRoot)), 'utf8');
}

it('starts new authentication settings at 7 days and keeps the lifetime existing rows stored', async () => {
  const journal = JSON.parse(
    await readFile(fileURLToPath(new URL('meta/_journal.json', drizzleRoot)), 'utf8'),
  ) as { entries: Array<{ idx: number; tag: string }> };
  const index = journal.entries.findIndex((entry) =>
    entry.tag.endsWith('_session_seven_day_default'),
  );
  expect(index).toBeGreaterThan(0);
  const db = new PGlite();
  try {
    for (const entry of journal.entries.slice(0, index)) {
      await db.exec(await migration(entry.tag));
    }
    // A row created before the upgrade took the old 30-day column default.
    await db.exec(`INSERT INTO platform_auth_settings (admission) VALUES ('{"mode":"public"}')`);
    await db.exec(await migration(journal.entries[index].tag));
    const stored = await db.query('SELECT session_seconds FROM platform_auth_settings');
    expect(stored.rows).toEqual([{ session_seconds: 2_592_000 }]);

    await db.exec('DELETE FROM platform_auth_settings');
    await db.exec(`INSERT INTO platform_auth_settings (admission) VALUES ('{"mode":"public"}')`);
    const created = await db.query('SELECT session_seconds FROM platform_auth_settings');
    expect(created.rows).toEqual([{ session_seconds: 604_800 }]);
  } finally {
    await db.close();
  }
});
