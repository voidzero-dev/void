import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { platformDatabaseSchemaDigest } from '@void/platform/installer';
import { expect, it } from 'vite-plus/test';
import { createTestPostgres } from '../../../../../test/postgres.ts';

it('upgrades the OAuth schema without elevating existing grants or changing production projects', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8'));
  const previous = journal.entries.filter((entry) => entry.idx < 60);
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, entry.tag + '.sql')))
          .digest('hex'),
      })),
    ),
  );
  for (const platformVersion of ['0.28.0', '1.0.0', '1.1.0']) {
    expect(compatibility.rollbackSafeFrom).toContainEqual({ platformVersion, schemaDigest });
  }
  const db = await createTestPostgres();
  try {
    for (const entry of previous) {
      await db.exec(await readFile(resolve(root, entry.tag + '.sql'), 'utf8'));
    }
    await db.exec(
      "INSERT INTO users (id, login) VALUES ('migration-user', 'migration-user'); INSERT INTO projects (id, user_id, slug, active_deployment_id) VALUES ('production', 'migration-user', 'production', 'old-deployment'); INSERT INTO oauth_clients (id, name, operator, redirect_uris, scopes, secret_hash) VALUES ('client', 'client', 'operator', '[]', '[\"profile\"]', 'hash'); INSERT INTO oauth_grants (id, client_id, user_id, session, token_hash, expires_at) VALUES ('grant', 'client', 'migration-user', '{}', 'token-hash', now() + interval '1 hour');",
    );
    await db.exec(await readFile(resolve(root, '0060_private_previews.sql'), 'utf8'));
    expect((await db.query('SELECT scopes FROM oauth_grants')).rows).toEqual([
      { scopes: ['profile'] },
    ]);
    expect(
      (
        await db.query(
          'SELECT active_deployment_id, preview_client_id, preview_workspace_id, preview_expires_at FROM projects',
        )
      ).rows,
    ).toEqual([
      {
        active_deployment_id: 'old-deployment',
        preview_client_id: null,
        preview_workspace_id: null,
        preview_expires_at: null,
      },
    ]);
    // The previous runtime can still create ordinary projects and identity grants.
    await db.exec(
      "INSERT INTO projects (id, user_id, slug) VALUES ('older-runtime', 'migration-user', 'older-runtime'); INSERT INTO oauth_grants (id, client_id, user_id, session, token_hash, expires_at) VALUES ('older-grant', 'client', 'migration-user', '{}', 'older-token-hash', now() + interval '1 hour');",
    );
  } finally {
    await db.close();
  }
}, 30_000);

it('normalizes worker project modes without changing deployment pointers and retains rollback to 0.22.0', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; idx: number; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8')) as {
    lineage: string;
    rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
  };
  const previous = journal.entries.filter((entry) => entry.idx < 54);
  expect(compatibility.rollbackSafeFrom).toContainEqual({
    platformVersion: '0.22.0',
    schemaDigest: platformDatabaseSchemaDigest(
      compatibility.lineage,
      await Promise.all(
        previous.map(async (entry) => ({
          index: entry.idx,
          tag: entry.tag,
          timestampMillis: entry.when,
          sha256: createHash('sha256')
            .update(await readFile(resolve(root, `${entry.tag}.sql`)))
            .digest('hex'),
        })),
      ),
    ),
  });
  const db = await createTestPostgres();
  try {
    for (const entry of previous) {
      await db.exec(await readFile(resolve(root, `${entry.tag}.sql`), 'utf8'));
    }
    await db.exec("INSERT INTO users (id, login) VALUES ('migration-user', 'migration-user')");
    await db.exec(
      "INSERT INTO projects (id, user_id, slug, mode, active_deployment_id) VALUES ('worker-project', 'migration-user', 'worker-project', 'worker', 'serving-older'), ('static-project', 'migration-user', 'static-project', 'static', NULL)",
    );
    await db.exec(await readFile(resolve(root, '0054_project_mode.sql'), 'utf8'));
    await db.exec(
      "INSERT INTO projects (id, user_id, slug) VALUES ('new-project', 'migration-user', 'new-project')",
    );
    expect(
      (await db.query('SELECT id, mode, active_deployment_id FROM projects ORDER BY id')).rows,
    ).toEqual([
      { id: 'new-project', mode: 'void', active_deployment_id: null },
      { id: 'static-project', mode: 'static', active_deployment_id: null },
      { id: 'worker-project', mode: 'void', active_deployment_id: 'serving-older' },
    ]);
  } finally {
    await db.close();
  }
}, 30_000);

