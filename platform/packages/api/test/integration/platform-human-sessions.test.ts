import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vite-plus/test';
import { importLegacyAuthentication } from '../../src/auth/configuration.ts';
import {
  createHumanSession,
  issueSessionToken,
  revokeConnectionSessions,
  validateHumanSession,
} from '../../src/auth/sessions.ts';
import { app } from '../../src/index.ts';
import {
  platformAuthSettings,
  platformHumanSessions,
  platformLoginConnections,
} from '../../src/schema.ts';
import {
  clearTables,
  createTestBuild,
  createTestBuildCredential,
  createTestProject,
  createTestUser,
  signLegacyTestJwt,
  mockCfApi,
  setupEnv,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let admin: Awaited<ReturnType<typeof createTestUser>>;
beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  admin = await createTestUser(env.db, 'admin', 'github', '123', 'custom', 'admin');
  await importLegacyAuthentication(env.db, env);
});

async function mint(
  audience: 'api' | 'admin' = 'api',
  companyIdentity?: { issuer: string; subject: string },
) {
  const { session } = await createHumanSession(env.db, {
    userId: admin.id,
    connectionId: 'github',
    revision: 1,
    generation: 1,
    audience,
    companyIdentity,
  });
  const token = await issueSessionToken(env.db, session.id);
  return { session, token: token ?? '' };
}

/** A session as the previous release left it: a row without a bearer hash, named by a signed JWT. */
async function mintLegacy(audience: 'api' | 'admin' = 'api', ttlSeconds = 3600) {
  const { session } = await createHumanSession(env.db, {
    userId: admin.id,
    connectionId: 'github',
    revision: 1,
    generation: 1,
    audience,
  });
  const token = await signLegacyTestJwt(
    { sub: admin.id, login: admin.login, aud: audience, sid: session.id },
    ttlSeconds,
  );
  return { session, token };
}

function request(path: string, token: string, body?: unknown) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
}

function adminPage(token: string) {
  return app.fetch(
    new Request('http://localhost/admin/', { headers: { Cookie: `admin_token=${token}` } }),
    env,
  );
}

