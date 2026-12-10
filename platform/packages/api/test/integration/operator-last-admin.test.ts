import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vite-plus/test';
import { importLegacyAuthentication } from '../../src/auth/configuration.ts';
import { signJwt } from '../../src/auth/jwt.ts';
import { createHumanSession, validateHumanSession } from '../../src/auth/sessions.ts';
import {
  changeUserRole,
  deleteUser,
  getProject,
  getUser,
  LastAdminError,
  prepareUserRemoval,
  suspendUser,
} from '../../src/db.ts';
import { app } from '../../src/index.ts';
import { operatorEvents, resources, users } from '../../src/schema.ts';
import { isAdminSuspended } from '../../src/suspension.ts';
import {
  clearTables,
  createOperatorToken,
  createTestProject,
  createTestUser,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let admin: Awaited<ReturnType<typeof createTestUser>>;
let token: string;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  admin = await createTestUser(env.db, 'last-admin', 'github', undefined, 'custom', 'admin');
  token = await createOperatorToken(env.db, admin);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function remove(id: string, action: 'delete' | 'suspend', dryRun = false) {
  return app.fetch(
    new Request(`http://localhost/operator/v1/users/${id}/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dryRun }),
    }),
    env,
  );
}

function roleRequest(id: string, body: { role: string; dryRun?: boolean }, bearer = token) {
  return app.fetch(
    new Request(`http://localhost/operator/v1/users/${id}/role`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
  );
}

function browserRoleRequest(id: string, role: string, cookie: string, origin = 'http://localhost') {
  return app.fetch(
    new Request(`http://localhost/admin/users/${id}/role`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: `admin_token=${cookie}` },
      body: new URLSearchParams({ role }),
    }),
    env,
  );
}

