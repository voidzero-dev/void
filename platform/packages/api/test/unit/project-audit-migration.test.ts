import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../drizzle');
const journal = JSON.parse(readFileSync(resolve(root, 'meta/_journal.json'), 'utf8')) as {
  entries: Array<{ idx: number; tag: string }>;
};
const migration = journal.entries.find((entry) => entry.tag.endsWith('_project_audit_events'))!;

it('carries an existing installation’s team history into project_audit_events', async () => {
  const db = new PGlite();
  try {
    for (const entry of journal.entries.filter((entry) => entry.idx < migration.idx)) {
      await db.exec(readFileSync(resolve(root, `${entry.tag}.sql`), 'utf8'));
    }
    await db.exec(`
      INSERT INTO users (id, provider_id, login) VALUES ('owner', '1', 'owner'), ('member', '2', 'member');
      INSERT INTO projects (id, user_id, slug) VALUES ('project', 'owner', 'shop');
      INSERT INTO project_access_events
        (id, project_id, actor_user_id, subject_user_id, invitation_email_snapshot, previous_role, new_role, action, created_at)
      VALUES
        ('pae_1', 'project', 'owner', 'member', 'member@example.com', NULL, 'reader', 'invited', '2026-01-01T00:00:00Z'),
        ('pae_2', 'project', 'owner', 'member', NULL, 'reader', 'admin', 'role_changed', '2026-01-02T00:00:00Z');
    `);

    await db.exec(readFileSync(resolve(root, `${migration.tag}.sql`), 'utf8'));

    const { rows } = await db.query(
      `SELECT id, project_id, project_slug, actor_kind, actor_user_id, actor_role, action, subject_user_id, details, created_at::text AS created_at
       FROM project_audit_events ORDER BY created_at`,
    );
    expect(rows).toEqual([
      {
        id: 'pae_1',
        project_id: 'project',
        project_slug: 'shop',
        actor_kind: 'user',
        actor_user_id: 'owner',
        actor_role: null,
        action: 'invited',
        subject_user_id: 'member',
        details: { invitationEmail: 'member@example.com', newRole: 'reader' },
        created_at: '2026-01-01 00:00:00',
      },
      {
        id: 'pae_2',
        project_id: 'project',
        project_slug: 'shop',
        actor_kind: 'user',
        actor_user_id: 'owner',
        actor_role: null,
        action: 'role_changed',
        subject_user_id: 'member',
        details: { previousRole: 'reader', newRole: 'admin' },
        created_at: '2026-01-02 00:00:00',
      },
    ]);
    // The previous runtime may still write the old table while the upgrade rolls out.
    expect((await db.query('SELECT count(*)::int AS n FROM project_access_events')).rows).toEqual([
      { n: 2 },
    ]);
  } finally {
    await db.close();
  }
});
