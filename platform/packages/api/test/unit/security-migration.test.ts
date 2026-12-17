import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { platformDatabaseSchemaDigest } from '@void/platform/installer';
import { SECURITY_MODES } from '@void/platform/security-policy';
import { expect, it } from 'vite-plus/test';
import { SecurityPolicyUnreadableError } from '../../src/security/errors.ts';
import { SECURITY_POLICY_MODES } from '../../src/security/schema.ts';

const root = resolve(import.meta.dirname, '../../drizzle');
const MIGRATION = '0065_security_audits';

type JournalEntry = { idx: number; tag: string };

async function readMigration(tag: string): Promise<string> {
  return readFile(resolve(root, `${tag}.sql`), 'utf8');
}

// An old runtime keeps working: 0065 only adds tables and leaves every existing column as it was.
it('applies 0065 on top of 0064 without touching existing columns', async () => {
  const journal = (
    JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<JournalEntry>;
    }
  ).entries;
  expect(journal.find((entry) => entry.idx === 65)?.tag).toBe(MIGRATION);
  const db = new PGlite();
  try {
    for (const entry of journal) {
      if (entry.idx >= 65) {
        break;
      }
      await db.exec(await readMigration(entry.tag));
    }
    const catalog = async () =>
      (
        await db.query<{ table_name: string }>(
          "SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name, ordinal_position",
        )
      ).rows;
    const before = await catalog();
    const oldTables = new Set(before.map((row) => row.table_name));
    await db.exec(await readMigration(MIGRATION));
    const after = await catalog();
    expect(after.filter((row) => oldTables.has(row.table_name))).toEqual(before);
    expect(after.some((row) => row.table_name === 'security_scans')).toBe(true);

    // One running scan per project.
    await db.exec(
      `INSERT INTO users (id, provider_id, login) VALUES ('owner', '1', 'owner');
       INSERT INTO projects (id, user_id, slug) VALUES ('kept', 'owner', 'kept');
       INSERT INTO security_scans (id, project_id, deployment_id, status, trigger, lease_until)
         VALUES ('ss_run', 'kept', 'dpl_1', 'running', 'deploy', now());`,
    );
    await expect(
      db.exec(
        "INSERT INTO security_scans (id, project_id, deployment_id, status, trigger, lease_until) VALUES ('ss_run2', 'kept', 'dpl_3', 'running', 'gate', now())",
      ),
    ).rejects.toMatchObject({ code: '23505' });
  } finally {
    await db.close();
  }
}, 30_000);

// 0070 only widens the CHECK on `policy_mode_at_enqueue`: rows the older runtime writes still pass.
it('applies 0070 so a scan can record Selected projects only, and keeps the upgrade path from 1.14.0', async () => {
  const journal = (
    JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
      entries: Array<JournalEntry & { when: number }>;
    }
  ).entries;
  expect(journal.find((entry) => entry.idx === 70)?.tag).toBe('0070_security_selected_mode');
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8')) as {
    lineage: string;
    rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
  };
  const released = journal.filter((entry) => entry.idx <= 68);
  expect(compatibility.rollbackSafeFrom).toContainEqual({
    platformVersion: '1.14.0',
    schemaDigest: platformDatabaseSchemaDigest(
      compatibility.lineage,
      await Promise.all(
        released.map(async (entry) => ({
          index: entry.idx,
          tag: entry.tag,
          timestampMillis: entry.when,
          sha256: createHash('sha256')
            .update(await readMigration(entry.tag))
            .digest('hex'),
        })),
      ),
    ),
  });
  const db = new PGlite();
  try {
    for (const entry of journal) {
      if (entry.idx >= 70) {
        break;
      }
      await db.exec(await readMigration(entry.tag));
    }
    await db.exec(
      `INSERT INTO users (id, provider_id, login) VALUES ('owner', '1', 'owner');
       INSERT INTO projects (id, user_id, slug) VALUES ('kept', 'owner', 'kept');`,
    );
    const insert = (id: string, mode: string) =>
      db.exec(
        `INSERT INTO security_scans (id, project_id, deployment_id, status, trigger, policy_mode_at_enqueue) VALUES ('${id}', 'kept', 'dpl_${id}', 'queued', 'deploy', '${mode}')`,
      );
    await insert('before', 'all');
    await expect(insert('early', 'selected')).rejects.toMatchObject({ code: '23514' });
    await db.exec(await readMigration('0070_security_selected_mode'));
    await insert('selected', 'selected');
    for (const mode of ['disabled', 'public', 'all']) {
      await insert(mode, mode);
    }
    await expect(insert('unknown', 'some')).rejects.toMatchObject({ code: '23514' });
    expect(
      (await db.query<{ id: string }>('SELECT id FROM security_scans ORDER BY id')).rows.map(
        (row) => row.id,
      ),
    ).toEqual(['all', 'before', 'disabled', 'public', 'selected']);
  } finally {
    await db.close();
  }
}, 30_000);

it('stores every policy mode the shared package knows', () => {
  expect([...SECURITY_POLICY_MODES]).toEqual([...SECURITY_MODES]);
});

it('names every policy mode in the hint to save an unreadable policy again', () => {
  const { message } = new SecurityPolicyUnreadableError('unknown mode');
  expect(message).toContain(`<${SECURITY_MODES.join('|')}>`);
});
