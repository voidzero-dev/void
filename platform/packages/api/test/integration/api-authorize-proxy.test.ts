import { ProxyKeyring } from '@void/platform/platform-key';
import { eq } from 'drizzle-orm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { importLegacyAuthentication } from '../../src/auth/configuration.ts';
import { hmacSignState } from '../../src/auth/hmac.ts';
import { issueProjectCredential } from '../../src/auth/project-credentials.ts';
import { revokeHumanSession } from '../../src/auth/sessions.ts';
import app from '../../src/index.ts';
import {
  PROXY_AUTHORIZATION_PATH,
  PROXY_INTERNAL_AUTH_HEADER,
  signProxyAuthorization,
} from '../../src/proxy-token.ts';
import type { ProxyAuthorizationRequest } from '../../src/proxy-token.ts';
import { platformAuthSettings, projectCredentials, projectMembers } from '../../src/schema.ts';
import {
  clearTables,
  createTestBuild,
  createTestBuildCredential,
  createTestCiCredential,
  createTestProject,
  createTestSession,
  createTestUser,
  JWT_SECRET,
  setupEnv,
  startTestSession,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

const KEYRING = ProxyKeyring.fromRoot(JWT_SECRET);
const PROXY_ORIGIN = 'https://proxy.example.com';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});

afterAll(async () => {
  await teardownEnv();
});

beforeEach(async () => {
  await clearTables(env.db);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Calls the route as the proxy does: an HMAC over the exact body under its own key. */
async function authorize(request: ProxyAuthorizationRequest): Promise<Response> {
  const body = JSON.stringify(request);
  return app.fetch(
    new Request(`http://localhost${PROXY_AUTHORIZATION_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [PROXY_INTERNAL_AUTH_HEADER]: await signProxyAuthorization(KEYRING, body),
      },
      body,
    }),
    env,
  );
}

function bearer(token: string, projectId?: string): ProxyAuthorizationRequest {
  return {
    kind: 'bearer',
    bearer: token,
    proxyOrigin: PROXY_ORIGIN,
    ...(projectId ? { projectId } : {}),
  };
}

async function expectRefusal(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error, message: expect.any(String) });
}

async function prerenderCredential(
  projectId: string,
  issuedBy: string,
  parent: Readonly<{ parentCredentialId: string }> | Readonly<{ sessionId: string }>,
): Promise<string> {
  const { token } = await issueProjectCredential(env.db, {
    projectId,
    issuedBy,
    binding: { kind: 'prerender', ...parent },
    expiresAt: new Date(Date.now() + 300_000),
  });
  return token;
}

describe('POST /internal/authorize-proxy', () => {
  it('only answers the proxy', async () => {
    const body = JSON.stringify(bearer('void_s_x'));
    const call = (headers: Record<string, string>) =>
      app.fetch(
        new Request(`http://localhost${PROXY_AUTHORIZATION_PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body,
        }),
        env,
      );
    await expectRefusal(await call({}), 401, 'internal_auth_required');
    // A MAC under the root key itself, or over a different body, is not the proxy's.
    const root = ProxyKeyring.fromRoot('another-root');
    await expectRefusal(
      await call({ [PROXY_INTERNAL_AUTH_HEADER]: await signProxyAuthorization(root, body) }),
      403,
      'invalid_internal_auth',
    );
    await expectRefusal(
      await call({
        [PROXY_INTERNAL_AUTH_HEADER]: await signProxyAuthorization(KEYRING, `${body} `),
      }),
      403,
      'invalid_internal_auth',
    );
  });

  it('accepts a session with deploy access, alone and for its project', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const { token } = await createTestSession(env.db, user);

    const alone = await authorize(bearer(token));
    expect(alone.status).toBe(200);
    expect(await alone.json()).toEqual({ principal: 'session' });
    const forProject = await authorize(bearer(token, project.id));
    expect(forProject.status).toBe(200);
    expect(await forProject.json()).toEqual({ principal: 'session' });
  });

  it('accepts a collaborator with deploy access and refuses a reader', async () => {
    const owner = await createTestUser(env.db);
    const project = await createTestProject(env.db, owner.id);
    const collaborator = await createTestUser(env.db, 'collaborator', 'github', '2');
    const reader = await createTestUser(env.db, 'reader', 'github', '3');
    await env.db.insert(projectMembers).values([
      {
        project_id: project.id,
        user_id: collaborator.id,
        role: 'collaborator',
        added_by_user_id: owner.id,
      },
      { project_id: project.id, user_id: reader.id, role: 'reader', added_by_user_id: owner.id },
    ]);
    const collaboratorSession = await createTestSession(env.db, collaborator);
    const readerSession = await createTestSession(env.db, reader);

    expect((await authorize(bearer(collaboratorSession.token, project.id))).status).toBe(200);
    await expectRefusal(await authorize(bearer(readerSession.token, project.id)), 403, 'forbidden');
  });

  it('refuses a non-member without saying whether the project exists', async () => {
    const owner = await createTestUser(env.db);
    const project = await createTestProject(env.db, owner.id);
    const stranger = await createTestUser(env.db, 'stranger', 'github', '2');
    const { token } = await createTestSession(env.db, stranger);

    const existing = await authorize(bearer(token, project.id));
    const missing = await authorize(bearer(token, 'proj_000000000999'));
    expect(existing.status).toBe(403);
    expect(await existing.json()).toEqual(await missing.json());
  });

  it('refuses a revoked session and an unknown bearer with distinct codes', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const { token, session } = await createTestSession(env.db, user);
    await revokeHumanSession(env.db, session.id);

    await expectRefusal(await authorize(bearer(token, project.id)), 401, 'session_revoked');
    await expectRefusal(await authorize(bearer(`void_s_${'A'.repeat(43)}`)), 401, 'invalid_token');
  });

  it('refuses an administrator session, which never reaches project data', async () => {
    const user = await createTestUser(
      env.db,
      'administrator',
      'github',
      undefined,
      'free',
      'admin',
    );
    const project = await createTestProject(env.db, user.id);
    await expectRefusal(await authorize(bearer(user.adminJwt, project.id)), 401, 'invalid_token');
  });

  it('refuses a credential without the bindings scope', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const { token } = await createTestCiCredential(env.db, {
      projectId: project.id,
      userId: user.id,
    });
    await expectRefusal(await authorize(bearer(token)), 403, 'credential_scope_missing');
    await expectRefusal(
      await authorize(bearer(token, project.id)),
      403,
      'credential_scope_missing',
    );
  });

  it('grants a prerender credential its own project and refuses it for another', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id, 'own');
    const other = await createTestProject(env.db, user.id, 'other');
    const { session } = await createTestSession(env.db, user);
    const token = await prerenderCredential(project.id, user.id, { sessionId: session.id });

    const alone = await authorize(bearer(token));
    expect(alone.status).toBe(200);
    expect(await alone.json()).toEqual({ principal: 'credential', projectId: project.id });
    await expectRefusal(
      await authorize(bearer(token, other.id)),
      403,
      'credential_project_mismatch',
    );
  });

  it('refuses a prerender credential once its issuer loses deploy access', async () => {
    const owner = await createTestUser(env.db);
    const project = await createTestProject(env.db, owner.id);
    const collaborator = await createTestUser(env.db, 'collaborator', 'github', '2');
    await env.db.insert(projectMembers).values({
      project_id: project.id,
      user_id: collaborator.id,
      role: 'collaborator',
      added_by_user_id: owner.id,
    });
    const { session } = await createTestSession(env.db, collaborator);
    const token = await prerenderCredential(project.id, collaborator.id, { sessionId: session.id });
    expect((await authorize(bearer(token, project.id))).status).toBe(200);

    await env.db.delete(projectMembers).where(eq(projectMembers.user_id, collaborator.id));
    await expectRefusal(
      await authorize(bearer(token, project.id)),
      403,
      'parent_credential_inactive',
    );
  });

  it('checks a generation-0 token, accepting none without a pending rotation', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const legacy = await hmacSignState(project.id, JWT_SECRET);
    await expectRefusal(
      await authorize({ kind: 'generation-zero-token', projectId: project.id, token: legacy }),
      401,
      'invalid_token',
    );
  });
});