// 0.10.14 and 0.20.1 can write GitHub connections without an authorizer and
// delete users without removing the connections they authorized.
it('requires 0.10.14 and 0.20.1 to upgrade through a release that enforces GitHub authority', async () => {
  const compatibility = JSON.parse(
    await readFile(resolve(import.meta.dirname, '../../drizzle/compatibility.json'), 'utf8'),
  ) as { rollbackSafeFrom: Array<{ platformVersion: string }> };
  const versions = compatibility.rollbackSafeFrom.map((entry) => entry.platformVersion);
  expect(versions).not.toContain('0.10.14');
  expect(versions).not.toContain('0.20.1');
});

it('allows rollback to the 0.20.3 schema after adding invitation delivery status', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; idx: number; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8')) as {
    lineage: string;
    rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
  };
  const previous = journal.entries.filter((entry) => entry.idx <= 48);
  expect(previous.at(-1)?.tag).toBe('0048_project_teams');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, `${entry.tag}.sql`)))
          .digest('hex'),
      })),
    ),
  );
  expect(schemaDigest).toBe('089431e230970d03afa429c102613598e88371155cb693c076002c5d632bb0b6');
  expect(compatibility.rollbackSafeFrom).toContainEqual({
    platformVersion: '0.20.3',
    schemaDigest,
  });
});

it('allows rollback to the 0.20.3 schema after adding direct member grants', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; idx: number; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8')) as {
    lineage: string;
    rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
  };
  const previous = journal.entries.filter((entry) => entry.idx <= 49);
  expect(previous.at(-1)?.tag).toBe('0049_invitation_delivery_status');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, `${entry.tag}.sql`)))
          .digest('hex'),
      })),
    ),
  );
  expect(schemaDigest).toBe('408364e61c4b7d83def4030a1c11e8b9b07fc21dd3bffe6529e1b7d3759979b6');
  expect(compatibility.rollbackSafeFrom).toContainEqual({
    platformVersion: '0.20.3',
    schemaDigest,
  });
});

it('allows upgrading the 0.21.2 schema after adding project cleanup jobs', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; idx: number; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8')) as {
    lineage: string;
    rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
  };
  const previous = journal.entries.filter((entry) => entry.idx <= 50);
  expect(previous.at(-1)?.tag).toBe('0050_project_member_direct_grants');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, `${entry.tag}.sql`)))
          .digest('hex'),
      })),
    ),
  );
  expect(schemaDigest).toBe('9a9ae6677b795debd4ffaa20a05f533727063c7a21366310a2fe4b17bd918edd');
  expect(compatibility.rollbackSafeFrom).toContainEqual({
    platformVersion: '0.21.2',
    schemaDigest,
  });
});

it('allows upgrading the 0.21.3 through 0.21.9 schema after adding project Zero Trust', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; idx: number; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8')) as {
    lineage: string;
    rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
  };
  const previous = journal.entries.filter((entry) => entry.idx <= 51);
  expect(previous.at(-1)?.tag).toBe('0051_icy_psylocke');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, `${entry.tag}.sql`)))
          .digest('hex'),
      })),
    ),
  );
  expect(schemaDigest).toBe('ac70deb5847c71ece9938edd27e5dbc50ce41e16771926c78e757850baf15bfa');
  for (const platformVersion of [
    '0.21.3',
    '0.21.4',
    '0.21.5',
    '0.21.6',
    '0.21.7',
    '0.21.8',
    '0.21.9',
  ]) {
    expect(compatibility.rollbackSafeFrom).toContainEqual({ platformVersion, schemaDigest });
  }
});

// 0.25.0 and 0.26.0 ignore projects.proxy_token_gen, so they can run on the 0058 schema.
it('allows upgrading the 0.25.0 and 0.26.0 schema after adding the proxy token generation', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; idx: number; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8')) as {
    lineage: string;
    rollbackSafeFrom: Array<{ platformVersion: string; schemaDigest: string }>;
  };
  expect(journal.entries.some((entry) => entry.tag === '0058_project_proxy_token_gen')).toBe(true);
  const previous = journal.entries.filter((entry) => entry.idx < 58);
  expect(previous.at(-1)?.tag).toBe('0057_github_authority_constraints');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, `${entry.tag}.sql`)))
          .digest('hex'),
      })),
    ),
  );
  expect(schemaDigest).toBe('7581930465664b7c578518bea54f36a83d20fcc47d9528183419033930d7ff4a');
  expect(
    compatibility.rollbackSafeFrom.filter((entry) => entry.schemaDigest === schemaDigest),
  ).toEqual([
    { platformVersion: '0.25.0', schemaDigest },
    { platformVersion: '0.26.0', schemaDigest },
  ]);
});

