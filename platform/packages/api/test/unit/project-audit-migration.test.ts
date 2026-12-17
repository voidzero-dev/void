import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { expect, it } from 'vite-plus/test';

const root = resolve(import.meta.dirname, '../../drizzle');
const journal = JSON.parse(readFileSync(resolve(root, 'meta/_journal.json'), 'utf8')) as {
  entries: Array<{ idx: number; tag: string }>;
};
const migration = journal.entries.find((entry) => entry.tag.endsWith('_project_audit_events'))!;

async function applyMigrations(db: PGlite, through: 'before' | 'including'): Promise<void> {
  for (const entry of journal.entries) {
    if (entry.idx < migration.idx || (through === 'including' && entry.idx === migration.idx)) {
      await db.exec(await readFile(resolve(root, `${entry.tag}.sql`), 'utf8'));
    }
  }
}

it('carries an existing installation’s team and security history into the project audit log', async () => {
  const db = new PGlite();
  try {
    await applyMigrations(db, 'before');
    await db.exec(`
      INSERT INTO users (id, provider_id, login) VALUES ('owner', '1', 'owner'), ('member', '2', 'member');
      INSERT INTO projects (id, user_id, slug) VALUES ('project', 'owner', 'shop');
      INSERT INTO project_access_events
        (id, project_id, actor_user_id, subject_user_id, invitation_email_snapshot, previous_role, new_role, action, created_at)
      VALUES
        ('pae_1', 'project', 'owner', 'member', 'member@example.com', NULL, 'reader', 'invited', '2026-01-01T00:00:00Z'),
        ('pae_2', 'project', 'owner', 'member', NULL, 'reader', 'admin', 'role_changed', '2026-01-02T00:00:00Z');
      INSERT INTO security_project_events
        (id, project_id, actor_kind, actor_user_id, actor_role, action, cap_kind, old_cents, new_cents, request_id, request_state, created_at)
      VALUES
        ('spe_1', 'project', 'user', 'owner', 'owner', 'cap_changed', 'own', NULL, 500, NULL, NULL, '2026-01-03T00:00:00Z'),
        ('spe_2', 'project', 'installation_admin', 'admin', NULL, 'protection_on', NULL, NULL, NULL, NULL, NULL, '2026-01-04T00:00:00Z'),
        ('spe_3', 'project', 'system', NULL, NULL, 'public_held', NULL, NULL, NULL, 'spr_1', 'held_findings', '2026-01-05T00:00:00Z');
    `);

    await db.exec(await readFile(resolve(root, `${migration.tag}.sql`), 'utf8'));

    const { rows } = await db.query(
      `SELECT id, project_id, project_slug, actor_kind, actor_user_id, actor_role, action, subject_user_id, details, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS created_at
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
        // No email address is carried over.
        details: { newRole: 'reader' },
        created_at: '2026-01-01 00:00',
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
        created_at: '2026-01-02 00:00',
      },
      {
        id: 'spe_1',
        project_id: 'project',
        project_slug: 'shop',
        actor_kind: 'user',
        actor_user_id: 'owner',
        actor_role: 'owner',
        action: 'cap_changed',
        subject_user_id: null,
        details: { capKind: 'own', oldCents: null, newCents: 500 },
        created_at: '2026-01-03 00:00',
      },
      {
        id: 'spe_2',
        project_id: 'project',
        project_slug: 'shop',
        actor_kind: 'installation_admin',
        actor_user_id: 'admin',
        actor_role: null,
        action: 'protection_on',
        subject_user_id: null,
        details: {},
        created_at: '2026-01-04 00:00',
      },
      {
        id: 'spe_3',
        project_id: 'project',
        project_slug: 'shop',
        actor_kind: 'system',
        actor_user_id: null,
        actor_role: null,
        action: 'public_held',
        subject_user_id: null,
        details: { requestId: 'spr_1', requestState: 'held_findings' },
        created_at: '2026-01-05 00:00',
      },
    ]);
    // The previous runtime may still write the old tables while the upgrade rolls out.
    expect(
      (
        await db.query(
          'SELECT (SELECT count(*)::int FROM project_access_events) AS team, (SELECT count(*)::int FROM security_project_events) AS security',
        )
      ).rows,
    ).toEqual([{ team: 2, security: 3 }]);
  } finally {
    await db.close();
  }
});

it('keeps writes from the previous runtime after the migration, through project deletion', async () => {
  const db = new PGlite();
  try {
    await applyMigrations(db, 'including');
    await db.exec(`
      INSERT INTO users (id, provider_id, login) VALUES ('owner', '1', 'owner'), ('member', '2', 'member');
      INSERT INTO projects (id, user_id, slug) VALUES ('project', 'owner', 'shop');
    `);

    // The previous Worker still serves traffic while the upgrade rolls out, and writes the old
    // tables the way it always has.
    await db.exec(`
      INSERT INTO project_access_events
        (id, project_id, actor_user_id, subject_user_id, invitation_email_snapshot, previous_role, new_role, action)
      VALUES ('pae_late', 'project', 'owner', 'member', 'member@example.com', 'reader', 'admin', 'role_changed');
      INSERT INTO security_project_events
        (id, project_id, actor_kind, actor_user_id, actor_role, action, cap_kind, old_cents, new_cents)
      VALUES ('spe_late', 'project', 'user', 'owner', 'owner', 'cap_changed', 'own', 500, 1000);
    `);
    // Deleting the project cascades through the old tables.
    await db.exec(`DELETE FROM projects WHERE id = 'project'`);

    const { rows } = await db.query(
      `SELECT id, project_id, project_slug, actor_kind, actor_user_id, actor_role, action, subject_user_id, details,
         abs(extract(epoch FROM now() - created_at)) < 60 AS recent
       FROM project_audit_events ORDER BY id`,
    );
    expect(rows).toEqual([
      {
        id: 'pae_late',
        project_id: 'project',
        project_slug: 'shop',
        actor_kind: 'user',
        actor_user_id: 'owner',
        actor_role: null,
        action: 'role_changed',
        subject_user_id: 'member',
        details: { previousRole: 'reader', newRole: 'admin' },
        recent: true,
      },
      {
        id: 'spe_late',
        project_id: 'project',
        project_slug: 'shop',
        actor_kind: 'user',
        actor_user_id: 'owner',
        actor_role: 'owner',
        action: 'cap_changed',
        subject_user_id: null,
        details: { capKind: 'own', oldCents: 500, newCents: 1000 },
        recent: true,
      },
    ]);
  } finally {
    await db.close();
  }
});