describe('prerender credentials through the real proxy', () => {
  async function proxyRun(token: string, projectId: string) {
    const proxyModuleUrl = new URL('../../../proxy/src/index.ts', import.meta.url).href;
    const proxyWorker = (
      (await import(/* @vite-ignore */ proxyModuleUrl)) as {
        default: { fetch(request: Request, env: unknown): Promise<Response> };
      }
    ).default;
    const run = vi.fn(async () => ({ response: 'ok' }));
    const response = await proxyWorker.fetch(
      new Request(`${PROXY_ORIGIN}/ai/run`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ projectId, model: 'test-model', inputs: {} }),
      }),
      {
        // Only the derived proxy keys: the proxy never sees the root.
        PLATFORM_PROXY_KEY: await ProxyKeyring.serialize(JWT_SECRET),
        ROUTING: env.ROUTING,
        AI: {
          run,
          models: vi.fn(async () => []),
          toMarkdown: vi.fn(async () => ({ markdown: '' })),
          gateway: vi.fn(),
        },
        API: {
          fetch: (input: string | Request, init?: RequestInit) =>
            app.fetch(new Request(input, init), env),
        },
      },
    );
    return { response, run };
  }

  it('stops working once the parent credential is revoked', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const build = await createTestBuild(env.db, {
      projectId: project.id,
      userId: user.id,
      status: 'building',
    });
    await createTestBuildCredential(env.db, {
      projectId: project.id,
      userId: user.id,
      buildId: build.id,
    });
    const [parentRow] = await env.db
      .select({ id: projectCredentials.id })
      .from(projectCredentials)
      .where(eq(projectCredentials.build_id, build.id));
    const token = await prerenderCredential(project.id, user.id, {
      parentCredentialId: parentRow.id,
    });

    const before = await proxyRun(token, project.id);
    expect(before.response.status).toBe(200);
    expect(before.run).toHaveBeenCalledOnce();

    await env.db
      .update(projectCredentials)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(projectCredentials.id, parentRow.id));
    const after = await proxyRun(token, project.id);
    expect(after.response.status).toBe(403);
    expect(await after.response.json()).toEqual({
      error: 'parent_credential_inactive',
      message: expect.any(String),
    });
    expect(after.run).not.toHaveBeenCalled();
  });

  it('stops working once the parent session is revoked', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const { session } = await createTestSession(env.db, user);
    const token = await prerenderCredential(project.id, user.id, { sessionId: session.id });

    expect((await proxyRun(token, project.id)).response.status).toBe(200);
    await revokeHumanSession(env.db, session.id);
    const after = await proxyRun(token, project.id);
    expect(after.response.status).toBe(403);
    expect(await after.response.json()).toMatchObject({ error: 'parent_credential_inactive' });
    expect(after.run).not.toHaveBeenCalled();
  });

  it('accepts a session and refuses an invalid bearer before reading the body', async () => {
    const user = await createTestUser(env.db);
    const project = await createTestProject(env.db, user.id);
    const { token } = await createTestSession(env.db, user);
    expect((await proxyRun(token, project.id)).response.status).toBe(200);
    const invalid = await proxyRun(`void_s_${'B'.repeat(43)}`, project.id);
    expect(invalid.response.status).toBe(401);
    expect(await invalid.response.json()).toMatchObject({ error: 'invalid_token' });
  });
});