// 0.27.0 ignores OAuth tables and rejects the new deployment token audience.
it('retains rollback to 0.27.0 after adding registered OAuth clients', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ tag: string; idx: number; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8'));
  expect(journal.entries.some((entry: { tag: string }) => entry.tag === '0059_oauth_clients')).toBe(
    true,
  );
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      journal.entries
        .filter((entry: { idx: number }) => entry.idx < 59)
        .map(async (entry: { idx: number; tag: string; when: number }) => ({
          index: entry.idx,
          tag: entry.tag,
          timestampMillis: entry.when,
          sha256: createHash('sha256')
            .update(await readFile(resolve(root, entry.tag + '.sql')))
            .digest('hex'),
        })),
    ),
  );
  expect(compatibility.rollbackSafeFrom).toContainEqual({
    platformVersion: '0.27.0',
    schemaDigest,
  });
});

// 1.1.11 through 1.2.1 ignore email_domain_routes.inbound_mode and insert managed routes.
it('upgrades the 1.1.11 through 1.2.1 schema to outbound-only email routes', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8'));
  const previous = journal.entries.filter((entry) => entry.idx < 61);
  expect(previous.at(-1)?.tag).toBe('0060_private_previews');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, entry.tag + '.sql')))
          .digest('hex'),
      })),
    ),
  );
  for (const platformVersion of ['1.1.11', '1.1.12', '1.2.0', '1.2.1']) {
    expect(compatibility.rollbackSafeFrom).toContainEqual({ platformVersion, schemaDigest });
  }
  const db = await createTestPostgres();
  const route = (id: string, domain: string, addressing: string, project: string | null) =>
    `INSERT INTO email_domain_routes (id, domain, connection_id, project_id, addressing, managed_by) VALUES ('${id}', '${domain}', 'connection', ${project ? `'${project}'` : 'NULL'}, '${addressing}', 'admin');`;
  try {
    for (const entry of previous) {
      await db.exec(await readFile(resolve(root, entry.tag + '.sql'), 'utf8'));
    }
    await db.exec(
      "INSERT INTO users (id, login) VALUES ('migration-user', 'migration-user'); INSERT INTO projects (id, user_id, slug) VALUES ('project', 'migration-user', 'project'); INSERT INTO email_zone_connections (id, installation_id, account_id, zone_id, zone_name, managed_by, ingress_worker_name, secret_ciphertext, secret_iv, secret_key_version) VALUES ('connection', 'installation', 'account', 'zone', 'example.com', 'admin', 'ingress', 'ciphertext', 'iv', 1);" +
        route('existing', 'example.com', 'custom', 'project'),
    );
    await db.exec(await readFile(resolve(root, '0061_email_inbound_mode.sql'), 'utf8'));
    // The previous runtime can still insert routes; they stay managed.
    await db.exec(route('older-runtime', 'shared.example.com', 'shared', null));
    expect(
      (await db.query('SELECT id, inbound_mode FROM email_domain_routes ORDER BY id')).rows,
    ).toEqual([
      { id: 'existing', inbound_mode: 'managed' },
      { id: 'older-runtime', inbound_mode: 'managed' },
    ]);
    await db.exec("UPDATE email_domain_routes SET inbound_mode = 'none' WHERE id = 'existing'");
    // Only custom routes can be outbound-only, and the mode has two values.
    await expect(
      db.exec("UPDATE email_domain_routes SET inbound_mode = 'none' WHERE id = 'older-runtime'"),
    ).rejects.toThrow('email_domain_routes_inbound_mode_check');
    await expect(
      db.exec("UPDATE email_domain_routes SET inbound_mode = 'other' WHERE id = 'existing'"),
    ).rejects.toThrow('email_domain_routes_inbound_mode_check');
  } finally {
    await db.close();
  }
}, 30_000);