describe('last active administrator protection', () => {
  test.runIf(!!process.env.VOID_TEST_DATABASE_URL)(
    'keeps role changes out of a cutover that can still restore the old workers',
    async () => {
      const target = await createTestUser(env.db, 'role-change-during-cutover');
      const installation = new pg.Client({ connectionString: process.env.VOID_TEST_DATABASE_URL });
      await installation.connect();
      try {
        await env.db.execute(sql`CREATE TABLE __void_platform_installation (
          singleton boolean PRIMARY KEY, installation_id text NOT NULL, ownership_nonce text NOT NULL
        )`);
        await env.db.execute(
          sql`INSERT INTO __void_platform_installation VALUES (true, 'role-test', 'owner')`,
        );
        await installation.query(
          "SELECT pg_advisory_lock(hashtextextended('void-platform-lifecycle-v1:role-test:owner', 0))",
        );
        expect((await roleRequest(target.id, { role: 'admin', dryRun: true })).status).toBe(200);
        const response = await roleRequest(target.id, { role: 'admin' });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: 'lifecycle_busy' });
        expect((await browserRoleRequest(target.id, 'admin', admin.adminJwt)).status).toBe(409);
        expect(await getUser(env.db, target.id)).toMatchObject({ role: 'user' });
      } finally {
        await installation.end();
        await env.db.execute(sql`DROP TABLE IF EXISTS __void_platform_installation`);
      }
      expect((await roleRequest(target.id, { role: 'admin' })).status).toBe(200);
    },
  );

  test('protects the last active administrator in CLI previews, CLI applies, and browser changes', async () => {
    const inactive = await createTestUser(
      env.db,
      'suspended-admin',
      'github',
      undefined,
      'free',
      'admin',
    );
    await env.db
      .update(users)
      .set({ suspended_reason: 'admin_suspended' })
      .where(eq(users.id, inactive.id));
    for (const dryRun of [true, false]) {
      const response = await roleRequest(admin.id, { role: 'user', dryRun });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'last_admin' });
    }
    expect((await browserRoleRequest(admin.id, 'user', admin.adminJwt)).status).toBe(409);
    expect(await getUser(env.db, admin.id)).toMatchObject({ role: 'admin' });
  });

  test('serializes competing role changes and rechecks the acting administrator', async () => {
    const other = await createTestUser(env.db, 'other-admin', 'github', undefined, 'free', 'admin');
    // Either administrator can win, but the loser may no longer grant admin access.
    const firstActor = { id: admin.id, admin_session_generation: null };
    const secondActor = { id: other.id, admin_session_generation: null };
    const results = await Promise.allSettled([
      changeUserRole(env.db, firstActor, other.id, 'user'),
      changeUserRole(env.db, secondActor, admin.id, 'user'),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const current = await env.db.select().from(users);
    expect(current.filter((account) => account.role === 'admin')).toHaveLength(1);
    const former = current.find((account) => account.role === 'user')!;
    const target = await createTestUser(env.db, 'promotion-target');
    await expect(
      changeUserRole(env.db, { id: former.id, admin_session_generation: null }, target.id, 'admin'),
    ).rejects.toThrow('An active administrator session is required');
  });

  test('audits browser role changes and requires fresh admin credentials after regranting access', async () => {
    const former = await createTestUser(
      env.db,
      'former-admin',
      'github',
      undefined,
      'free',
      'admin',
    );
    const oldOperator = await createOperatorToken(env.db, former);
    const browser = (jwt: string) =>
      app.fetch(
        new Request('http://localhost/admin/users', {
          headers: { Cookie: `admin_token=${jwt}` },
        }),
        env,
      );
    const operatorSession = (jwt: string) =>
      app.fetch(
        new Request('http://localhost/operator/v1/session', {
          method: 'POST',
          headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
          body: '{}',
        }),
        env,
      );

    expect(
      (await browserRoleRequest(former.id, 'user', admin.adminJwt, 'https://elsewhere.example'))
        .status,
    ).toBe(403);
    expect((await roleRequest(former.id, { role: 'owner' })).status).toBe(400);
    expect((await browserRoleRequest(former.id, 'user', admin.adminJwt)).status).toBe(303);
    expect(await getUser(env.db, former.id)).toMatchObject({ role: 'user' });
    expect((await roleRequest(former.id, { role: 'admin' }, oldOperator)).status).toBe(401);
    expect((await browserRoleRequest(former.id, 'admin', admin.adminJwt)).status).toBe(303);
    expect((await roleRequest(former.id, { role: 'user' }, oldOperator)).status).toBe(401);
    expect((await browser(former.adminJwt)).headers.get('Location')).toBe('/admin/login');
    expect((await operatorSession(former.jwt)).status).toBe(401);

    const current = await getUser(env.db, former.id);
    const claims = {
      sub: former.id,
      login: former.login,
      adminSessionGeneration: current?.admin_session_generation ?? undefined,
    };
    expect((await browser(await signJwt({ ...claims, aud: 'admin' }, env.JWT_SECRET))).status).toBe(
      200,
    );
    expect(
      (await operatorSession(await signJwt({ ...claims, aud: 'api' }, env.JWT_SECRET))).status,
    ).toBe(200);

    const successes = (await env.db.select().from(operatorEvents)).filter(
      (event) => event.status === 'success',
    );
    expect(successes).toHaveLength(2);
    expect(
      successes.map((event) => [event.user_id, event.action, JSON.parse(event.target) as unknown]),
    ).toEqual(
      expect.arrayContaining([
        [admin.id, `users/${former.id}/role`, { userId: former.id, role: 'user' }],
        [admin.id, `users/${former.id}/role`, { userId: former.id, role: 'admin' }],
      ]),
    );
  });

  test('a promoted account can sign in through managed authentication and step down', async () => {
    const user = await createTestUser(env.db, 'managed-user');
    await importLegacyAuthentication(env.db, env);
    const signIn = (userId: string, audience: 'api' | 'admin') =>
      createHumanSession(env.db, env.JWT_SECRET, {
        userId,
        connectionId: 'github',
        revision: 1,
        generation: 1,
        audience,
      });
    const administrator = await signIn(admin.id, 'admin');
    const ordinary = await signIn(user.id, 'api');
    expect((await browserRoleRequest(user.id, 'admin', administrator.token)).status).toBe(303);
    const promoted = await signIn(user.id, 'admin');
    const demoted = await browserRoleRequest(user.id, 'user', promoted.token);
    expect(demoted.status).toBe(303);
    expect(demoted.headers.get('Location')).toBe('/');
    expect(demoted.headers.get('Set-Cookie')).toContain('admin_token=;');
    expect(await getUser(env.db, user.id)).toMatchObject({ role: 'user' });
    expect((await browserRoleRequest(user.id, 'admin', administrator.token)).status).toBe(303);
    expect(
      await validateHumanSession(env.db, { sub: user.id, aud: 'admin', sid: promoted.session.id }),
    ).toBe(false);
    expect(
      await validateHumanSession(env.db, { sub: user.id, aud: 'api', sid: ordinary.session.id }),
    ).toBe(true);
  });

  test.each(['delete', 'suspend'] as const)(
    'rejects %s and its preview before touching projects or external resources',
    async (action) => {
      const project = await createTestProject(env.db, admin.id, `protected-${action}`);
      const suspended = await createTestUser(
        env.db,
        'inactive-admin',
        'github',
        undefined,
        'custom',
        'admin',
      );
      await env.db
        .update(users)
        .set({ suspended_reason: 'security_review' })
        .where(eq(users.id, suspended.id));
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const putSpy = vi.spyOn(env.ROUTING, 'put');
      const deleteSpy = vi.spyOn(env.ROUTING, 'delete');
      for (const dryRun of [true, false]) {
        const response = await remove(admin.id, action, dryRun);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: 'last_admin' });
      }
      expect(await getUser(env.db, admin.id)).toMatchObject({
        role: 'admin',
        suspended_reason: null,
      });
      expect(await getProject(env.db, project.id)).toMatchObject({ status: 'active' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(putSpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    },
  );

  test.each(['delete', 'suspend'] as const)(
    'protects the browser %s endpoint too',
    async (action) => {
      const response = await app.fetch(
        new Request(`http://localhost/admin/users/${admin.id}/${action}`, {
          method: 'POST',
          headers: {
            Origin: 'http://localhost',
            Cookie: `admin_token=${admin.adminJwt}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: '',
        }),
        env,
      );
      expect(response.status).toBe(409);
      expect(await response.text()).toContain('last active administrator');
      expect(await getUser(env.db, admin.id)).toMatchObject({
        role: 'admin',
        suspended_reason: null,
      });
    },
  );

  test('guards low-level deletion, demotion, and manual suspension but permits usage enforcement', async () => {
    await expect(deleteUser(env.db, admin.id)).rejects.toBeInstanceOf(LastAdminError);
    await expect(prepareUserRemoval(env.db, admin.id, { kind: 'delete' })).rejects.toBeInstanceOf(
      LastAdminError,
    );
    await expect(suspendUser(env.db, admin.id, 'admin_suspended')).rejects.toBeInstanceOf(
      LastAdminError,
    );
    await suspendUser(env.db, admin.id, 'requests_exceeded');
    expect(await getUser(env.db, admin.id)).toMatchObject({
      role: 'admin',
      suspended_reason: 'requests_exceeded',
    });
    expect((await remove(admin.id, 'delete')).status).toBe(409);
  });

  test.each(['requests_exceeded', 'sandbox_runtime_exceeded'])(
    'counts an administrator limited by %s as still able to administer',
    async (reason) => {
      const other = await createTestUser(
        env.db,
        'quota-admin',
        'github',
        undefined,
        'custom',
        'admin',
      );
      await suspendUser(env.db, other.id, reason);
      expect((await remove(admin.id, 'delete', true)).status).toBe(200);
      expect(await getUser(env.db, admin.id)).toMatchObject({ role: 'admin' });
      expect((await remove(admin.id, 'delete')).status).toBe(200);
      expect(await getUser(env.db, admin.id)).toBeNull();
      expect(await getUser(env.db, other.id)).toMatchObject({
        role: 'admin',
        suspended_reason: reason,
      });
    },
  );

  test.each([
    ['delete', 'delete'],
    ['suspend', 'suspend'],
    ['delete', 'suspend'],
  ] as const)('serializes concurrent %s and %s before cleanup', async (first, second) => {
    const other = await createTestUser(
      env.db,
      'concurrent-admin',
      'github',
      undefined,
      'custom',
      'admin',
    );
    const prepare = (id: string, kind: 'delete' | 'suspend') =>
      prepareUserRemoval(
        env.db,
        id,
        kind === 'delete' ? { kind } : { kind, reason: 'admin_suspended' },
      );
    const results = await Promise.allSettled([prepare(admin.id, first), prepare(other.id, second)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(LastAdminError);
    const remaining = await env.db.select().from(users);
    expect(
      remaining.filter((user) => user.role === 'admin' && !isAdminSuspended(user.suspended_reason)),
    ).toHaveLength(1);
  });

  test.each(['requests_exceeded', 'sandbox_runtime_exceeded'])(
    'does not let a delayed %s event undo manual administrator suspension',
    async (reason) => {
      const other = await createTestUser(
        env.db,
        'manually-suspended-admin',
        'github',
        undefined,
        'custom',
        'admin',
      );
      await prepareUserRemoval(env.db, other.id, { kind: 'suspend', reason: 'security_review' });
      await suspendUser(env.db, other.id, reason);
      expect(await getUser(env.db, other.id)).toMatchObject({
        suspended_reason: 'security_review',
      });
      expect((await remove(admin.id, 'delete')).status).toBe(409);
      expect((await remove(other.id, 'suspend')).status).toBe(200);
      expect(await getUser(env.db, other.id)).toMatchObject({
        suspended_reason: 'admin_suspended',
      });
    },
  );

  test('retains administrator revocation when deletion cleanup fails without hiding its checkpoints', async () => {
    const other = await createTestUser(
      env.db,
      'deleting-admin',
      'github',
      undefined,
      'custom',
      'admin',
    );
    const project = await createTestProject(env.db, other.id, 'deleting-admin-project');
    await env.db.insert(resources).values({
      id: 'failed-admin-container',
      project_id: project.id,
      type: 'container',
      binding_name: 'SANDBOX',
      cf_id: 'failed-container',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unavailable', { status: 500 })),
    );
    const response = await remove(other.id, 'delete');
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: 'partial_failure',
      details: { adminAccessRevoked: true },
    });
    expect(await getUser(env.db, other.id)).toMatchObject({ role: 'user' });
    expect(await getProject(env.db, project.id)).toMatchObject({ status: 'deleting' });
    expect((await remove(admin.id, 'delete')).status).toBe(409);
  });

  test('retains administrator suspension when routing fan-out fails', async () => {
    const other = await createTestUser(
      env.db,
      'suspending-admin',
      'github',
      undefined,
      'custom',
      'admin',
    );
    const project = await createTestProject(env.db, other.id, 'suspending-admin-project');
    await env.ROUTING.put(
      project.slug,
      JSON.stringify({ workerName: 'worker', projectId: project.id }),
    );
    vi.spyOn(env.ROUTING, 'put').mockRejectedValue(new Error('routing unavailable'));
    const response = await remove(other.id, 'suspend');
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: 'partial_failure',
      details: { adminAccessRevoked: true },
    });
    expect(await getUser(env.db, other.id)).toMatchObject({
      role: 'admin',
      suspended_reason: 'admin_suspended',
    });
    expect((await remove(admin.id, 'suspend')).status).toBe(409);
  });
});
