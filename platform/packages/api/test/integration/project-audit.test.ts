import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import app from '../../src/index.ts';
import { recordProjectAuditEvent, userActor } from '../../src/project-audit.ts';
import { projectAuditEvents, users } from '../../src/schema.ts';
import {
  cfSuccess,
  clearTables,
  createOperatorToken,
  createTestProject,
  createTestUser,
  mockCfApi,
  setupEnv,
  skipOrphanSweepDelay,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let operatorToken: string;
let operatorAdminId: string;

const SECRET_VALUE = 'sk_live_value_that_must_not_be_recorded';
const DATABASE_PASSWORD = 'db-password-that-must-not-be-recorded';
const INVITED_EMAIL = 'teammate-not-recorded@example.com';

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  skipOrphanSweepDelay();
  await clearTables(env.db);
  const admin = await createTestUser(
    env.db,
    'operator-admin',
    'github',
    undefined,
    'free',
    'admin',
  );
  operatorAdminId = admin.id;
  operatorToken = await createOperatorToken(env.db, admin);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function userRequest(jwt: string, path: string, method: string, body?: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${jwt}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );
}

function operatorRequest(path: string, body?: unknown) {
  return app.fetch(
    new Request(`http://localhost/operator/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${operatorToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
  );
}

type EventsPage = {
  entries: Array<Record<string, unknown>>;
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};

it('keeps who changed a project’s secrets and database URL, and who deleted it, after deletion', async () => {
  const owner = await createTestUser(env.db, 'owner');
  const project = await createTestProject(env.db, owner.id, 'audited-shop');
  mockCfApi({ createHyperdrive: () => cfSuccess({ id: 'hd-audited', name: 'hd-audited' }) });
  const teammate = await createTestUser(env.db, 'teammate');
  await env.db.update(users).set({ email: INVITED_EMAIL }).where(eq(users.id, teammate.id));

  const invited = await userRequest(owner.jwt, `/projects/${project.id}/invitations`, 'POST', {
    email: INVITED_EMAIL,
    role: 'reader',
  });
  expect([200, 201]).toContain(invited.status);
  const set = await userRequest(owner.jwt, `/projects/${project.id}/secrets/API_KEY`, 'PUT', {
    value: SECRET_VALUE,
  });
  expect(set.status).toBe(200);
  const removed = await userRequest(owner.jwt, `/projects/${project.id}/secrets/API_KEY`, 'DELETE');
  expect(removed.status).toBe(200);
  const database = await userRequest(owner.jwt, `/projects/${project.id}/database-url`, 'PUT', {
    connectionString: `postgresql://app:${DATABASE_PASSWORD}@db.example.com:5432/app`,
  });
  expect(database.status).toBe(200);
  const deleted = await userRequest(owner.jwt, `/projects/${project.id}`, 'DELETE');
  expect(deleted.status).toBe(200);

  const response = await operatorRequest(`/projects/${project.id}/audit-log`);
  expect(response.status).toBe(200);
  const page = await response.json<EventsPage>();
  const owned = { kind: 'user', userId: owner.id, role: 'owner' };
  expect(
    page.entries.map((event) => ({
      action: event.action,
      slug: event.project_slug,
      actor: { kind: event.actor_kind, userId: event.actor_user_id, role: event.actor_role },
      details: event.details,
    })),
  ).toEqual([
    { action: 'project_deleted', slug: 'audited-shop', actor: owned, details: {} },
    { action: 'database_url_set', slug: 'audited-shop', actor: owned, details: {} },
    {
      action: 'secret_deleted',
      slug: 'audited-shop',
      actor: owned,
      details: { secret: 'API_KEY' },
    },
    { action: 'secret_set', slug: 'audited-shop', actor: owned, details: { secret: 'API_KEY' } },
    { action: 'invited', slug: 'audited-shop', actor: owned, details: { newRole: 'reader' } },
  ]);
  expect(page.entries.at(-1)).toMatchObject({ subject_user_id: teammate.id });
  expect(page).toMatchObject({ page: 1, limit: 20, total: 5, totalPages: 1 });

  // Names only: no stored row carries a secret, a connection string or an email address.
  const stored = JSON.stringify(await env.db.select().from(projectAuditEvents));
  expect(stored).not.toContain(SECRET_VALUE);
  expect(stored).not.toContain(DATABASE_PASSWORD);
  expect(stored).not.toContain(INVITED_EMAIL);
});

it('records an installation administrator’s deletion and pages the audit log', async () => {
  const owner = await createTestUser(env.db, 'owner');
  const project = await createTestProject(env.db, owner.id, 'operator-removed');
  mockCfApi();
  for (const name of ['FIRST', 'SECOND']) {
    const response = await userRequest(
      owner.jwt,
      `/projects/${project.id}/secrets/${name}`,
      'PUT',
      {
        value: SECRET_VALUE,
      },
    );
    expect(response.status).toBe(200);
  }
  expect((await operatorRequest(`/projects/${project.id}/delete`, {})).status).toBe(200);

  const first = await (
    await operatorRequest(`/projects/${project.id}/audit-log?limit=2`)
  ).json<EventsPage>();
  expect(first).toMatchObject({ page: 1, limit: 2, total: 3, totalPages: 2 });
  expect(first.entries.map((event) => event.action)).toEqual(['project_deleted', 'secret_set']);
  expect(first.entries[0]).toMatchObject({
    actor_kind: 'installation_admin',
    actor_user_id: operatorAdminId,
    actor_role: null,
  });
  const second = await (
    await operatorRequest(`/projects/${project.id}/audit-log?limit=2&page=2`)
  ).json<EventsPage>();
  expect(second.entries).toMatchObject([{ action: 'secret_set', details: { secret: 'FIRST' } }]);
});

it('returns an empty page for a project with no audit log entries', async () => {
  const response = await operatorRequest('/projects/prj_unknown/audit-log');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    entries: [],
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 1,
  });
});

it('lists events written in one transaction newest first, in the order they were recorded', async () => {
  const owner = await createTestUser(env.db, 'owner');
  const project = await createTestProject(env.db, owner.id, 'one-transaction');
  const names = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  await env.db.transaction(async (tx) => {
    for (const secret of names) {
      await recordProjectAuditEvent(tx, {
        projectId: project.id,
        actor: userActor(owner.id, 'owner'),
        action: 'secret_set',
        details: { secret },
      });
    }
  });

  const page = await (
    await operatorRequest(`/projects/${project.id}/audit-log`)
  ).json<EventsPage>();
  expect(page.entries.map((event) => (event.details as { secret: string }).secret)).toEqual(
    [...names].reverse(),
  );
});