it('upgrades the 1.1.11 through 1.2.1 schema to project email aliases', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string }>;
  };
  const released = journal.entries.filter((entry) => entry.idx < 61);
  expect(journal.entries.find((entry) => entry.idx === 62)?.tag).toBe('0062_project_email_alias');
  const db = await createTestPostgres();
  const project = (id: string, slug: string) =>
    `INSERT INTO projects (id, user_id, slug) VALUES ('${id}', 'migration-user', '${slug}');`;
  try {
    for (const entry of released) {
      await db.exec(await readFile(resolve(root, entry.tag + '.sql'), 'utf8'));
    }
    await db.exec(
      "INSERT INTO users (id, login) VALUES ('migration-user', 'migration-user');" +
        project('brand', 'brand-feedback'),
    );
    await db.exec(await readFile(resolve(root, '0061_email_inbound_mode.sql'), 'utf8'));
    await db.exec(await readFile(resolve(root, '0062_project_email_alias.sql'), 'utf8'));
    expect((await db.query('SELECT slug, email_alias FROM projects')).rows).toEqual([
      { slug: 'brand-feedback', email_alias: null },
    ]);
    await db.exec("UPDATE projects SET email_alias = 'bfb' WHERE id = 'brand'");
    // The previous runtime still creates projects and previews without the column.
    await db.exec(project('older-runtime', 'older-runtime') + project('preview', 'preview-1'));
    // A slug and an alias may not share a name, in either direction or on one project.
    await expect(db.exec(project('taken', 'bfb'))).rejects.toThrow(
      'A project slug or email alias already uses this name',
    );
    await expect(
      db.exec("UPDATE projects SET email_alias = 'older-runtime' WHERE id = 'brand'"),
    ).rejects.toThrow('A project slug or email alias already uses this name');
    await expect(
      db.exec("UPDATE projects SET email_alias = 'older-runtime' WHERE id = 'older-runtime'"),
    ).rejects.toThrow('A project slug or email alias already uses this name');
    await expect(
      db.exec("UPDATE projects SET email_alias = 'bfb' WHERE id = 'older-runtime'"),
    ).rejects.toThrow('idx_projects_email_alias');
  } finally {
    await db.close();
  }
}, 30_000);

// 1.3.0 through 1.5.0 ignore oauth_refresh_tokens. Their grant writes keep working,
// and deleting a grant removes its refresh tokens, so they fail closed after a rollback.
it('upgrades the 1.3.0 through 1.5.0 schema to OAuth refresh tokens', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8'));
  const previous = journal.entries.filter((entry) => entry.idx < 63);
  expect(previous.at(-1)?.tag).toBe('0062_project_email_alias');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, entry.tag + '.sql')))
          .digest('hex'),
      })),
    ),
  );
  expect(schemaDigest).toBe('8bde0b5b35b98112498be2954726223a6a059cbf92302990437e582f57a1fc98');
  for (const platformVersion of ['1.3.0', '1.4.0', '1.5.0']) {
    expect(compatibility.rollbackSafeFrom).toContainEqual({ platformVersion, schemaDigest });
  }
  const db = await createTestPostgres();
  const grant = (id: string, user: string, expires: string) =>
    `INSERT INTO oauth_grants (id, client_id, user_id, session, token_hash, expires_at) VALUES ('${id}', 'client', '${user}', '{}', '${id}-hash', ${expires});`;
  const refreshToken = (id: string, grantId: string) =>
    `INSERT INTO oauth_refresh_tokens (id, grant_id, token_hash, expires_at) VALUES ('${id}', '${grantId}', '${id}-hash', now() + interval '30 days');`;
  try {
    for (const entry of previous) {
      await db.exec(await readFile(resolve(root, entry.tag + '.sql'), 'utf8'));
    }
    await db.exec(
      "INSERT INTO users (id, provider_id, login) VALUES ('kept', 'kept', 'kept'), ('deleted', 'deleted', 'deleted'); INSERT INTO oauth_clients (id, name, operator, redirect_uris, scopes, secret_hash) VALUES ('client', 'client', 'operator', '[]', '[\"profile\"]', 'hash');" +
        grant('existing', 'kept', "now() + interval '1 hour'"),
    );
    await db.exec(await readFile(resolve(root, '0063_oauth_refresh_tokens.sql'), 'utf8'));
    // The new runtime issues refresh tokens; one grant's access token expired days ago.
    await db.exec(
      grant('stale', 'kept', "now() - interval '2 days'") +
        grant('owned', 'deleted', "now() + interval '1 hour'") +
        refreshToken('existing-refresh', 'existing') +
        refreshToken('stale-refresh', 'stale') +
        refreshToken('owned-refresh', 'owned'),
    );
    // The previous runtime still creates and revokes grants without the new table.
    await db.exec(grant('older-runtime', 'kept', "now() + interval '1 hour'"));
    await db.exec("UPDATE oauth_grants SET revoked_at = now() WHERE id = 'existing'");
    // Its hourly purge and user deletion remove refresh tokens with their grants.
    await db.exec(
      "DELETE FROM oauth_grants WHERE id IN (SELECT id FROM oauth_grants WHERE expires_at < now() - interval '1 day' ORDER BY expires_at LIMIT 1000)",
    );
    await db.exec("DELETE FROM users WHERE id = 'deleted'");
    expect((await db.query('SELECT id FROM oauth_grants ORDER BY id')).rows).toEqual([
      { id: 'existing' },
      { id: 'older-runtime' },
    ]);
    expect((await db.query('SELECT id FROM oauth_refresh_tokens')).rows).toEqual([
      { id: 'existing-refresh' },
    ]);
  } finally {
    await db.close();
  }
}, 30_000);