describe('platform human session revocation', () => {
  it('refuses sign-in tokens without a session id everywhere', async () => {
    const api = await signLegacyTestJwt({ sub: admin.id, login: admin.login, aud: 'api' });
    const browser = await signLegacyTestJwt({ sub: admin.id, login: admin.login, aud: 'admin' });
    expect((await request('/me', api)).status).toBe(401);
    expect((await request('/projects', api)).status).toBe(401);
    expect((await request('/operator/v1/session', api, {})).status).toBe(401);
    expect((await request('/auth/logout', api, {})).status).toBe(401);
    expect((await adminPage(browser)).headers.get('Location')).toBe('/admin/login');
    // A sign-in from this release still works, so the refusal is the token's, not the account's.
    expect((await request('/me', (await mint()).token)).status).toBe(200);
  });

  it('accepts one opaque session for the CLI, the dashboard API and operator elevation', async () => {
    const api = await mint();
    expect(api.token).toMatch(/^void_s_[A-Za-z0-9_-]{43}$/);
    const [row] = await env.db
      .select({ hash: platformHumanSessions.token_hash })
      .from(platformHumanSessions)
      .where(eq(platformHumanSessions.id, api.session.id));
    // Only a hash is stored.
    expect(row?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.hash).not.toContain(api.token);
    expect((await request('/me', api.token)).status).toBe(200);
    expect((await request('/projects', api.token)).status).toBe(200);
    expect((await request('/operator/v1/session', api.token, {})).status).toBe(200);
    const browser = await mint('admin');
    expect((await adminPage(browser.token)).status).toBe(200);
    // Each audience stays at its own entry point.
    expect((await request('/me', browser.token)).status).toBe(401);
    expect((await adminPage(api.token)).headers.get('Location')).toBe('/admin/login');
  });

  it('ends a session at logout, so the same bearer is refused afterwards', async () => {
    const api = await mint();
    const operator = await (
      await request('/operator/v1/session', api.token, {})
    ).json<{
      token: string;
    }>();
    expect((await request('/me', api.token)).status).toBe(200);
    const logout = await request('/auth/logout', api.token, {});
    expect(logout.status).toBe(200);
    expect((await request('/me', api.token)).status).toBe(401);
    // Revoking the sign-in ends the operator session derived from it.
    expect((await request('/operator/v1/session', operator.token)).status).toBe(401);
    // Logging out twice is not an error.
    expect((await request('/auth/logout', api.token, {})).status).toBe(200);
  });

  it('accepts a previous-release session token until it expires, and logs it out', async () => {
    const legacy = await mintLegacy();
    expect((await request('/me', legacy.token)).status).toBe(200);
    const expired = await mintLegacy('api', -1);
    expect((await request('/me', expired.token)).status).toBe(401);
    const browser = await mintLegacy('admin');
    expect((await adminPage(browser.token)).status).toBe(200);
    // Once a session has an opaque bearer, a signed token can no longer name it.
    await issueSessionToken(env.db, legacy.session.id);
    expect((await request('/me', legacy.token)).status).toBe(401);
    const other = await mintLegacy();
    expect((await request('/auth/logout', other.token, {})).status).toBe(200);
    expect((await request('/me', other.token)).status).toBe(401);
  });

  it('revokes API, browser-admin, and derived operator sessions together', async () => {
    const api = await mint();
    const browser = await mint('admin');
    const elevation = await request('/operator/v1/session', api.token, {});
    expect(elevation.status).toBe(200);
    const operator = await elevation.json<{ token: string }>();
    expect((await request('/operator/v1/session', operator.token)).status).toBe(200);
    await env.db.transaction(async (tx) => {
      await tx
        .update(platformLoginConnections)
        .set({ enabled: false })
        .where(eq(platformLoginConnections.id, 'github'));
      await revokeConnectionSessions(tx, 'github');
    });
    expect((await request('/me', api.token)).status).toBe(401);
    expect((await request('/operator/v1/session', operator.token)).status).toBe(401);
    expect((await request('/operator/v1/session', api.token, {})).status).toBe(401);
    const browserResponse = await adminPage(browser.token);
    expect(browserResponse.status).toBe(302);
    expect(browserResponse.headers.get('Location')).toBe('/admin/login');
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: true })
      .where(eq(platformLoginConnections.id, 'github'));
    expect((await request('/me', api.token)).status).toBe(401);
    await expect(mint()).rejects.toMatchObject({ code: 'login_changed' });
  });

  it('does not revoke scoped deployment tokens or confuse them with human sessions', async () => {
    mockCfApi();
    await env.db.update(platformAuthSettings).set({ sessions_required: true });
    const project = await createTestProject(env.db, admin.id, 'project');
    const build = await createTestBuild(env.db, {
      projectId: project.id,
      userId: admin.id,
      status: 'building',
    });
    const deploy = await createTestBuildCredential(env.db, {
      projectId: project.id,
      userId: admin.id,
      buildId: build.id,
    });
    await revokeConnectionSessions(env.db, 'github');
    expect((await request('/projects', deploy)).status).toBe(200);
    expect((await request('/me', deploy)).status).toBe(403);
    expect((await request('/operator/v1/session', deploy, {})).status).toBe(401);
  });

  it('rejects a different employee presenting another employee’s otherwise valid Void session', async () => {
    await env.db.update(platformAuthSettings).set({
      protection: {
        teamDomain: 'https://company.cloudflareaccess.com',
        applications: [{ origin: 'https://api.example.com', audience: 'app' }],
      },
    });
    const identity = { issuer: 'https://company.cloudflareaccess.com', subject: 'employee-1' };
    await expect(mint()).rejects.toMatchObject({ code: 'company_identity_required' });
    const session = await mint('api', identity);
    const payload = { sub: admin.id, aud: 'api', sid: session.session.id } as const;
    expect(await validateHumanSession(env.db, payload, identity)).toBe(true);
    expect(
      await validateHumanSession(env.db, payload, { ...identity, subject: 'employee-2' }),
    ).toBe(false);
    expect(await validateHumanSession(env.db, payload)).toBe(false);
    expect(await validateHumanSession(env.db, { sub: admin.id, aud: 'api' }, identity)).toBe(false);
  });

  it('rejects expired records, different users, and crossed token audiences', async () => {
    const session = await mint();
    const payload = { sub: admin.id, aud: 'api', sid: session.session.id } as const;
    expect(await validateHumanSession(env.db, { ...payload, sub: 'different' })).toBe(false);
    expect(await validateHumanSession(env.db, { ...payload, aud: 'admin' })).toBe(false);
    await env.db
      .update(platformHumanSessions)
      .set({ expires_at: new Date(0).toISOString() })
      .where(eq(platformHumanSessions.id, session.session.id));
    expect(await validateHumanSession(env.db, payload)).toBe(false);
  });
});
