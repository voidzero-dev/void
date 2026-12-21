import { and, eq, isNull, sql } from 'drizzle-orm';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { chromium } from 'playwright';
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
import {
  importLegacyAuthentication,
  stageLoginConfiguration,
} from '../../src/auth/configuration.ts';
import { createCodeChallenge } from '../../src/auth/pkce.ts';
import { app } from '../../src/index.ts';
import {
  githubInstallations,
  invitations,
  platformAuthAttempts,
  platformAuthSettings,
  platformHumanSessions,
  platformLoginConnections,
  platformLoginIdentities,
  operatorEvents,
  users,
} from '../../src/schema.ts';
import { getAllowlist, putAllowlist } from '../../src/signup-allowlist.ts';
import { clearTables, createTestUser, setupEnv, startTestSession, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let privateKey: CryptoKey;
let jwk: Record<string, unknown>;
let authorization: URL;
let callbackCount: number;
let operatorToken: string;
let browserAdminCookie: string;
let browserAdminSessionId: string;
let oidcEmail: string | undefined;
let oidcEmailVerified: boolean | undefined;
let oidcGroups: Array<string> | undefined;
const origin = 'https://api.example.com';
const issuer = 'https://identity.login-example.com';
const verifier = 'a'.repeat(64);
beforeAll(async () => {
  env = await setupEnv();
  const keys = await generateKeyPair('ES256', { extractable: true });
  privateKey = keys.privateKey;
  jwk = { ...(await exportJWK(keys.publicKey)), alg: 'ES256', kid: 'login-key', use: 'sig' };
});
afterAll(teardownEnv);
afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
  await clearTables(env.db);
  await env.ROUTING.delete('signup:allowlist');
  await env.ROUTING.delete('signup:enabled');
  const admin = await createTestUser(
    env.db,
    'operator',
    'github',
    'operator-subject',
    'custom',
    'admin',
  );
  await importLegacyAuthentication(env.db, env);
  const human = await startTestSession(env.db, {
    userId: admin.id,
    connectionId: 'github',
    revision: 1,
    generation: 1,
    audience: 'api',
  });
  const elevation = await app.fetch(
    new Request(`${origin}/operator/v1/session`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${human.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    env,
  );
  operatorToken = (await elevation.json<{ token: string }>()).token;
  const browserAdmin = await startTestSession(env.db, {
    userId: admin.id,
    connectionId: 'github',
    revision: 1,
    generation: 1,
    audience: 'admin',
  });
  browserAdminCookie = `admin_token=${browserAdmin.token}`;
  browserAdminSessionId = browserAdmin.session.id;
  await stageLoginConfiguration(
    env.db,
    env,
    { id: 'company', kind: 'oidc', label: 'Company SSO', clientId: 'client', issuer },
    'client-secret',
    null,
  );
  await env.db
    .update(platformLoginConnections)
    .set({ enabled: true, active_revision: 1 })
    .where(eq(platformLoginConnections.id, 'company'));
  callbackCount = 0;
  oidcEmail = 'employee@example.com';
  oidcEmailVerified = true;
  oidcGroups = undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, options?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          response_types_supported: ['code'],
          id_token_signing_alg_values_supported: ['ES256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        });
      }
      if (url === `${issuer}/token`) {
        callbackCount++;
        const body = options?.body as URLSearchParams;
        expect(await createCodeChallenge(body.get('code_verifier')!)).toBe(
          authorization.searchParams.get('code_challenge'),
        );
        expect(body.get('redirect_uri')).toBe(env.AUTH_REDIRECT_URI ?? `${origin}/auth/callback`);
        const idToken = await new SignJWT({
          nonce: authorization.searchParams.get('nonce'),
          ...(oidcEmail === undefined ? {} : { email: oidcEmail }),
          ...(oidcEmailVerified === undefined ? {} : { email_verified: oidcEmailVerified }),
          ...(oidcGroups === undefined ? {} : { groups: oidcGroups }),
        })
          .setIssuer(issuer)
          .setAudience('client')
          .setSubject('employee')
          .setIssuedAt()
          .setExpirationTime('5m')
          .setProtectedHeader({ alg: 'ES256', kid: 'login-key' })
          .sign(privateKey);
        return Response.json({
          token_type: 'Bearer',
          access_token: 'upstream-token',
          id_token: idToken,
        });
      }
      if (url === `${issuer}/keys`) {
        return Response.json({ keys: [jwk] });
      }
      throw new Error('Unexpected outbound request');
    }),
  );
});

/** Start a login with a CLI callback by default. */
async function start(
  provider = 'company',
  options: { redirect?: string; returnErrors?: boolean } = {},
) {
  const url = new URL('/auth/login', origin);
  url.searchParams.set('provider', provider);
  if (options.returnErrors) {
    url.searchParams.set('return_errors', '1');
  }
  url.searchParams.set(
    'redirect',
    options.redirect ?? 'http://localhost:3456/callback?state=cli-state',
  );
  url.searchParams.set('code_challenge', await createCodeChallenge(verifier));
  url.searchParams.set('code_challenge_method', 'S256');
  const response = await app.fetch(new Request(url), env);
  expect(response.status).toBe(302);
  authorization = new URL(response.headers.get('Location')!);
  return {
    state: authorization.searchParams.get('state')!,
    cookie: response.headers.get('Set-Cookie')!.split(';')[0],
  };
}
async function startAdmin() {
  const response = await app.fetch(new Request(`${origin}/admin/login/company`), env);
  expect(response.status).toBe(302);
  authorization = new URL(response.headers.get('Location')!);
  return {
    state: authorization.searchParams.get('state')!,
    cookie: response.headers.get('Set-Cookie')!.split(';')[0],
  };
}

function callback(flow: { state: string; cookie: string }, accept = 'application/json') {
  return app.fetch(
    new Request(`${origin}/auth/callback?code=provider-code&state=${flow.state}`, {
      headers: { Cookie: flow.cookie, Accept: accept },
    }),
    env,
  );
}

/** What a failed login sent back to the CLI's callback. */
function returnedFailure(response: Response) {
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('Location')!);
  expect(location.origin + location.pathname).toBe('http://localhost:3456/callback');
  return Object.fromEntries(location.searchParams);
}