// 1.6.1/1.6.2 (0000..0063) and 1.8.0 through 1.11.0 (0000..0064) tolerate migration 0065:
// it creates only new security audit tables with ON DELETE cascade foreign keys to projects.
it('upgrades the 1.6.x and 1.8.0 through 1.11.0 schemas to security audits', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8'));
  const digestFor = async (entries: Array<{ idx: number; tag: string; when: number }>) =>
    platformDatabaseSchemaDigest(
      compatibility.lineage,
      await Promise.all(
        entries.map(async (entry) => ({
          index: entry.idx,
          tag: entry.tag,
          timestampMillis: entry.when,
          sha256: createHash('sha256')
            .update(await readFile(resolve(root, entry.tag + '.sql')))
            .digest('hex'),
        })),
      ),
    );
  const schema63 = journal.entries.filter((entry) => entry.idx < 64);
  expect(schema63.at(-1)?.tag).toBe('0063_oauth_refresh_tokens');
  const digest63 = await digestFor(schema63);
  expect(digest63).toBe('41c9f2abec1a793d64d2acd71aa2fd737c3b3a594bc3d1c3c19b9546da05263c');
  for (const platformVersion of ['1.6.0', '1.6.1', '1.6.2', '1.7.0']) {
    expect(compatibility.rollbackSafeFrom).toContainEqual({
      platformVersion,
      schemaDigest: digest63,
    });
  }
  const schema64 = journal.entries.filter((entry) => entry.idx < 65);
  expect(schema64.at(-1)?.tag).toBe('0064_project_ai_logging');
  const digest64 = await digestFor(schema64);
  expect(digest64).toBe('908e7aab4ad12e872e2e0e7e17bb5072971e9a260fb378f6f6abc43af68ea883');
  for (const platformVersion of ['1.8.0', '1.9.0', '1.9.1', '1.10.0', '1.11.0']) {
    expect(compatibility.rollbackSafeFrom).toContainEqual({
      platformVersion,
      schemaDigest: digest64,
    });
  }
  const db = await createTestPostgres();
  const seedSecurity = (p: string, u: string) =>
    `INSERT INTO project_security_settings (project_id) VALUES ('${p}');` +
    `INSERT INTO security_scans (id, project_id, deployment_id, status, trigger) VALUES ('scan-${p}', '${p}', 'dep-${p}', 'succeeded', 'deploy');` +
    `INSERT INTO security_findings (id, project_id, number, fingerprint_key, verdict, title, category, first_scan_id, last_seen_scan_id) VALUES ('find-${p}', '${p}', 1, 'fp-${p}', 'confirmed', 'Finding', 'xss', 'scan-${p}', 'scan-${p}');` +
    `INSERT INTO security_finding_events (id, finding_id, project_id, scan_id, actor_kind, action) VALUES ('evt-${p}', 'find-${p}', '${p}', 'scan-${p}', 'scanner', 'created');` +
    `INSERT INTO security_public_requests (id, project_id, state, requested_via, target_deployment_id) VALUES ('req-${p}', '${p}', 'waiting_scan', 'project', 'dep-${p}');` +
    `INSERT INTO security_scan_bypasses (id, project_id, request_id, deployment_id, actor_kind, actor_user_id, reason, request_state) VALUES ('byp-${p}', '${p}', 'req-${p}', 'dep-${p}', 'user', '${u}', 'approved', 'waiting_scan');`;
  try {
    for (const entry of schema64) {
      await db.exec(await readFile(resolve(root, entry.tag + '.sql'), 'utf8'));
    }
    await db.exec(
      "INSERT INTO users (id, provider_id, login) VALUES ('kept', 'kept', 'kept'), ('deleted', 'deleted', 'deleted');" +
        "INSERT INTO projects (id, user_id, slug) VALUES ('kept-proj', 'kept', 'kept-proj'), ('deleted-proj', 'kept', 'deleted-proj'), ('user-proj', 'deleted', 'user-proj');",
    );
    await db.exec(await readFile(resolve(root, '0065_security_audits.sql'), 'utf8'));
    await db.exec(
      seedSecurity('kept-proj', 'kept') +
        seedSecurity('deleted-proj', 'kept') +
        seedSecurity('user-proj', 'deleted'),
    );
    // An older runtime on the upgraded schema inserts, updates, and deletes projects cleanly.
    await db.exec(
      "INSERT INTO projects (id, user_id, slug) VALUES ('older-runtime', 'kept', 'older-runtime');",
    );
    await db.exec("UPDATE projects SET active_deployment_id = 'dep-2' WHERE id = 'kept-proj';");
    await db.exec("DELETE FROM projects WHERE id IN ('deleted-proj', 'user-proj');");
    await db.exec("DELETE FROM users WHERE id = 'deleted';");
    expect((await db.query('SELECT id FROM projects ORDER BY id')).rows).toEqual([
      { id: 'kept-proj' },
      { id: 'older-runtime' },
    ]);
    for (const table of [
      'project_security_settings',
      'security_scans',
      'security_findings',
      'security_finding_events',
      'security_public_requests',
      'security_scan_bypasses',
    ]) {
      expect((await db.query(`SELECT project_id FROM ${table}`)).rows).toEqual([
        { project_id: 'kept-proj' },
      ]);
    }
  } finally {
    await db.close();
  }
}, 30_000);

