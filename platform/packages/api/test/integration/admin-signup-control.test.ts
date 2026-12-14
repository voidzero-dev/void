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
import { deserializePageData } from 'void/pages-server';
import {
  importLegacyAuthentication,
  stageLoginConfiguration,
} from '../../src/auth/configuration.ts';
import { createHumanSession } from '../../src/auth/sessions.ts';
import { app } from '../../src/index.ts';
import {
  invitations,
  operatorEvents,
  platformAuthSettings,
  platformLoginConnections,
  platformLoginIdentities,
  platformLoginTests,
  users,
} from '../../src/schema.ts';
import { clearTables, createTestUser, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv;
let cookie: string;
const page = '/admin/signup-control';

beforeAll(async () => {
  env = await setupEnv();
  // The first server render compiles the admin page; keep that out of each test's budget.
  const admin = await createTestUser(env.db, 'warmup', 'github', '999', 'custom', 'admin');
  cookie = `admin_token=${admin.adminJwt}`;
  expect((await request(page)).status).toBe(200);
}, 60_000);
afterAll(teardownEnv);
afterEach(() => vi.unstubAllGlobals());
beforeEach(async () => {
  await clearTables(env.db);
  await env.ROUTING.delete('signup:enabled');
  await env.ROUTING.delete('signup:allowlist');
  const admin = await createTestUser(env.db, 'administrator', 'github', '123', 'custom', 'admin');
  cookie = `admin_token=${admin.adminJwt}`;
});

function request(path: string, form?: Record<string, string>) {
  return app.fetch(
    new Request(`http://localhost${path}`, {
      method: form ? 'POST' : 'GET',
      redirect: 'manual',
      headers: {
        Cookie: cookie,
        ...(form
          ? { Origin: 'http://localhost', 'Content-Type': 'application/x-www-form-urlencoded' }
          : {}),
      },
      ...(form ? { body: new URLSearchParams(form) } : {}),
    }),
    env,
  );
}

function decode(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/** The hidden fields of each form the page renders for one action, as the browser would submit them. */
async function renderedForms(action: string): Promise<Array<Record<string, string>>> {
  const response = await request(page);
  expect(response.status).toBe(200);
  const html = await response.text();
  const forms = html.split('<form').slice(1);
  return forms
    .filter((form) => form.includes(`action="${action}"`))
    .map((form) =>
      Object.fromEntries(
        [
          ...form
            .slice(0, form.indexOf('</form>'))
            .matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g),
        ].map(([, name, value]) => [name, decode(value)]),
      ),
    );
}

async function allowlist(): Promise<unknown> {
  return JSON.parse((await env.ROUTING.get('signup:allowlist')) ?? '[]');
}

/** Fate snapshots tag every value with its type, such as ['object', [[key, value], ...]]. */
function decodeSnapshot(node: unknown): unknown {
  if (!Array.isArray(node) || typeof node[0] !== 'string') {
    return node;
  }
  const [type, value] = node as [string, unknown];
  if (type === 'object') {
    return Object.fromEntries(
      (value as Array<[string, unknown]>).map(([key, entry]) => [key, decodeSnapshot(entry)]),
    );
  }
  return type === 'array' ? (value as Array<unknown>).map(decodeSnapshot) : value;
}

function findKey(node: unknown, key: string): unknown {
  if (!node || typeof node !== 'object') {
    return undefined;
  }
  if (!Array.isArray(node) && key in node) {
    return (node as Record<string, unknown>)[key];
  }
  for (const entry of Object.values(node)) {
    const found = findKey(entry, key);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

describe('signup restriction toggle', () => {
  it('applies the state the administrator chose, so a repeated submission does not undo it', async () => {
    await env.ROUTING.put('signup:enabled', 'false');
    const [form] = await renderedForms(`${page}/toggle`);
    expect(form).toEqual({ enabled: 'true' });

    // The same view submitted twice, such as a double click or a second admin's tab.
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(`${page}/toggle`, form);
      expect(response.status).toBe(302);
      expect(await env.ROUTING.get('signup:enabled')).toBe('true');
    }

    const [reopen] = await renderedForms(`${page}/toggle`);
    expect(reopen).toEqual({ enabled: 'false' });
    expect((await request(`${page}/toggle`, reopen)).status).toBe(302);
    expect(await env.ROUTING.get('signup:enabled')).toBe('false');
  });

  it.each<Record<string, string>>([{}, { enabled: '' }, { enabled: 'yes' }])(
    'refuses a request without a target state: %j',
    async (form) => {
      await env.ROUTING.put('signup:enabled', 'false');
      const response = await request(`${page}/toggle`, form);
      expect(response.status).toBe(400);
      expect(await env.ROUTING.get('signup:enabled')).toBe('false');
      expect(await env.db.select().from(operatorEvents)).toEqual([]);
    },
  );
});

describe('signup grant removal', () => {
  const grants = [
    { type: 'github', pattern: 'first' },
    { type: 'github', pattern: 'second' },
    { type: 'email', pattern: 'third@example.com', note: 'Contractor' },
  ];

  it('adds a grant from the form and removes it from the row the page renders', async () => {
    const added = await request(`${page}/add`, {
      type: 'github',
      pattern: 'testuser',
      note: 'Test',
    });
    expect(added.status).toBe(302);
    expect(await allowlist()).toEqual([{ type: 'github', pattern: 'testuser', note: 'Test' }]);

    const forms = await renderedForms(`${page}/delete`);
    expect(forms).toEqual([{ type: 'github', pattern: 'testuser' }]);
    expect((await request(`${page}/delete`, forms[0])).status).toBe(302);
    expect(await allowlist()).toEqual([]);
  });

  it('removes the grant the administrator saw after another admin removed an earlier one', async () => {
    await env.ROUTING.put('signup:allowlist', JSON.stringify(grants));
    const forms = await renderedForms(`${page}/delete`);
    expect(forms).toEqual([
      { type: 'github', pattern: 'first' },
      { type: 'github', pattern: 'second' },
      { type: 'email', pattern: 'third@example.com' },
    ]);

    // Another administrator removes the first grant, shifting every later position.
    expect((await request(`${page}/delete`, forms[0])).status).toBe(302);
    // This administrator's page is now stale and still shows the second grant.
    expect((await request(`${page}/delete`, forms[1])).status).toBe(302);

    expect(await allowlist()).toEqual([grants[2]]);
  });

  it('refuses a stale removal of a grant that no longer exists without touching others', async () => {
    await env.ROUTING.put('signup:allowlist', JSON.stringify(grants));
    const forms = await renderedForms(`${page}/delete`);
    expect((await request(`${page}/delete`, forms[2])).status).toBe(302);

    const stale = await request(`${page}/delete`, forms[2]);
    expect(stale.status).toBe(404);
    expect(await stale.text()).toContain('Signup allowlist entry not found.');
    expect(await allowlist()).toEqual([grants[0], grants[1]]);
  });

  it('removes an identity grant by its connection and exact subject', async () => {
    await importLegacyAuthentication(env.db, env);
    await env.ROUTING.put(
      'signup:allowlist',
      JSON.stringify([
        { type: 'identity', connectionId: 'github', subject: 'Employee-42' },
        { type: 'identity', connectionId: 'github', subject: 'employee-42' },
      ]),
    );
    const forms = await renderedForms(`${page}/delete`);
    expect(forms).toEqual([
      { type: 'identity', connectionId: 'github', subject: 'Employee-42' },
      { type: 'identity', connectionId: 'github', subject: 'employee-42' },
    ]);
    expect((await request(`${page}/delete`, forms[1])).status).toBe(302);
    expect(await allowlist()).toEqual([
      { type: 'identity', connectionId: 'github', subject: 'Employee-42' },
    ]);
  });

  it('removes an accepted invitation grant by its email, not its position', async () => {
    const [inviter] = await env.db.select().from(users);
    await env.ROUTING.put(
      'signup:allowlist',
      JSON.stringify([
        { type: 'github', pattern: 'first' },
        { type: 'email', pattern: 'alex@example.org' },
      ]),
    );
    await env.db.insert(invitations).values({
      id: 'inv_accepted',
      email: 'alex@example.org',
      status: 'accepted',
      invited_by: inviter.id,
      accepted_by: inviter.id,
      accepted_at: new Date().toISOString(),
    });
    const forms = await renderedForms(`${page}/delete`);
    // The invitation history row, not the direct grants table, offers the invited email's removal.
    expect(forms).toEqual([
      { type: 'github', pattern: 'first' },
      { type: 'email', pattern: 'alex@example.org' },
    ]);
    expect((await request(`${page}/delete`, forms[1])).status).toBe(302);
    expect(await allowlist()).toEqual([{ type: 'github', pattern: 'first' }]);
  });

  it('refuses a request that does not name a grant', async () => {
    await env.ROUTING.put('signup:allowlist', JSON.stringify(grants));
    const response = await request(`${page}/delete`, { index: '0' });
    expect(response.status).toBe(400);
    expect(await allowlist()).toEqual(grants);
  });
});

describe('company signup policy', () => {
  beforeEach(async () => {
    await importLegacyAuthentication(env.db, env);
    const [admin] = await env.db.select().from(users);
    const session = await createHumanSession(env.db, env.JWT_SECRET, {
      userId: admin.id,
      connectionId: 'github',
      revision: 1,
      generation: 1,
      audience: 'admin',
    });
    cookie = `admin_token=${session.token}`;
  });

  async function enableOidc(requiredGroups: Array<string>) {
    const [existing] = await env.db
      .select()
      .from(platformLoginConnections)
      .where(eq(platformLoginConnections.id, 'company'));
    await stageLoginConfiguration(
      env.db,
      env,
      {
        id: 'company',
        kind: 'oidc',
        label: 'Company SSO',
        clientId: 'client',
        issuer: 'https://accounts.google.com',
        requiredGroups,
      },
      'secret',
      existing?.revision ?? null,
    );
    const [staged] = await env.db
      .select()
      .from(platformLoginConnections)
      .where(eq(platformLoginConnections.id, 'company'));
    await env.db
      .update(platformLoginConnections)
      .set({ enabled: true, active_revision: staged.revision })
      .where(eq(platformLoginConnections.id, 'company'));
  }

  async function savePolicy() {
    const [settings] = await env.db.select().from(platformAuthSettings);
    return request(`${page}/policy`, {
      revision: String(settings.revision),
      mode: 'company',
      connections: 'company',
    });
  }

  it('offers only login methods that company admission would accept', async () => {
    // The policy form's company checkboxes, by label.
    const offered = async () => {
      const html = (await (await request(page)).text()).replaceAll('<!-- -->', '');
      const form = html.slice(html.indexOf('action="/admin/signup-control/policy"'));
      return ['GitHub', 'Company SSO'].filter((label) =>
        form.slice(0, form.indexOf('</form>')).includes(`>${label}<`),
      );
    };
    // Neither GitHub nor an OIDC login without a group may admit company members.
    await enableOidc([]);
    expect(await offered()).toEqual([]);

    await enableOidc(['employees']);
    expect(await offered()).toEqual(['Company SSO']);
  });

  it('refuses to trust an OIDC login without a required group for company signup', async () => {
    await enableOidc([]);
    const [before] = await env.db.select().from(platformAuthSettings);
    const response = await savePolicy();
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      'Company admission through OIDC login company requires a required group. Without one, any account at its issuer could join.',
    );
    expect((await env.db.select().from(platformAuthSettings))[0]).toEqual(before);
  });

  it('trusts an OIDC login that requires a group', async () => {
    await enableOidc(['employees']);
    expect((await savePolicy()).status).toBe(302);
    expect((await env.db.select().from(platformAuthSettings))[0]?.admission).toEqual({
      mode: 'company',
      connections: ['company'],
      access: false,
    });
  });

  /** The Access page's login methods from its page data, and its company signup notice. */
  async function accessPage(response?: Response) {
    response ??= await request(page);
    expect(response.status).toBe(200);
    const html = (await response.text()).replaceAll('<!-- -->', '');
    const data =
      /<script id="__VOID_PAGE_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
    const snapshot = decodeSnapshot(
      deserializePageData<{ shared: { adminFateSnapshot: { data: unknown } } }>(data![1]).shared
        .adminFateSnapshot.data,
    );
    const methods = findKey(snapshot, 'methods');
    const title = /Company signup through ([^<]+) is off/.exec(html);
    const link = /href="(\/admin\/config\/auth\/connections\/[^"]+)"[^>]*>Add a group</.exec(html);
    return {
      methods: methods as Array<Record<string, unknown>>,
      notice: title ? { title: title[0], link: link?.[1] } : null,
    };
  }

  async function saveUnrestrictedPolicy() {
    await enableOidc([]);
    const admission = { mode: 'company' as const, connections: ['company'], access: false };
    await env.db.update(platformAuthSettings).set({ admission });
    return admission;
  }

  it('keeps an existing unrestricted policy until an administrator replaces it', async () => {
    const admission = await saveUnrestrictedPolicy();
    const before = await accessPage();
    // The page data marks the trusted login as one that cannot establish membership.
    expect(before.methods).toContainEqual(
      expect.objectContaining({
        id: 'company',
        enabled: true,
        company: false,
        companySignupOff: true,
      }),
    );
    expect(before.notice).toEqual({
      title: 'Company signup through Company SSO is off',
      link: '/admin/config/auth/connections/company',
    });

    expect((await savePolicy()).status).toBe(400);
    expect((await env.db.select().from(platformAuthSettings))[0]?.admission).toEqual(admission);

    // A policy that no longer trusts the unrestricted login saves normally.
    const [settings] = await env.db.select().from(platformAuthSettings);
    const replaced = await request(`${page}/policy`, {
      revision: String(settings.revision),
      mode: 'restricted',
    });
    expect(replaced.status).toBe(302);
    expect((await env.db.select().from(platformAuthSettings))[0]?.admission).toEqual({
      mode: 'restricted',
    });
    expect((await accessPage()).notice).toBeNull();
  });

  /** Changing an enabled login requires a freshly verified alternative: the administrator's GitHub login. */
  async function verifyGitHubAlternative() {
    const [admin] = await env.db.select().from(users);
    const [github] = await env.db
      .select()
      .from(platformLoginIdentities)
      .where(eq(platformLoginIdentities.connection_id, 'github'));
    await env.db.insert(platformLoginTests).values({
      id: crypto.randomUUID(),
      user_id: admin.id,
      connection_id: 'github',
      revision: 1,
      issuer: github.issuer,
      subject: github.subject,
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    });
    return admin;
  }

  it('shows no notice when Access company signup already admits people through the login', async () => {
    await enableOidc([]);
    // Every sign-in passes Access, and Access company signup admits it, whatever the login.
    const teamDomain = 'https://company.cloudflareaccess.com';
    await env.db.update(platformAuthSettings).set({
      protection: {
        teamDomain,
        applications: [{ origin: 'https://api.example.com', audience: 'api-aud' }],
      },
      admission: { mode: 'company', connections: ['company'], access: true },
    });
    const keys = await generateKeyPair('RS256', { extractable: true });
    const jwk = { ...(await exportJWK(keys.publicKey)), alg: 'RS256', kid: 'company-key' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        input.toString() === `${teamDomain}/cdn-cgi/access/certs`
          ? Response.json({ keys: [jwk] })
          : new Response(null, { status: 404 }),
      ),
    );
    const [admin] = await env.db.select().from(users);
    const companyIdentity = { issuer: teamDomain, subject: 'employee-1' };
    const session = await createHumanSession(env.db, env.JWT_SECRET, {
      userId: admin.id,
      connectionId: 'github',
      revision: 1,
      generation: 1,
      audience: 'admin',
      companyIdentity,
    });
    const assertion = await new SignJWT({ type: 'app', email: 'employee@company.example' })
      .setIssuer(teamDomain)
      .setAudience('api-aud')
      .setSubject(companyIdentity.subject)
      .setIssuedAt()
      .setExpirationTime('5m')
      .setProtectedHeader({ alg: 'RS256', kid: 'company-key' })
      .sign(keys.privateKey);

    const { methods, notice } = await accessPage(
      await app.fetch(
        new Request(`https://api.example.com${page}`, {
          headers: { Cookie: `admin_token=${session.token}`, 'Cf-Access-Jwt-Assertion': assertion },
        }),
        env,
      ),
    );
    expect(methods).toContainEqual(
      expect.objectContaining({ id: 'company', company: false, companySignupOff: false }),
    );
    expect(notice).toBeNull();
  });

  it('names the login when enabling a revision that drops the group company signup relies on', async () => {
    await enableOidc(['employees']);
    expect((await savePolicy()).status).toBe(302);
    const admin = await verifyGitHubAlternative();
    // Stage and test a revision without the group, then try to enable it.
    await stageLoginConfiguration(
      env.db,
      env,
      {
        id: 'company',
        kind: 'oidc',
        label: 'Company SSO',
        clientId: 'client',
        issuer: 'https://accounts.google.com',
      },
      'secret',
      1,
    );
    const testId = crypto.randomUUID();
    await env.db.insert(platformLoginTests).values({
      id: testId,
      user_id: admin.id,
      connection_id: 'company',
      revision: 2,
      issuer: 'https://accounts.google.com',
      subject: 'administrator',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    });

    const response = await request('/admin/config/auth/connections/company/enable', {
      revision: '2',
      testId,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      'Company admission through OIDC login company requires a required group. Without one, any account at its issuer could join.',
    );
    const [unchanged] = await env.db
      .select()
      .from(platformLoginConnections)
      .where(eq(platformLoginConnections.id, 'company'));
    expect(unchanged).toMatchObject({ enabled: true, active_revision: 1, revision: 2 });
  });

  it('names the login to fix when an unrestricted policy blocks disabling another login', async () => {
    await saveUnrestrictedPolicy();
    await verifyGitHubAlternative();
    const [google] = await env.db
      .select()
      .from(platformLoginConnections)
      .where(eq(platformLoginConnections.id, 'google'));

    const response = await request('/admin/config/auth/connections/google/disable', {
      revision: String(google.revision),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(
      'Company admission through OIDC login company requires a required group. Without one, any account at its issuer could join.',
    );
    const [unchanged] = await env.db
      .select()
      .from(platformLoginConnections)
      .where(eq(platformLoginConnections.id, 'google'));
    expect(unchanged.enabled).toBe(true);
  });
});