function operator(path: string, body?: unknown) {
  return app.fetch(
    new Request(`${origin}/operator/v1/config/auth${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );
}

function mockGitHubLogin(input: {
  id: number;
  login: string;
  email: string | null;
  emailVerified: boolean;
}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: string | URL | Request) => {
      const url = request.toString();
      if (url === 'https://github.com/login/oauth/access_token') {
        return Response.json({ access_token: 'github-access-token' });
      }
      if (url === 'https://api.github.com/user') {
        return Response.json({ id: input.id, login: input.login, email: input.email });
      }
      if (url === 'https://api.github.com/user/emails') {
        return Response.json(
          input.email ? [{ email: input.email, primary: true, verified: input.emailVerified }] : [],
        );
      }
      throw new Error(`Unexpected GitHub request: ${url}`);
    }),
  );
}

describe('configured platform login routes', () => {
  async function ordinarySession() {
    const user = await createTestUser(env.db, 'ordinary', 'github', 'ordinary-id');
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: 'github',
      issuer: 'https://github.com',
      subject: 'ordinary-id',
    });
    const human = await startTestSession(env.db, {
      userId: user.id,
      connectionId: 'github',
      revision: 1,
      generation: 1,
      audience: 'api',
    });
    return { user, ...human };
  }
  async function launchLink(token: string, connectionId = 'company') {
    return app.fetch(
      new Request(origin + '/auth/link', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId }),
      }),
      env,
    );
  }
  it(
    'confirms a real native linking form while withholding OAuth callback details',
    async () => {
      const human = await ordinarySession();
      const browser = await chromium.launch();
      const submissions: Array<{
        origin: string | undefined;
        referrer: string | undefined;
        status: number;
      }> = [];
      let suppressOrigin = true;
      try {
        const context = await browser.newContext();
        await context.addCookies([
          {
            name: 'void_account_session',
            value: human.linkToken,
            url: origin,
            secure: true,
            httpOnly: true,
          },
        ]);
        const page = await context.newPage();
        await page.route('**/*', async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin === issuer && url.pathname === '/authorize') {
            authorization = url;
            await route.fulfill({
              contentType: 'text/html',
              body: '<h1>Local identity provider</h1>',
            });
            return;
          }
          if (url.origin !== origin) {
            await route.abort();
            return;
          }
          const headers = await request.allHeaders();
          const response = await app.fetch(
            new Request(request.url(), {
              method: request.method(),
              headers,
              ...(request.method() === 'POST' ? { body: request.postData() ?? '' } : {}),
            }),
            env,
          );
          if (request.method() === 'POST') {
            submissions.push({
              origin: headers.origin,
              referrer: headers.referer,
              status: response.status,
            });
          }
          const responseHeaders = Object.fromEntries(response.headers);
          if (response.status === 302) {
            authorization = new URL(response.headers.get('Location')!);
            delete responseHeaders.location;
            await route.fulfill({
              status: 200,
              headers: responseHeaders,
              body: '<h1>Local provider handoff</h1>',
            });
            return;
          }
          if (url.pathname === '/auth/callback') {
            expect(response.headers.get('Referrer-Policy')).toBe('strict-origin');
            if (suppressOrigin) {
              responseHeaders['referrer-policy'] = 'no-referrer';
            }
          }
          await route.fulfill({
            status: response.status,
            headers: responseHeaders,
            body: (Buffer as BufferConstructor).from(await response.arrayBuffer()),
          });
        });
        async function confirmInBrowser() {
          const launch = await launchLink(human.token);
          expect(launch.status).toBe(200);
          await page.goto((await launch.json<{ url: string }>()).url);
          await page.goto(authorization.href);
          await page.goto(
            `${origin}/auth/callback?code=provider-code&state=${authorization.searchParams.get('state')}`,
          );
          await page.getByRole('heading', { name: 'Link this login method?' }).waitFor();
          await Promise.all([
            page.waitForURL(`${origin}/auth/link/confirm`),
            page.getByRole('button', { name: 'Link this identity' }).click(),
          ]);
        }
        await confirmInBrowser();
        expect(submissions).toEqual([{ origin: 'null', referrer: undefined, status: 400 }]);
        expect(
          await env.db
            .select()
            .from(platformLoginIdentities)
            .where(eq(platformLoginIdentities.connection_id, 'company')),
        ).toHaveLength(0);
        suppressOrigin = false;
        await confirmInBrowser();
        expect(submissions.at(-1)).toEqual({ origin, referrer: `${origin}/`, status: 200 });
        expect(
          await env.db
            .select()
            .from(platformLoginIdentities)
            .where(eq(platformLoginIdentities.connection_id, 'company')),
        ).toMatchObject([{ user_id: human.user.id, subject: 'employee' }]);
      } finally {
        await browser.close();
      }
    },
    // Launching Chromium alone can take longer than the default under a full parallel run.
    30_000,
  );
  it('links an ordinary account only after recent login, provider proof, and explicit browser confirmation', async () => {
    const human = await ordinarySession();
    const launch = await launchLink(human.token);
    expect(launch.status).toBe(200);
    const launchUrl = (await launch.json<{ url: string }>()).url;
    expect((await app.fetch(new Request(launchUrl), env)).status).toBe(401);
    const retry = await launchLink(human.token);
    const start = await app.fetch(
      new Request((await retry.json<{ url: string }>()).url, {
        headers: { Cookie: 'void_account_session=' + human.linkToken },
      }),
      env,
    );
    authorization = new URL(start.headers.get('Location')!);
    const response = await callback({
      state: authorization.searchParams.get('state')!,
      cookie: start.headers.get('Set-Cookie')!.split(';')[0],
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('employee@example.com');
    expect(
      await env.db
        .select()
        .from(platformLoginIdentities)
        .where(eq(platformLoginIdentities.connection_id, 'company')),
    ).toHaveLength(0);
    const cookie = response.headers
      .getSetCookie()
      .find((value) => value.startsWith('void_link_confirm='))!
      .split(';')[0];
    const confirm = (originHeader: string) =>
      app.fetch(
        new Request(origin + '/auth/link/confirm', {
          method: 'POST',
          headers: {
            Cookie: cookie,
            Origin: originHeader,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'confirm=yes',
        }),
        env,
      );
    expect((await confirm('https://evil.example')).status).toBe(400);
    expect((await confirm(origin)).status).toBe(200);
    expect(
      await env.db
        .select()
        .from(platformLoginIdentities)
        .where(eq(platformLoginIdentities.connection_id, 'company')),
    ).toMatchObject([{ user_id: human.user.id, subject: 'employee' }]);
    expect((await confirm(origin)).status).toBe(400);
  });
  it('rejects old or revoked sessions and never tests a disabled method for an ordinary user', async () => {
    const human = await ordinarySession();
    await env.db
      .update(platformHumanSessions)
      .set({ created_at: new Date(Date.now() - 660_000).toISOString() })
      .where(eq(platformHumanSessions.id, human.session.id));
    expect((await launchLink(human.token)).status).toBe(401);
    await env.db
      .update(platformHumanSessions)
      .set({ created_at: new Date().toISOString() })
      .where(eq(platformHumanSessions.id, human.session.id));
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'company'));
    expect((await launchLink(human.token)).status).toBe(404);
    await env.db
      .update(platformHumanSessions)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(platformHumanSessions.id, human.session.id));
    expect((await launchLink(human.token)).status).toBe(401);
  });
  it.each(['revoked', 'expired', 'disabled', 'claimed'] as const)(
    'rejects an ordinary link when authority changes before confirmation: %s',
    async (reason) => {
      const human = await ordinarySession();
      const launch = await launchLink(human.token);
      const start = await app.fetch(
        new Request((await launch.json<{ url: string }>()).url, {
          headers: { Cookie: 'void_account_session=' + human.linkToken },
        }),
        env,
      );
      authorization = new URL(start.headers.get('Location')!);
      const response = await callback({
        state: authorization.searchParams.get('state')!,
        cookie: start.headers.get('Set-Cookie')!.split(';')[0],
      });
      expect(response.status).toBe(200);
      const cookie = response.headers
        .getSetCookie()
        .find((value) => value.startsWith('void_link_confirm='))!
        .split(';')[0];
      let otherId: string | undefined;
      if (reason === 'revoked') {
        await env.db
          .update(platformHumanSessions)
          .set({ revoked_at: new Date().toISOString() })
          .where(eq(platformHumanSessions.id, human.session.id));
      }
      if (reason === 'expired') {
        await env.db
          .update(platformHumanSessions)
          .set({ created_at: new Date(Date.now() - 660_000).toISOString() })
          .where(eq(platformHumanSessions.id, human.session.id));
      }
      if (reason === 'disabled') {
        await env.db
          .update(platformLoginConnections)
          .set({ enabled: false })
          .where(eq(platformLoginConnections.id, 'company'));
      }
      if (reason === 'claimed') {
        const other = await createTestUser(env.db, 'other', 'google', 'other-id');
        otherId = other.id;
        await env.db.insert(platformLoginIdentities).values({
          id: crypto.randomUUID(),
          user_id: other.id,
          connection_id: 'company',
          issuer,
          subject: 'employee',
        });
      }
      const confirm = await app.fetch(
        new Request(origin + '/auth/link/confirm', {
          method: 'POST',
          headers: {
            Cookie: cookie,
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'confirm=yes',
        }),
        env,
      );
      expect(confirm.status).toBe(reason === 'revoked' || reason === 'expired' ? 401 : 409);
      const identities = await env.db
        .select()
        .from(platformLoginIdentities)
        .where(eq(platformLoginIdentities.connection_id, 'company'));
      expect(identities).toEqual(
        reason === 'claimed' ? [expect.objectContaining({ user_id: otherId })] : [],
      );
    },
  );
  it('returns a browser administrator to review their verified identity without silently linking it', async () => {
    const launch = await app.fetch(
      new Request(`${origin}/admin/config/auth/connections/company/test`, {
        method: 'POST',
        headers: { Cookie: browserAdminCookie, Origin: origin },
      }),
      env,
    );
    expect(launch.status).toBe(302);
    const start = await app.fetch(
      new Request(launch.headers.get('Location')!, { headers: { Cookie: browserAdminCookie } }),
      env,
    );
    authorization = new URL(start.headers.get('Location')!);
    const response = await callback({
      state: authorization.searchParams.get('state')!,
      cookie: `${browserAdminCookie}; ${start.headers.get('Set-Cookie')!.split(';')[0]}`,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toContain('/admin/config/auth?test=');
    const page = await app.fetch(
      new Request(new URL(response.headers.get('Location')!, origin), {
        headers: { Cookie: browserAdminCookie },
      }),
      env,
    );
    expect(await page.text()).toContain('employee@example.com');
    expect(
      await env.db
        .select()
        .from(platformLoginIdentities)
        .where(eq(platformLoginIdentities.connection_id, 'company')),
    ).toHaveLength(0);
  });
  it('accepts a pending invitation only after a successful managed login with verified email', async () => {
    await env.db.insert(invitations).values({
      id: 'managed-invitation',
      email: 'employee@example.com',
      invited_by: 'installation-administrator',
    });
    expect((await callback(await start())).status).toBe(302);
    expect((await env.db.select().from(invitations))[0]).toMatchObject({
      status: 'accepted',
      accepted_by: expect.any(String),
      accepted_at: expect.any(String),
    });
  });
  it.each([
    { label: 'missing', email: undefined, verified: true },
    { label: 'unverified', email: 'employee@example.com', verified: false },
  ])('does not accept an invitation for $label provider email', async ({ email, verified }) => {
    oidcEmail = email;
    oidcEmailVerified = verified;
    await env.db.update(platformAuthSettings).set({ admission: { mode: 'public' } });
    await env.db.insert(invitations).values({
      id: 'unverified-managed-invitation',
      email: 'employee@example.com',
      invited_by: 'installation-administrator',
    });
    expect((await callback(await start())).status).toBe(302);
    expect((await env.db.select().from(invitations))[0]).toMatchObject({
      status: 'pending',
      accepted_by: null,
      accepted_at: null,
    });
  });
  it('does not accept an invitation through an implicit verified-email account match', async () => {
    const existing = await createTestUser(env.db, 'existing-account', 'google', 'existing-subject');
    await env.db
      .update(users)
      .set({ email: 'employee@example.com' })
      .where(eq(users.id, existing.id));
    await env.db.insert(invitations).values({
      id: 'implicit-merge-invitation',
      email: 'employee@example.com',
      invited_by: 'installation-administrator',
    });
    expect((await callback(await start())).status).toBe(409);
    expect((await env.db.select().from(invitations))[0]).toMatchObject({
      status: 'pending',
      accepted_by: null,
      accepted_at: null,
    });
  });
  it('admits an ordinary OIDC user without email by exact connection and subject', async () => {
    oidcEmail = undefined;
    oidcEmailVerified = undefined;
    await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
    await putAllowlist(env.ROUTING, [
      { type: 'identity', connectionId: 'company', subject: 'employee' },
    ]);

    expect((await callback(await start())).status).toBe(302);
    const created = (await env.db.select().from(users)).find((user) => user.login === 'employee');
    expect(created).toMatchObject({ email: null, role: 'user', provider: 'oidc:company' });
  });
  it.each([
    {
      label: 'wrong connection',
      entry: { type: 'identity', connectionId: 'github', subject: 'employee' } as const,
    },
    {
      label: 'subject case change',
      entry: { type: 'identity', connectionId: 'company', subject: 'Employee' } as const,
    },
    {
      label: 'wrong subject',
      entry: { type: 'identity', connectionId: 'company', subject: 'employee-2' } as const,
    },
    {
      label: 'matching verified email only',
      entry: {
        type: 'identity',
        connectionId: 'company',
        subject: 'employee@example.com',
      } as const,
    },
  ])('denies restricted signup for $label', async ({ entry }) => {
    await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
    await putAllowlist(env.ROUTING, [entry]);

    expect(returnedFailure(await callback(await start()))).toMatchObject({
      error: 'signup_restricted',
    });
    expect(await env.db.select().from(users)).toHaveLength(1);
  });
  it('refuses new accounts through a group-less OIDC login an older company policy trusts', async () => {
    // Saved before company admission required OIDC groups; writes now refuse this policy.
    await env.db
      .update(platformAuthSettings)
      .set({ admission: { mode: 'company', connections: ['company'], access: false } });

    const refused = await callback(await start());
    expect(returnedFailure(refused)).toMatchObject({
      error: 'signup_restricted',
      error_description:
        'Company signup through Company SSO needs a required group. An administrator can add one in its settings under Authentication.',
    });
    expect(await env.db.select().from(users)).toHaveLength(1);

    const existing = await createTestUser(env.db, 'existing-employee', 'oidc:company', 'employee');
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: existing.id,
      connection_id: 'company',
      issuer,
      subject: 'employee',
    });
    expect((await callback(await start())).status).toBe(302);
    expect(await env.db.select().from(users)).toHaveLength(2);
  });
  it('does not let an identity grant bypass the connection group restriction', async () => {
    await stageLoginConfiguration(
      env.db,
      env,
      {
        id: 'company',
        kind: 'oidc',
        label: 'Company SSO',
        clientId: 'client',
        issuer,
        requiredGroups: ['engineering'],
      },
      'client-secret',
      1,
    );
    await env.db
      .update(platformLoginConnections)
      .set({ active_revision: 2 })
      .where(eq(platformLoginConnections.id, 'company'));
    await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
    await putAllowlist(env.ROUTING, [
      { type: 'identity', connectionId: 'company', subject: 'employee' },
    ]);
    oidcGroups = ['sales'];

    expect((await callback(await start())).status).toBe(400);
    expect(await env.db.select().from(users)).toHaveLength(1);

    const existing = await createTestUser(
      env.db,
      'existing-subject-user',
      'oidc:company',
      'employee',
    );
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: existing.id,
      connection_id: 'company',
      issuer,
      subject: 'employee',
    });
    expect((await callback(await start())).status).toBe(400);
  });
  describe('refusing an existing account at sign-in', () => {
    async function memberSessions() {
      const [member] = await env.db.select().from(users).where(eq(users.role, 'user'));
      return (
        env.db
          .select()
          .from(platformHumanSessions)
          // The account-link session a browser keeps after signing in is a child of each login.
          .where(
            and(
              eq(platformHumanSessions.user_id, member.id),
              isNull(platformHumanSessions.parent_id),
            ),
          )
      );
    }

    it('ends its sessions once the company login no longer reports a required group', async () => {
      await stageLoginConfiguration(
        env.db,
        env,
        {
          id: 'company',
          kind: 'oidc',
          label: 'Company SSO',
          clientId: 'client',
          issuer,
          requiredGroups: ['engineering'],
        },
        'client-secret',
        1,
      );
      await env.db
        .update(platformLoginConnections)
        .set({ active_revision: 2 })
        .where(eq(platformLoginConnections.id, 'company'));
      await env.db
        .update(platformAuthSettings)
        .set({ admission: { mode: 'company', access: false, connections: ['company'] } });
      oidcGroups = ['engineering'];
      expect((await callback(await start())).status).toBe(302);
      expect(await memberSessions()).toMatchObject([{ revoked_at: null }]);

      oidcGroups = ['sales'];
      expect((await callback(await start())).status).toBe(400);
      const [session] = await memberSessions();
      expect(session.revoked_at).not.toBeNull();
    });

    it('ends its sessions once the grant that admitted it is removed', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
      await putAllowlist(env.ROUTING, [
        { type: 'identity', connectionId: 'company', subject: 'employee' },
      ]);
      expect((await callback(await start())).status).toBe(302);

      await putAllowlist(env.ROUTING, []);
      const refused = await callback(await start());
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain('no longer approved');
      const [session] = await memberSessions();
      expect(session.revoked_at).not.toBeNull();
    });
  });
  describe('accounts the saved rules no longer admit', () => {
    function signup(path: string, body?: Record<string, unknown>) {
      return app.fetch(
        new Request(`${origin}/operator/v1/signup${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        env,
      );
    }
    function adminForm(path: string, fields: Record<string, string>) {
      return app.fetch(
        new Request(`${origin}/admin/signup-control${path}`, {
          method: 'POST',
          headers: {
            Cookie: browserAdminCookie,
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams(fields).toString(),
        }),
        env,
      );
    }
    function confirmation(html: string) {
      const values = [...html.matchAll(/<input type="hidden" name="confirm" value="([^"]+)"/g)];
      expect(values).toHaveLength(1);
      return values[0][1];
    }

    type Refusals = { refusedAtNextSignIn: { total: number; accounts: Array<{ login: string }> } };

    it('names an account that joined while signup was open before restricting signup refuses it', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'public' } });
      expect((await callback(await start())).status).toBe(302);
      const [member] = await env.db.select().from(users).where(eq(users.role, 'user'));

      const preview = await (await signup('/restrict', { dryRun: true })).json<Refusals>();
      expect(preview.refusedAtNextSignIn).toEqual({
        total: 1,
        accounts: [{ id: member.id, login: member.login, email: member.email }],
      });
      expect((await signup('/restrict', {})).status).toBe(200);
      // An upgraded installation already in restricted mode shows the same accounts.
      expect((await (await signup('')).json<Refusals>()).refusedAtNextSignIn.total).toBe(1);
      const access = await app.fetch(
        new Request(`${origin}/admin/signup-control`, { headers: { Cookie: browserAdminCookie } }),
        env,
      );
      expect(await access.text()).toContain('1 existing account is no longer admitted');

      const refused = await callback(await start());
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain('no longer approved');
      // Refused once, the account stays listed until a grant admits it.
      await putAllowlist(env.ROUTING, [
        { type: 'identity', connectionId: 'company', subject: 'employee' },
      ]);
      expect((await (await signup('')).json<Refusals>()).refusedAtNextSignIn.total).toBe(0);
    }, 30_000);

    it('names the accounts a grant removal would refuse, on the CLI and the Access page', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
      const grant = { type: 'identity', connectionId: 'company', subject: 'employee' } as const;
      await putAllowlist(env.ROUTING, [grant]);
      expect((await callback(await start())).status).toBe(302);
      const [member] = await env.db.select().from(users).where(eq(users.role, 'user'));

      const preview = await (
        await signup('/disallow', { ...grant, dryRun: true })
      ).json<Refusals>();
      expect(preview.refusedAtNextSignIn.accounts).toMatchObject([{ login: member.login }]);

      const review = await adminForm('/delete', grant);
      expect(review.status).toBe(200);
      const page = await review.text();
      expect(page).toContain('1 existing account will lose access');
      expect(page).toContain(`/admin/users/${member.id}`);
      // Nothing changes until the administrator confirms.
      expect(await getAllowlist(env.ROUTING)).toHaveLength(1);

      expect((await adminForm('/delete', { ...grant, confirm: confirmation(page) })).status).toBe(
        302,
      );
      expect(await getAllowlist(env.ROUTING)).toHaveLength(0);
    }, 30_000);

    it('asks again if someone signs up while the administrator reviews the policy', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'public' } });
      await createTestUser(env.db, 'existing');
      const [settings] = await env.db.select().from(platformAuthSettings);
      const fields = { revision: String(settings.revision), mode: 'restricted' };
      const original = await (await adminForm('/policy', fields)).text();
      expect(original).toContain('1 existing account will lose access');

      expect((await callback(await start())).status).toBe(302);
      const response = await adminForm('/policy', { ...fields, confirm: confirmation(original) });
      expect(response.status).toBe(200);
      const refreshed = await response.text();
      expect(refreshed).toContain('2 existing accounts will lose access');
      expect(refreshed).toContain('employee@example.com');
      expect((await env.db.select().from(platformAuthSettings))[0]).toEqual(settings);

      const save = await adminForm('/policy', { ...fields, confirm: confirmation(refreshed) });
      expect(save.status).toBe(302);
      expect((await env.db.select().from(platformAuthSettings))[0].admission.mode).toBe(
        'restricted',
      );
    }, 30_000);

    it('checks accounts beyond the first 100 even when the number losing access stays the same', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
      const grant = { type: 'email', pattern: '*@example.org' } as const;
      await putAllowlist(env.ROUTING, [grant]);
      await env.db.insert(users).values(
        Array.from({ length: 101 }, (_, index) => ({
          id: `member-${index}`,
          provider: 'github',
          provider_id: String(index),
          login: `member-${String(index).padStart(3, '0')}`,
          email: `member-${index}@example.org`,
        })),
      );
      const original = await (await adminForm('/delete', grant)).text();
      expect(original).toContain('101 existing accounts will lose access');
      expect(original).not.toContain('member-100@example.org');
      await env.db.delete(users).where(eq(users.id, 'member-100'));
      const replacement = await createTestUser(env.db, 'replacement');
      await env.db
        .update(users)
        .set({ email: 'replacement@example.org' })
        .where(eq(users.id, replacement.id));

      const response = await adminForm('/delete', { ...grant, confirm: confirmation(original) });
      expect(response.status).toBe(200);
      const refreshed = await response.text();
      expect(refreshed).toContain('101 existing accounts will lose access');
      expect(confirmation(refreshed)).not.toBe(confirmation(original));
      expect(await getAllowlist(env.ROUTING)).toEqual([grant]);
      expect(
        (await adminForm('/delete', { ...grant, confirm: confirmation(refreshed) })).status,
      ).toBe(302);
      expect(await getAllowlist(env.ROUTING)).toEqual([]);
    }, 30_000);

    it('rejects a signup policy save if someone joined between validation and the write', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'public' } });
      const [settings] = await env.db.select().from(platformAuthSettings);
      // Complete a signup as the audit intent is persisted, before the policy transaction starts.
      await env.db.execute(sql`CREATE FUNCTION join_before_save() RETURNS trigger AS $$
        BEGIN
          INSERT INTO users (id, login, provider_id) VALUES ('late', 'late', 'late');
          RETURN NEW;
        END;
      $$ LANGUAGE plpgsql`);
      try {
        await env.db.execute(sql`CREATE TRIGGER signup_during_save AFTER INSERT ON operator_events
          FOR EACH ROW WHEN (NEW.action = 'config/auth/admission') EXECUTE FUNCTION join_before_save()`);
        const save = await adminForm('/policy', {
          revision: String(settings.revision),
          mode: 'restricted',
        });
        expect(save.status).toBe(409);
        expect((await env.db.select().from(platformAuthSettings))[0]).toEqual(settings);
      } finally {
        await env.db.execute(sql`DROP FUNCTION join_before_save() CASCADE`);
      }
    });

    it('asks before an Access page policy change that refuses existing accounts', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'public' } });
      expect((await callback(await start())).status).toBe(302);
      const [settings] = await env.db.select().from(platformAuthSettings);
      const fields = { revision: String(settings.revision), mode: 'restricted' };

      const review = await adminForm('/policy', fields);
      expect(review.status).toBe(200);
      const page = await review.text();
      expect(page).toContain('This signup policy leaves nothing that admits');
      // The Authentication page saves the same policy through its own form.
      const authReview = await app.fetch(
        new Request(`${origin}/admin/config/auth/admission`, {
          method: 'POST',
          headers: {
            Cookie: browserAdminCookie,
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams(fields).toString(),
        }),
        env,
      );
      expect(authReview.status).toBe(200);
      expect(await authReview.text()).toContain('href="/admin/config/auth"');
      expect((await env.db.select().from(platformAuthSettings))[0].admission).toEqual({
        mode: 'public',
      });

      expect((await adminForm('/policy', { ...fields, confirm: confirmation(page) })).status).toBe(
        302,
      );
      expect((await env.db.select().from(platformAuthSettings))[0].admission).toEqual({
        mode: 'restricted',
      });
    }, 30_000);
  });
  it('backfills a GitHub App installation after successful managed GitHub login', async () => {
    const user = await createTestUser(env.db, 'github-user', 'github', '4242');
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: 'github',
      issuer: 'https://github.com',
      subject: '4242',
    });
    await env.db.insert(githubInstallations).values({
      id: 'managed-login-installation',
      installation_id: '424200',
      user_id: null,
      account_login: 'github-user',
      account_id: '4242',
      account_type: 'User',
    });
    mockGitHubLogin({
      id: 4242,
      login: 'github-user',
      email: 'github-user@example.com',
      emailVerified: true,
    });
    expect((await callback(await start('github'))).status).toBe(302);
    expect((await env.db.select().from(githubInstallations))[0]?.user_id).toBe(user.id);
  });
  it('does not hand an Enterprise installation to a GitHub user with the same account id', async () => {
    const user = await createTestUser(env.db, 'github-user', 'github', '4343');
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: 'github',
      issuer: 'https://github.com',
      subject: '4343',
    });
    // GitHub reports an installation on an enterprise account whose numeric id
    // happens to equal this user's GitHub id.
    const webhookSecret = 'test-webhook-secret';
    const body = JSON.stringify({
      action: 'created',
      installation: {
        id: 434_300,
        account: { login: 'acme-enterprise', id: 4343, type: 'Enterprise' },
        repository_selection: 'all',
      },
    });
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(webhookSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const digest = new Uint8Array(
      await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)),
    );
    const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const signature = `sha256=${hex}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const webhook = await app.fetch(
      new Request(`${origin}/webhooks/github`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'installation',
          'X-Hub-Signature-256': signature,
        },
        body,
      }),
      { ...env, GITHUB_WEBHOOK_SECRET: webhookSecret },
    );
    expect(webhook.status).toBe(200);
    warn.mockRestore();

    mockGitHubLogin({
      id: 4343,
      login: 'github-user',
      email: 'github-user@example.com',
      emailVerified: true,
    });
    expect((await callback(await start('github'))).status).toBe(302);
    const installations = await env.db.select().from(githubInstallations);
    expect(installations.filter((row) => row.user_id === user.id)).toEqual([]);
  });

  it('names the cause of a failed GitHub sign-in without logging provider details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: string | URL | Request) => {
        if (request.toString() === 'https://github.com/login/oauth/access_token') {
          return Response.json({
            error: 'incorrect_client_credentials',
            error_description: 'The client_id and/or client_secret passed are incorrect.',
          });
        }
        throw new Error(`Unexpected GitHub request: ${request.toString()}`);
      }),
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const flow = await start('github');
    const page = await app.fetch(
      new Request(`${origin}/auth/callback?code=provider-code&state=${flow.state}`, {
        headers: { Cookie: flow.cookie, Accept: 'text/html' },
      }),
      env,
    );
    expect(page.status).toBe(400);
    const html = await page.text();
    expect(html).toContain('GitHub rejected this platform’s client ID or client secret.');
    expect(html).toContain('Error code: github_incorrect_client_credentials');
    expect(html).toContain(`Callback URL: ${origin}/auth/callback`);
    expect(html).not.toContain('void platform repair');
    expect(errors).toHaveBeenCalledWith('[auth] login failed', {
      code: 'github_incorrect_client_credentials',
      purpose: 'login',
      connectionId: 'github',
    });
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain('test-github-client-secret');
    expect(logged).not.toContain('passed are incorrect');

    const api = await callback(await start('github'));
    expect(api.status).toBe(400);
    expect(await api.json()).toMatchObject({
      error: 'login_failed',
      code: 'github_incorrect_client_credentials',
    });

    const cli = await callback(await start('github', { returnErrors: true }), 'text/html');
    expect(returnedFailure(cli)).toEqual({
      state: 'cli-state',
      error: 'github_incorrect_client_credentials',
      error_description: [
        'GitHub rejected this platform’s client ID or client secret.',
        'Error code: github_incorrect_client_credentials',
        `Callback URL: ${origin}/auth/callback`,
      ].join('\n'),
    });

    const denied = await start('github');
    const cancelled = await app.fetch(
      new Request(`${origin}/auth/callback?error=access_denied&state=${denied.state}`, {
        headers: { Cookie: denied.cookie },
      }),
      env,
    );
    expect(await cancelled.json()).toMatchObject({ code: 'login_denied' });
    errors.mockRestore();
  });
  it('backfills a GitHub App installation after explicit managed identity linking', async () => {
    const user = await createTestUser(env.db, 'oidc-user', 'oidc:company', 'oidc-user-subject');
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: 'company',
      issuer,
      subject: 'oidc-user-subject',
    });
    const human = await startTestSession(env.db, {
      userId: user.id,
      connectionId: 'company',
      revision: 1,
      generation: 1,
      audience: 'api',
    });
    await env.db.insert(githubInstallations).values({
      id: 'managed-link-installation',
      installation_id: '515000',
      user_id: null,
      account_login: 'linked-github-user',
      account_id: '5150',
      account_type: 'User',
    });
    mockGitHubLogin({
      id: 5150,
      login: 'linked-github-user',
      email: 'linked@example.com',
      emailVerified: true,
    });
    const launch = await launchLink(human.token, 'github');
    expect(launch.status).toBe(200);
    const providerStart = await app.fetch(
      new Request((await launch.json<{ url: string }>()).url, {
        headers: { Cookie: `void_account_session=${human.linkToken}` },
      }),
      env,
    );
    authorization = new URL(providerStart.headers.get('Location')!);
    const completed = await callback({
      state: authorization.searchParams.get('state')!,
      cookie: providerStart.headers.get('Set-Cookie')!.split(';')[0],
    });
    expect(completed.status).toBe(200);
    const confirmationCookie = completed.headers
      .getSetCookie()
      .find((value) => value.startsWith('void_link_confirm='))!
      .split(';')[0];
    const confirmed = await app.fetch(
      new Request(`${origin}/auth/link/confirm`, {
        method: 'POST',
        headers: {
          Cookie: confirmationCookie,
          Origin: origin,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'confirm=yes',
      }),
      env,
    );
    expect(confirmed.status).toBe(200);
    expect((await env.db.select().from(githubInstallations))[0]?.user_id).toBe(user.id);
  });
  it('publishes only enabled named methods without exposing provider configuration or credentials', async () => {
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'google'));
    const response = await app.fetch(new Request(`${origin}/.well-known/void-platform`), env);
    const discovery = await response.json();
    expect(discovery).toMatchObject({
      schemaVersion: 3,
      authenticationProviders: ['company', 'github'],
      authentication: {
        protectedByAccess: false,
        methods: [
          { id: 'company', kind: 'oidc', label: 'Company SSO' },
          { id: 'github', kind: 'github', label: 'GitHub' },
        ],
      },
    });
    expect(JSON.stringify(discovery)).not.toContain(issuer);
    expect(JSON.stringify(discovery)).not.toContain('client-secret');
    expect(JSON.stringify(discovery)).not.toContain('ciphertext');
  });
  it('redirects a dashboard login with a single-use code that only the dashboard exchange redeems', async () => {
    const dashboard = 'https://dashboard.example.com';
    const previous = env.DASHBOARD_URL;
    env.DASHBOARD_URL = dashboard;
    try {
      const url = new URL('/auth/login', origin);
      url.searchParams.set('provider', 'company');
      url.searchParams.set('redirect', `${dashboard}/auth/callback?login_nonce=dashboard-nonce`);
      const started = await app.fetch(new Request(url), env);
      expect(started.status).toBe(302);
      authorization = new URL(started.headers.get('Location')!);
      const response = await callback({
        state: authorization.searchParams.get('state')!,
        cookie: started.headers.get('Set-Cookie')!.split(';')[0],
      });
      expect(response.status).toBe(302);
      const location = new URL(response.headers.get('Location')!);
      expect(location.origin + location.pathname).toBe(`${dashboard}/auth/callback`);
      expect(location.searchParams.get('login_nonce')).toBe('dashboard-nonce');
      expect(location.searchParams.has('token')).toBe(false);
      const redeem = () =>
        app.fetch(
          new Request(`${origin}/auth/exchange`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: location.searchParams.get('code') }),
          }),
          env,
        );
      const redeemed = await redeem();
      expect(redeemed.status).toBe(200);
      expect((await redeemed.json<{ token: string }>()).token).toMatch(/^void_s_/);
      expect((await redeem()).status).toBe(400);

      // A CLI login's code needs its PKCE verifier, so the dashboard exchange refuses it.
      const cli = await callback(await start());
      const cliCode = new URL(cli.headers.get('Location')!).searchParams.get('code');
      const refused = await app.fetch(
        new Request(`${origin}/auth/exchange`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: cliCode }),
        }),
        env,
      );
      expect(refused.status).toBe(400);
    } finally {
      env.DASHBOARD_URL = previous;
    }
  });
  it('completes OIDC browser authentication and a separate one-time PKCE CLI exchange', async () => {
    const flow = await start();
    const response = await callback(flow);
    expect(response.status).toBe(302);
    const redirected = new URL(response.headers.get('Location')!);
    expect(redirected.searchParams.has('token')).toBe(false);
    const exchange = () =>
      app.fetch(
        new Request(`${origin}/auth/cli/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: redirected.searchParams.get('code'),
            state: 'cli-state',
            code_verifier: verifier,
          }),
        }),
        env,
      );
    const tokenResponse = await exchange();
    expect(tokenResponse.status).toBe(200);
    const { token } = await tokenResponse.json<{ token: string }>();
    const whoami = await app.fetch(
      new Request(`${origin}/me`, { headers: { Authorization: `Bearer ${token}` } }),
      env,
    );
    expect(whoami.status).toBe(200);
    expect((await exchange()).status).toBe(400);
    expect((await callback(flow)).status).toBe(400);
    expect(callbackCount).toBe(1);
  });

  describe('where to show a login failure', () => {
    it('returns a restricted signup to the CLI with its state and the reason', async () => {
      await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });

      const response = await callback(
        await start('company', { returnErrors: true }),
        'text/html,application/xhtml+xml',
      );
      expect(returnedFailure(response)).toEqual({
        state: 'cli-state',
        error: 'signup_restricted',
        error_description: 'This identity is not approved to join the platform.',
      });
      expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
      expect(await env.db.select().from(users)).toHaveLength(1);
    });

    it('returns a login method that changed and a failure without a known cause', async () => {
      const changed = await start('company', { returnErrors: true });
      await env.db
        .update(platformLoginConnections)
        .set({ enabled: false })
        .where(eq(platformLoginConnections.id, 'company'));
      expect(returnedFailure(await callback(changed, 'text/html'))).toMatchObject({
        error: 'login_changed',
        error_description: 'The login method changed. Start a new login.',
      });

      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('connect ECONNREFUSED 10.0.0.1');
        }),
      );
      const unexpected = await callback(await start('github', { returnErrors: true }), 'text/html');
      expect(returnedFailure(unexpected)).toEqual({
        state: 'cli-state',
        error: 'unexpected',
        error_description:
          'Login could not be completed. Start a new login or check the provider configuration.',
      });
      errors.mockRestore();
    });

    it('tells the CLI how to sign in when the email belongs to an existing account', async () => {
      const existing = await createTestUser(env.db, 'existing-employee', 'github', 'existing-id');
      await env.db.update(users).set({ email: oidcEmail }).where(eq(users.id, existing.id));

      const response = await callback(await start('company', { returnErrors: true }), 'text/html');
      expect(returnedFailure(response)).toMatchObject({
        error: 'identity_link_required',
        error_description:
          'This email belongs to an existing account. Sign in again with the GitHub or Google account you used before.',
      });
    });

    it('keeps the page for an older CLI, except for the one failure it understands', async () => {
      const denied = await start('github');
      const page = await app.fetch(
        new Request(`${origin}/auth/callback?error=access_denied&state=${denied.state}`, {
          headers: { Cookie: denied.cookie, Accept: 'text/html' },
        }),
        env,
      );
      expect(page.status).toBe(400);
      expect(await page.text()).toContain('Sign-in was cancelled or denied at the provider.');

      await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
      expect(returnedFailure(await callback(await start(), 'text/html'))).toMatchObject({
        state: 'cli-state',
        error: 'signup_restricted',
      });
    });

    it('shows the signup error in the browser for a local OAuth login', async () => {
      const previous = env.AUTH_REDIRECT_URI;
      env.AUTH_REDIRECT_URI = 'http://localhost:8787/auth/callback';
      try {
        await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
        const flow = await start('company', {
          redirect: 'http://localhost:8787/oauth/login/callback?state=oauth-state',
        });
        const response = await callback(flow, 'text/html');
        expect(response.status).toBe(403);
        expect(await response.text()).toContain(
          'This identity is not approved to join the platform.',
        );
      } finally {
        env.AUTH_REDIRECT_URI = previous;
      }
    });

    it('keeps the page for a dashboard login', async () => {
      const dashboard = 'https://dashboard.example.com';
      const previous = env.DASHBOARD_URL;
      env.DASHBOARD_URL = dashboard;
      try {
        await env.db.update(platformAuthSettings).set({ admission: { mode: 'restricted' } });
        const url = new URL('/auth/login', origin);
        url.searchParams.set('provider', 'company');
        url.searchParams.set('redirect', `${dashboard}/auth/callback`);
        url.searchParams.set('return_errors', '1');
        const started = await app.fetch(new Request(url), env);
        authorization = new URL(started.headers.get('Location')!);
        const response = await callback(
          {
            state: authorization.searchParams.get('state')!,
            cookie: started.headers.get('Set-Cookie')!.split(';')[0],
          },
          'text/html',
        );
        expect(response.status).toBe(403);
        expect(await response.text()).toContain(
          'This identity is not approved to join the platform.',
        );
      } finally {
        env.DASHBOARD_URL = previous;
      }
    });
  });

  describe('a login that fails before it reaches the provider', () => {
    const cliRedirect = 'http://localhost:3456/callback?state=cli-state';

    /** Open `/auth/login` in a browser, as a current CLI does unless `params` says otherwise. */
    async function openLogin(params: Record<string, string>, bindings: TestEnv = env) {
      const url = new URL('/auth/login', origin);
      url.search = new URLSearchParams({
        provider: 'company',
        redirect: cliRedirect,
        code_challenge: await createCodeChallenge(verifier),
        code_challenge_method: 'S256',
        return_errors: '1',
        ...params,
      }).toString();
      return app.fetch(new Request(url, { headers: { Accept: 'text/html' } }), bindings);
    }
    async function disableCompany() {
      await env.db
        .update(platformLoginConnections)
        .set({ enabled: false })
        .where(eq(platformLoginConnections.id, 'company'));
    }

    it('returns an issuer whose discovery fails to the CLI', async () => {
      // The mocked provider names its real issuer, so a different one never matches.
      await stageLoginConfiguration(
        env.db,
        env,
        {
          id: 'wrong-issuer',
          kind: 'oidc',
          label: 'Wrong issuer',
          clientId: 'client',
          issuer: 'https://wrong.login-example.com',
        },
        'client-secret',
        null,
      );
      await env.db
        .update(platformLoginConnections)
        .set({ enabled: true, active_revision: 1 })
        .where(eq(platformLoginConnections.id, 'wrong-issuer'));

      expect(returnedFailure(await openLogin({ provider: 'wrong-issuer' }))).toEqual({
        state: 'cli-state',
        error: 'oidc_discovery_failed',
        error_description: [
          'The issuer URL did not return a matching OpenID configuration. Check it exactly, including any trailing slash.',
          'Error code: oidc_discovery_failed',
        ].join('\n'),
      });
    });

    it('returns a disabled login method to the CLI', async () => {
      await disableCompany();
      expect(returnedFailure(await openLogin({}))).toEqual({
        state: 'cli-state',
        error: 'provider_unavailable',
        error_description: 'This login method is unavailable.',
      });
    });

    it.each([
      {
        label: 'wait for administrator setup',
        bindings: { PLATFORM_AUTH_SETUP_TOKEN: 'setup-token' },
        failure: {
          error: 'setup_pending',
          error_description: 'Finish platform administrator setup first.',
        },
      },
      {
        label: 'cannot be imported',
        bindings: { GITHUB_CLIENT_SECRET: '' },
        failure: {
          error: 'auth_configuration',
          error_description:
            'Configure the existing GitHub credentials before migrating login settings.',
        },
      },
    ])('returns login settings that $label to the CLI', async ({ bindings, failure }) => {
      await env.db.delete(platformAuthSettings);
      expect(returnedFailure(await openLogin({}, { ...env, ...bindings }))).toEqual({
        state: 'cli-state',
        ...failure,
      });
    });

    it.each<{ label: string; params: Record<string, string>; status: number }>([
      { label: 'an older CLI', params: { return_errors: '' }, status: 404 },
      {
        label: 'a dashboard login',
        params: { redirect: 'https://dash.void.cloud/auth/callback' },
        status: 404,
      },
      {
        label: 'a redirect that is not allowed',
        params: { redirect: 'https://attacker.example/callback?state=cli-state' },
        status: 400,
      },
    ])('keeps the page for $label', async ({ params, status }) => {
      await disableCompany();
      const response = await openLogin(params);
      expect(response.status).toBe(status);
      expect(response.headers.get('Location')).toBeNull();
      expect(await response.text()).toContain('Login failed');
    });
  });

  it('does not consume a legitimate flow when another browser sends its state', async () => {
    const flow = await start('company', { returnErrors: true });
    expect((await callback({ ...flow, cookie: 'void_platform_auth=another-browser' })).status).toBe(
      400,
    );
    expect(await env.db.select().from(platformAuthAttempts)).toHaveLength(1);
    expect((await callback(flow)).status).toBe(302);
  });

  it('rejects a callback if its connection was disabled while the user authenticated', async () => {
    const flow = await start();
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'company'));
    expect((await callback(flow)).status).toBe(401);
    expect(callbackCount).toBe(0);
  });

  it('rejects redemption after a method is disabled, even if the login callback already completed', async () => {
    const response = await callback(await start());
    const redirected = new URL(response.headers.get('Location')!);
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'company'));
    const exchange = await app.fetch(
      new Request(`${origin}/auth/cli/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: redirected.searchParams.get('code'),
          state: 'cli-state',
          code_verifier: verifier,
        }),
      }),
      env,
    );
    expect(exchange.status).toBe(400);
  });

  it('shows dynamic admin login methods and never falls back to disabled methods', async () => {
    const response = await app.fetch(new Request(`${origin}/admin/login`), env);
    expect((await response.text()).replaceAll('<!-- -->', '')).toContain(
      'Sign in with Company SSO',
    );
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'github'));
    expect((await app.fetch(new Request(`${origin}/admin/login/github`), env)).status).toBe(404);
  });

  it('revokes the admin session on logout so a replayed cookie is rejected', async () => {
    const dashboard = () =>
      app.fetch(new Request(`${origin}/admin/`, { headers: { Cookie: browserAdminCookie } }), env);
    expect((await dashboard()).status).toBe(200);
    const logout = await app.fetch(
      new Request(`${origin}/admin/logout`, {
        method: 'POST',
        headers: { Cookie: browserAdminCookie, Origin: origin },
      }),
      env,
    );
    expect(logout.status).toBe(303);
    expect(logout.headers.get('Location')).toBe('/admin/login');
    const replay = await dashboard();
    expect(replay.status).toBe(302);
    expect(replay.headers.get('Location')).toBe('/admin/login');
    const [session] = await env.db
      .select()
      .from(platformHumanSessions)
      .where(eq(platformHumanSessions.id, browserAdminSessionId));
    expect(session.revoked_at).not.toBeNull();
  });

  it('refuses a logout from another site and leaves the session alone', async () => {
    const attempts: Array<Record<string, string>> = [
      { Cookie: browserAdminCookie, Origin: 'https://evil.example' },
      { Cookie: browserAdminCookie },
    ];
    for (const headers of attempts) {
      const logout = await app.fetch(
        new Request(`${origin}/admin/logout`, { method: 'POST', headers }),
        env,
      );
      expect(logout.status).toBe(403);
    }
    const get = await app.fetch(
      new Request(`${origin}/admin/logout`, { headers: { Cookie: browserAdminCookie } }),
      env,
    );
    expect(get.status).not.toBe(302);
    const dashboard = await app.fetch(
      new Request(`${origin}/admin/`, { headers: { Cookie: browserAdminCookie } }),
      env,
    );
    expect(dashboard.status).toBe(200);
  });

  it('still clears the admin cookie on logout when revoking the session fails', async () => {
    const update = vi.spyOn(env.db, 'update').mockImplementation(() => {
      throw new Error('database unavailable');
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const logout = await app.fetch(
        new Request(`${origin}/admin/logout`, {
          method: 'POST',
          headers: { Cookie: browserAdminCookie, Origin: origin },
        }),
        env,
      );
      expect(logout.status).toBe(303);
      expect(logout.headers.get('Location')).toBe('/admin/login');
      expect(logout.headers.getSetCookie()).toEqual(
        expect.arrayContaining([expect.stringMatching(/^admin_token=;.*Max-Age=0/)]),
      );
    } finally {
      update.mockRestore();
      error.mockRestore();
    }
  });

  it('moves the admin session to a __Host- cookie while existing cookies keep working', async () => {
    const dashboard = (cookie: string) =>
      app.fetch(new Request(`${origin}/admin/`, { headers: { Cookie: cookie } }), env);
    // A session saved under the old name before the upgrade still opens the dashboard.
    expect(browserAdminCookie).toMatch(/^admin_token=/);
    expect((await dashboard(browserAdminCookie)).status).toBe(200);

    expect((await callback(await start())).status).toBe(302);
    await env.db.update(users).set({ role: 'admin' }).where(eq(users.email, oidcEmail!));
    const signedIn = await callback(await startAdmin(), 'text/html');
    const cookies = signedIn.headers.getSetCookie();
    const session = cookies.find((cookie) => cookie.startsWith('__Host-admin_token='));
    expect(session).toBeDefined();
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) {
      expect(session).toContain(attribute);
    }
    expect(session).not.toContain('Domain=');
    expect(cookies).toEqual(
      expect.arrayContaining([expect.stringMatching(/^admin_token=;.*Max-Age=0/)]),
    );
    const cookie = session!.split(';')[0];
    expect((await dashboard(cookie)).status).toBe(200);

    const logout = await app.fetch(
      new Request(`${origin}/admin/logout`, {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin },
      }),
      env,
    );
    expect(logout.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^__Host-admin_token=;.*Max-Age=0/),
        expect.stringMatching(/^admin_token=;.*Max-Age=0/),
      ]),
    );
    expect((await dashboard(cookie)).status).toBe(302);
  });

  it('explains why an existing ordinary account cannot sign in to the admin dashboard', async () => {
    expect((await callback(await start())).status).toBe(302);
    const response = await callback(await startAdmin(), 'text/html');
    expect(response.status).toBe(403);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('Administrator access required');
    expect(html).toContain('Sign in with an administrator account for this platform.');
    expect(html).toContain('action="/admin/logout"');
    expect(response.headers.getSetCookie()).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^admin_token=/)]),
    );

    const [user] = await env.db.select().from(users).where(eq(users.email, oidcEmail!));
    await env.db.update(users).set({ role: 'admin' }).where(eq(users.id, user.id));
    const signedIn = await callback(await startAdmin(), 'text/html');
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get('Location')).toBe('/admin/');
    expect(signedIn.headers.getSetCookie()).toEqual(
      expect.arrayContaining([expect.stringMatching(/^admin_token=/)]),
    );
  });

  it('does not sign up an unlinked identity that starts from the admin login page', async () => {
    const response = await callback(await startAdmin());
    expect(response.status).toBe(403);
    expect(await env.db.select().from(users).where(eq(users.email, oidcEmail!))).toEqual([]);
    expect(
      await env.db
        .select()
        .from(platformLoginIdentities)
        .where(eq(platformLoginIdentities.connection_id, 'company')),
    ).toEqual([]);
    // The admin dashboard starts its logins from a browser page, so the refusal is one too.
    const html = await response.text();
    expect(html).toContain('Sign in with an administrator account for this platform.');
    expect(html).toContain('action="/admin/logout"');
    expect((await callback(await start())).status).toBe(302);
  });

  it('tests a pending configuration without signing in or merging accounts, then explicitly links and enables it', async () => {
    const configuration = {
      id: 'company',
      kind: 'oidc',
      label: 'Updated company SSO',
      clientId: 'client',
      issuer,
    };
    const preview = await operator('/connections/company/configure', {
      configuration,
      revision: 1,
      dryRun: true,
    });
    expect(preview.status).toBe(200);
    expect(
      (
        await env.db
          .select()
          .from(platformLoginConnections)
          .where(eq(platformLoginConnections.id, 'company'))
      )[0]?.revision,
    ).toBe(1);
    const updated = await operator('/connections/company/configure', {
      configuration,
      revision: 1,
    });
    expect(updated.status).toBe(200);
    const launchResponse = await operator('/connections/company/test', {});
    expect(launchResponse.status).toBe(200);
    const launch = await launchResponse.json<{ id: string; url: string }>();
    const browser = await app.fetch(new Request(launch.url), env);
    expect(browser.status).toBe(302);
    authorization = new URL(browser.headers.get('Location')!);
    const flow = {
      state: authorization.searchParams.get('state')!,
      cookie: browser.headers.get('Set-Cookie')!.split(';')[0],
    };
    const completed = await callback(flow);
    expect(completed.status).toBe(200);
    expect(completed.headers.get('Set-Cookie')).not.toContain('admin_token');
    expect(await env.db.select().from(users)).toHaveLength(1);
    expect(
      await env.db
        .select()
        .from(platformLoginIdentities)
        .where(eq(platformLoginIdentities.connection_id, 'company')),
    ).toHaveLength(0);
    const proof = await (await operator(`/tests/${launch.id}`)).json();
    expect(proof).toMatchObject({ complete: true, revision: 2, subject: 'employee', issuer });
    expect(
      (
        await operator('/connections/company/link', {
          revision: 2,
          testId: launch.id,
          dryRun: true,
        })
      ).status,
    ).toBe(200);
    expect(
      await env.db
        .select()
        .from(platformLoginIdentities)
        .where(eq(platformLoginIdentities.connection_id, 'company')),
    ).toHaveLength(0);
    expect(
      (await operator('/connections/company/link', { revision: 2, testId: launch.id })).status,
    ).toBe(200);
    expect(
      (await operator('/connections/company/enable', { revision: 2, testId: launch.id })).status,
    ).toBe(200);
    const listing = await (await operator('')).text();
    expect(listing).toContain('Updated company SSO');
    expect(listing).not.toContain('client-secret');
    expect(listing).not.toContain('ciphertext');
    const audits = JSON.stringify(await env.db.select().from(operatorEvents));
    expect(audits).toContain('company');
    expect(audits).not.toContain('client-secret');
    expect(audits).not.toContain(launch.url);
  });

  it('invalidates a launch when the initiating session is revoked and never launches it twice', async () => {
    const launch = await (await operator('/connections/company/test', {})).json<{ url: string }>();
    const first = await app.fetch(new Request(launch.url), env);
    expect(first.status).toBe(302);
    expect((await app.fetch(new Request(launch.url), env)).status).toBe(400);
    const next = await (await operator('/connections/company/test', {})).json<{ url: string }>();
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: false })
      .where(eq(platformLoginConnections.id, 'github'));
    expect((await app.fetch(new Request(next.url), env)).status).toBe(400);
  });
});

describe('session lifetime and sign out everywhere', () => {
  async function ordinaryUser(login = 'ordinary') {
    const user = await createTestUser(env.db, login, 'github', `${login}-id`);
    await env.db.insert(platformLoginIdentities).values({
      id: crypto.randomUUID(),
      user_id: user.id,
      connection_id: 'github',
      issuer: 'https://github.com',
      subject: `${login}-id`,
    });
    return user;
  }
  function session(userId: string) {
    return startTestSession(env.db, {
      userId,
      connectionId: 'github',
      revision: 1,
      generation: 1,
      audience: 'api',
    });
  }
  function me(token: string, path = '', method = 'GET') {
    return app.fetch(
      new Request(`${origin}/me${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
    );
  }
  async function liveSessions(userId: string) {
    return (
      await env.db
        .select()
        .from(platformHumanSessions)
        .where(eq(platformHumanSessions.user_id, userId))
    ).filter((row) => row.revoked_at === null);
  }

  it('keeps a stored lifetime until an administrator changes it, then applies the new one to new sessions only', async () => {
    // An installation whose settings predate the 7-day default stored 30 days.
    await env.db.update(platformAuthSettings).set({ session_seconds: 2_592_000 });
    const [settings] = await env.db.select().from(platformAuthSettings);
    expect((await (await operator('')).json<{ sessionSeconds: number }>()).sessionSeconds).toBe(
      2_592_000,
    );
    const user = await ordinaryUser();
    const before = await session(user.id);

    const tooShort = await operator('/session', {
      revision: settings.revision,
      sessionSeconds: 60,
    });
    expect(tooShort.status).toBe(400);
    const stale = await operator('/session', {
      revision: settings.revision + 1,
      sessionSeconds: 3600,
    });
    expect(stale.status).toBe(409);
    const preview = await operator('/session', {
      revision: settings.revision,
      sessionSeconds: 3600,
      dryRun: true,
    });
    expect(await preview.json()).toMatchObject({ dryRun: true, sessionSeconds: 3600 });
    expect((await env.db.select().from(platformAuthSettings))[0].session_seconds).toBe(2_592_000);

    const applied = await operator('/session', {
      revision: settings.revision,
      sessionSeconds: 3600,
    });
    expect(await applied.json()).toEqual({ ok: true, sessionSeconds: 3600 });
    expect((await (await operator('')).json<{ sessionSeconds: number }>()).sessionSeconds).toBe(
      3600,
    );
    const after = await session(user.id);
    const lifetime = (row: { created_at: string; expires_at: string }) =>
      (Date.parse(row.expires_at) - Date.now()) / 1000;
    expect(lifetime(after.session)).toBeLessThanOrEqual(3600);
    expect(lifetime(before.session)).toBeGreaterThan(29 * 86_400);
    expect((await me(before.token)).status).toBe(200);
    const targets = (await env.db.select().from(operatorEvents)).map((event): unknown =>
      JSON.parse(event.target),
    );
    expect(targets).toContainEqual(
      expect.objectContaining({ action: 'session', sessionSeconds: 3600 }),
    );
  });

  it('lets a user sign out everywhere, ending their sessions and nobody else’s', async () => {
    const user = await ordinaryUser();
    const browser = await session(user.id);
    const cli = await session(user.id);
    const other = await session((await ordinaryUser('other')).id);
    const response = await me(cli.token, '/sessions/revoke', 'POST');
    expect(response.status).toBe(200);
    expect((await me(browser.token)).status).toBe(401);
    expect((await me(cli.token)).status).toBe(401);
    expect(await liveSessions(user.id)).toHaveLength(0);
    expect((await me(other.token)).status).toBe(200);
  });

  it('lets an administrator sign a user out everywhere', async () => {
    const user = await ordinaryUser();
    const browser = await session(user.id);
    const signOut = (body: { dryRun?: boolean }) =>
      app.fetch(
        new Request(`${origin}/operator/v1/users/${user.id}/sign-out`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${operatorToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
        env,
      );
    expect(await (await signOut({ dryRun: true })).json()).toMatchObject({
      dryRun: true,
      action: 'user.sign-out',
    });
    expect((await me(browser.token)).status).toBe(200);
    expect((await signOut({})).status).toBe(200);
    expect((await me(browser.token)).status).toBe(401);

    const again = await session(user.id);
    const dashboard = await app.fetch(
      new Request(`${origin}/admin/users/${user.id}/sign-out`, {
        method: 'POST',
        headers: { Cookie: browserAdminCookie, Origin: origin },
      }),
      env,
    );
    expect(dashboard.status).toBe(303);
    expect((await me(again.token)).status).toBe(401);
  });
});