// 1.13.0 and 1.13.1 (0000..0067) tolerate migration 0068: it only adds
// projects.analytics_enabled with a default, so their project writes, which
// leave the column out, keep working and read back as enabled.
it('upgrades the 1.13.x schema to project analytics settings', async () => {
  const root = resolve(import.meta.dirname, '../../drizzle');
  const journal = JSON.parse(await readFile(resolve(root, 'meta/_journal.json'), 'utf8')) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  const compatibility = JSON.parse(await readFile(resolve(root, 'compatibility.json'), 'utf8'));
  const previous = journal.entries.filter((entry) => entry.idx < 68);
  expect(previous.at(-1)?.tag).toBe('0067_workflow_plan_limits');
  const schemaDigest = platformDatabaseSchemaDigest(
    compatibility.lineage,
    await Promise.all(
      previous.map(async (entry) => ({
        index: entry.idx,
        tag: entry.tag,
        timestampMillis: entry.when,
        sha256: createHash('sha256')
          .update(await readFile(resolve(root, entry.tag + '.sql')))
          .digest('hex'),
      })),
    ),
  );
  expect(schemaDigest).toBe('54f7847085cd02c2f0ee8f5ee0fd9efe45a363b6145091624cb693d85276e042');
  for (const platformVersion of ['1.13.0', '1.13.1']) {
    expect(compatibility.rollbackSafeFrom).toContainEqual({ platformVersion, schemaDigest });
  }
  const db = await createTestPostgres();
  try {
    for (const entry of previous) {
      await db.exec(await readFile(resolve(root, entry.tag + '.sql'), 'utf8'));
    }
    await db.exec(
      "INSERT INTO users (id, provider_id, login) VALUES ('kept', 'kept', 'kept');" +
        "INSERT INTO projects (id, user_id, slug) VALUES ('existing', 'kept', 'existing'), ('deleted', 'kept', 'deleted');",
    );
    await db.exec(await readFile(resolve(root, '0068_project_analytics.sql'), 'utf8'));
    await db.exec("UPDATE projects SET analytics_enabled = false WHERE id = 'existing'");
    // The previous runtime still creates, updates and deletes projects without the column.
    await db.exec(
      "INSERT INTO projects (id, user_id, slug) VALUES ('older-runtime', 'kept', 'older-runtime');",
    );
    await db.exec("UPDATE projects SET active_deployment_id = 'dep-2' WHERE id = 'existing'");
    await db.exec("DELETE FROM projects WHERE id = 'deleted'");
    expect((await db.query('SELECT id, analytics_enabled FROM projects ORDER BY id')).rows).toEqual(
      [
        { id: 'existing', analytics_enabled: false },
        { id: 'older-runtime', analytics_enabled: true },
      ],
    );
  } finally {
    await db.close();
  }
}, 30_000);