describe('under Cloudflare Access protection', () => {
  const issuer = 'https://company.cloudflareaccess.com';
  let key: CryptoKey;
  let jwk: Record<string, unknown>;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    key = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), alg: 'RS256', kid: 'company-key', use: 'sig' };
  });

  function assertion(options: { audience: string; subject?: string; service?: boolean }) {
    return new SignJWT({
      type: 'app',
      ...(options.service ? { common_name: 'ci.access' } : { email: 'employee@company.example' }),
    })
      .setIssuer(issuer)
      .setAudience(options.audience)
      .setSubject(options.service ? '' : (options.subject ?? 'employee-1'))
      .setIssuedAt()
      .setExpirationTime('5m')
      .setProtectedHeader({ alg: 'RS256', kid: 'company-key' })
      .sign(key);
  }

  it('requires a human assertion for the proxy origin, matching the session identity', async () => {
    const user = await createTestUser(env.db, 'employee', 'github', '123', 'custom', 'admin');
    await importLegacyAuthentication(env.db, env);
    await env.db.update(platformAuthSettings).set({
      protection: {
        teamDomain: issuer,
        applications: [
          { origin: 'https://api.example.com', audience: 'api-aud' },
          { origin: PROXY_ORIGIN, audience: 'proxy-aud' },
        ],
      },
      admission: { mode: 'company', access: true, connections: [] },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        if (input.toString() === `${issuer}/cdn-cgi/access/certs`) {
          return Response.json({ keys: [jwk] });
        }
        throw new Error('Unexpected outbound request');
      }),
    );
    const project = await createTestProject(env.db, user.id);
    const { token } = await startTestSession(env.db, {
      userId: user.id,
      connectionId: 'github',
      revision: 1,
      generation: 1,
      audience: 'api',
      companyIdentity: { issuer, subject: 'employee-1' },
    });
    const check = async (accessAssertion?: string, proxyOrigin = PROXY_ORIGIN) =>
      authorize({
        kind: 'bearer',
        bearer: token,
        proxyOrigin,
        projectId: project.id,
        ...(accessAssertion ? { accessAssertion } : {}),
      });

    expect((await check(await assertion({ audience: 'proxy-aud' }))).status).toBe(200);
    await expectRefusal(await check(), 403, 'company_identity_required');
    // The API's audience, a service token, another employee, and another origin all fail.
    await expectRefusal(
      await check(await assertion({ audience: 'api-aud' })),
      403,
      'company_identity_required',
    );
    await expectRefusal(
      await check(await assertion({ audience: 'proxy-aud', service: true })),
      403,
      'company_identity_required',
    );
    await expectRefusal(
      await check(await assertion({ audience: 'proxy-aud', subject: 'employee-2' })),
      401,
      'session_revoked',
    );
    await expectRefusal(
      await check(await assertion({ audience: 'proxy-aud' }), 'https://alternate.workers.dev'),
      403,
      'company_identity_required',
    );
  });
});
