import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const cli = join(packageRoot, 'dist/cli/cli.mjs');
const VOID_DEV_ACCESS_EMAIL = 'Developer@Example.test';

/**
 * A Void app with Void auth and no `auth.ts`: nothing about Access anywhere. The vars are the
 * ones a Void platform deploys with a project's Worker.
 */
function createApp({ raceHooks = false }: { raceHooks?: boolean } = {}): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'void-platform-access-')));
  const write = (path: string, source: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  write('package.json', JSON.stringify({ type: 'module', name: 'platform-access-fixture' }));
  write(
    'vite.config.mjs',
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  write(
    'void.config.ts',
    `export default ${JSON.stringify({
      worker: {
        compatibility_date: '2026-02-24',
        compatibility_flags: ['nodejs_compat'],
        vars: {
          BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters',
          __VOID_ACCESS_IDENTITY: '1',
          __PROJECT_ID: 'project-a',
        },
      },
    })};`,
  );
  write('routes/index.ts', 'export const GET = () => new Response("ok");\n');
  // The guide's example, as a route: `requireAuth()` returns the person Access signed in.
  write(
    'routes/me.ts',
    `import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const GET = defineHandler((c) => {
  const user = requireAuth(c);
  return { email: user.email, name: user.name };
});
`,
  );
  if (raceHooks) {
    // The app installs Better Auth itself to use its plugins.
    symlinkSync(
      realpathSync.native(join(packageRoot, 'node_modules/better-auth')),
      join(root, 'node_modules/better-auth'),
      'junction',
    );
    // Seeds every kind of credential on an account, and reports which remain.
    write(
      'routes/credentials.ts',
      `import { getAuth } from 'void/auth';

const owned = { account: 'userId', session: 'userId', twoFactor: 'userId', walletAddress: 'userId', passkey: 'userId', apikey: 'referenceId' };

async function lookup(c, email) {
  const ctx = await getAuth(c).$context;
  return { ctx, user: (await ctx.internalAdapter.findUserByEmail(email)).user };
}

export const POST = async (c) => {
  const { ctx, user } = await lookup(c, (await c.req.json()).email);
  await ctx.internalAdapter.linkAccount({ providerId: 'github', accountId: \`gh-\${user.id}\`, userId: user.id });
  await ctx.adapter.create({ model: 'twoFactor', data: { secret: 'secret', backupCodes: 'codes', userId: user.id } });
  await ctx.adapter.create({
    model: 'walletAddress',
    data: { userId: user.id, address: \`0x\${user.id}\`, chainId: 1, isPrimary: true, createdAt: new Date() },
  });
  await ctx.adapter.create({ model: 'passkey', data: { userId: user.id, publicKey: 'public-key' } });
  await ctx.adapter.create({ model: 'apikey', data: { referenceId: user.id, key: 'hashed-key' } });
  await ctx.internalAdapter.updateUser(user.id, {
    twoFactorEnabled: true,
    phoneNumber: \`+1555\${Date.now()}\`,
    phoneNumberVerified: true,
  });
  return new Response(null, { status: 204 });
};

export const GET = async (c) => {
  const { ctx, user } = await lookup(c, c.req.query('email'));
  const rows = {};
  for (const [model, field] of Object.entries(owned)) {
    const found = await ctx.adapter.findMany({ model, where: [{ field, value: user.id }] });
    rows[model] = found.map((row) => row.providerId ?? model);
  }
  return Response.json({
    rows,
    user: {
      emailVerified: user.emailVerified,
      twoFactorEnabled: user.twoFactorEnabled,
      phoneNumber: user.phoneNumber ?? null,
      phoneNumberVerified: user.phoneNumberVerified,
    },
  });
};
`,
    );
    // Database hooks that make each race with Access sign-in happen on cue. `/gate` holds the
    // next request that reaches a point, such as `session:/sign-in/email` (after the password
    // check, before the session is saved) or `user:/sign-up/email` (after the user, before its
    // password login).
    write(
      'fixture-gate.ts',
      'export const gate = { point: null, waiting: false, injected: false, cookieCache: false };\n',
    );
    write(
      'routes/gate.ts',
      `import { gate } from '../fixture-gate.ts';
export const GET = () => Response.json({ waiting: gate.waiting });
export const POST = async (c) => {
  const body = await c.req.json();
  if ('point' in body) gate.point = body.point;
  if ('cookieCache' in body) gate.cookieCache = body.cookieCache;
  gate.waiting = false;
  return new Response(null, { status: 204 });
};
`,
    );
    write(
      'auth.ts',
      `import { createAuthEndpoint, sessionMiddleware } from 'better-auth/api';
import { phoneNumber, siwe, twoFactor } from 'better-auth/plugins';
import { defineAuth } from 'void/auth';
import { gate } from './fixture-gate.ts';

async function hold(point) {
  if (gate.point !== point) return;
  gate.waiting = true;
  while (gate.point === point) await new Promise((resolve) => setTimeout(resolve, 10));
}

// Stand-ins for @better-auth/passkey and @better-auth/api-key, which aren't installed here, with
// their tables' shapes: passkey.userId references the user, and apikey.referenceId doesn't. Like
// the real plugins, the passkey endpoint saves with adapter.create, which skips database hooks.
const passkey = {
  id: 'passkey',
  schema: {
    passkey: {
      fields: {
        publicKey: { type: 'string' },
        userId: { type: 'string', required: true, references: { model: 'user', field: 'id' } },
      },
    },
  },
  endpoints: {
    registerFixturePasskey: createAuthEndpoint(
      '/passkey/fixture-register',
      { method: 'POST', use: [sessionMiddleware] },
      async (ctx) => {
        const userId = ctx.context.session.user.id;
        await hold('passkey:register');
        await ctx.context.adapter.create({ model: 'passkey', data: { userId, publicKey: 'late-key' } });
        return ctx.json({ registered: true });
      },
    ),
  },
};
const apiKey = {
  id: 'api-key',
  schema: { apikey: { fields: { key: { type: 'string' }, referenceId: { type: 'string', required: true } } } },
};

export default defineAuth(({ defaults }) => ({
  ...defaults,
  session: gate.cookieCache ? { cookieCache: { enabled: true, maxAge: 300 } } : defaults.session,
  plugins: [
    twoFactor({ skipVerificationOnEnable: true }),
    phoneNumber({ sendOTP: () => {} }),
    siwe({ domain: 'example.test', getNonce: async () => 'nonce', verifyMessage: async () => false }),
    passkey,
    apiKey,
  ],
  databaseHooks: {
    user: {
      create: {
        after: async (_user, ctx) => {
          await hold(\`user:\${ctx?.path}\`);
        },
        // A password sign-up for the same email lands between Access's lookup and its insert.
        before: async (user, ctx) => {
          if (user.email !== 'raced-signup@example.test' || !ctx || gate.injected) return;
          gate.injected = true;
          const adapter = ctx.context.internalAdapter;
          const created = await adapter.createUser({ email: user.email, name: 'Signed Up', emailVerified: false });
          await adapter.linkAccount({
            providerId: 'credential',
            accountId: created.id,
            userId: created.id,
            password: await ctx.context.password.hash('password-123456'),
          });
          await adapter.linkAccount({ providerId: 'github', accountId: 'gh-raced', userId: created.id });
        },
      },
    },
    account: {
      create: {
        before: async (_account, ctx) => {
          await hold(\`account:\${ctx?.path}\`);
        },
      },
    },
    session: {
      create: {
        before: async (_session, ctx) => {
          await hold(\`session:\${ctx?.path}\`);
        },
      },
    },
  },
}));
`,
    );
  }
  // Stands in for a verification email the person followed.
  write(
    'routes/verify-email.ts',
    `import { env } from 'cloudflare:workers';
export const POST = async (c) => {
  const { email } = await c.req.json();
  await env.DB.prepare('update user set emailVerified = 1 where email = ?').bind(email).run();
  return new Response(null, { status: 204 });
};
`,
  );
  // A room that refuses a connection without a user. `?whoami` answers with the room's user instead.
  const anything =
    "{ '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } }";
  write(
    'routes/socket.ws.ts',
    `import { defineWebSocket } from 'void/ws';
export default defineWebSocket({
  messages: { client: ${anything}, server: ${anything} },
  onBeforeConnect(ctx) {
    if (new URL(ctx.request.url).searchParams.has('whoami')) {
      return Response.json({ email: ctx.user?.email ?? null });
    }
    if (!ctx.user) {
      return new Response('Unauthorized', { status: 401 });
    }
  },
});
`,
  );
  return root;
}

/** Sends a same-origin WebSocket upgrade and resolves with the status and any body. */
function upgrade(
  base: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(base + path, {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        origin: base,
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
      },
    });
    req.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, body: '' });
    });
    req.on('response', (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A browser's cookies for one origin: later cookies replace earlier ones, an empty value removes one. */
class CookieJar {
  readonly cookies = new Map<string, string>();

  apply(response: Response): this {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = cookie.split(';');
      const name = pair.slice(0, pair.indexOf('=')).trim();
      const value = pair.slice(pair.indexOf('=') + 1).trim();
      if (
        value === '' ||
        attributes.some((attribute) => /^\s*max-age\s*=\s*0\s*$/i.test(attribute))
      ) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
    return this;
  }

  header(): Record<string, string> {
    const cookie = Array.from(this.cookies, ([name, value]) => `${name}=${value}`).join('; ');
    return cookie ? { cookie } : {};
  }

  hasSession(): boolean {
    return Array.from(this.cookies.keys()).some((name) => name.endsWith('session_token'));
  }
}

/** What dispatch sends project-a's Worker once Access verified `email`. */
function dispatched(email: string, name?: string): Record<string, string> {
  return {
    'void-access-email': email,
    'void-access-sub': `${email}-id`,
    ...(name ? { 'void-access-name': encodeURIComponent(name) } : {}),
    'void-access-project': 'project-a',
    'void-access-audience': 'shared-aud',
  };
}

function run(cwd: string, entry: string, args: Array<string>, env: NodeJS.ProcessEnv = {}): void {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, ...env },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

function startApp(
  mode: 'dev' | 'production',
  env: NodeJS.ProcessEnv,
  fixture: { raceHooks?: boolean } = {},
) {
  const state: { root: string; server: StartedServer } = {} as never;
  beforeAll(async () => {
    state.root = createApp(fixture);
    if (mode === 'production') {
      // The preview reads the local D1 database, which needs the auth tables first.
      run(state.root, cli, ['db', 'push']);
      // Set for the build too: a production build must ignore it.
      run(state.root, vp, ['build'], { NODE_ENV: 'production', VOID_DEV_ACCESS_EMAIL });
    }
    state.server = await startServer(
      (port) =>
        spawnTestServer(
          process.execPath,
          [
            vp,
            mode === 'dev' ? 'dev' : 'preview',
            '--host',
            '127.0.0.1',
            '--port',
            String(port),
            '--strictPort',
          ],
          { cwd: state.root, env: { ...process.env, VOID_INSPECTOR_PORT: 'false', ...env } },
        ),
      60_000,
      { expectStatus: 200 },
    );
  }, 150_000);
  afterAll(async () => {
    if (state.server) {
      await killChild(state.server.child);
    }
    if (state.root) {
      rmSync(state.root, { recursive: true, force: true });
    }
  });
  return state;
}

describe('Access sign-in on a Void platform, with no auth.ts (production)', () => {
  const app = startApp('production', {});

  async function get(path: string, jar: CookieJar, headers: Record<string, string> = {}) {
    const response = await fetch(app.server.base + path, {
      headers: { ...headers, ...jar.header() },
    });
    jar.apply(response);
    return response;
  }

  async function me(jar: CookieJar, headers: Record<string, string> = {}) {
    const response = await get('/me', jar, headers);
    return response.status === 401 ? null : await response.json<{ email: string }>();
  }

  function signUp(email: string, headers: Record<string, string> = {}) {
    return fetch(`${app.server.base}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base, ...headers },
      body: JSON.stringify({ email, password: 'password-123456', name: 'Signed Up' }),
    });
  }

  it('signs in the person dispatch verified, for the server and the client', async () => {
    const jar = new CookieJar();
    expect(await me(jar, dispatched('Person@Example.test', 'Person Example'))).toEqual({
      email: 'person@example.test',
      name: 'Person Example',
    });
    expect(jar.hasSession()).toBe(true);
    // `auth.getSession()` in the browser asks this endpoint.
    const session = await get('/api/auth/get-session', jar, dispatched('Person@Example.test'));
    expect(await session.json()).toMatchObject({ user: { email: 'person@example.test' } });
  });

  it('names a user from the email when the token has no name', async () => {
    expect(await me(new CookieJar(), dispatched('no.name@example.test'))).toEqual({
      email: 'no.name@example.test',
      name: 'no.name',
    });
  });

  it("signs nobody in for another project's identity or one without an email", async () => {
    const jar = new CookieJar();
    expect(
      await me(jar, { ...dispatched('person@example.test'), 'void-access-project': 'project-b' }),
    ).toBeNull();
    // A service token: dispatch verified it, but it names no person.
    expect(await me(jar, { 'void-access-project': 'project-a' })).toBeNull();
    expect(jar.hasSession()).toBe(false);
  });

  it('replaces the session when the request carries someone else', async () => {
    const jar = new CookieJar();
    await me(jar, dispatched('first@example.test'));
    expect((await me(jar, dispatched('second@example.test')))?.email).toBe('second@example.test');
  });

  it('turns off the app’s own sign-in while protected, and leaves it on when public', async () => {
    const protectedSignUp = await signUp('blocked@example.test', dispatched('a@example.test'));
    expect(protectedSignUp.status).toBe(404);
    const listSessions = await get(
      '/api/auth/list-sessions',
      new CookieJar(),
      dispatched('a@example.test'),
    );
    expect(listSessions.status).toBe(404);

    // A public project: dispatch sets no identity headers, and Void's default email sign-in works.
    const publicSignUp = await signUp('public@example.test');
    expect(publicSignUp.status).toBe(200);
    const jar = new CookieJar().apply(publicSignUp);
    expect((await me(jar))?.email).toBe('public@example.test');

    // Protected again: Access decides on the next request.
    expect((await me(jar, dispatched('employee@example.test')))?.email).toBe(
      'employee@example.test',
    );
  });

  it('signs out on a protected request, and Access signs the visitor in again on the next', async () => {
    const jar = new CookieJar();
    await me(jar, dispatched('leaving@example.test'));
    const signOut = await fetch(`${app.server.base}/api/auth/sign-out`, {
      method: 'POST',
      headers: { origin: app.server.base, ...dispatched('leaving@example.test'), ...jar.header() },
    });
    expect(signOut.status).toBe(200);
    jar.apply(signOut);
    expect(jar.hasSession()).toBe(false);
    expect((await me(jar, dispatched('leaving@example.test')))?.email).toBe('leaving@example.test');
  });

  it('answers 404 to a session cookie used on another auth endpoint while protected', async () => {
    // A cookie from when the project was public, presented on a protected request.
    const signedUp = await signUp('cookie-owner@example.test');
    const stolen = new CookieJar().apply(signedUp);
    expect(stolen.hasSession()).toBe(true);
    const updateUser = await fetch(`${app.server.base}/api/auth/update-user`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: app.server.base,
        ...dispatched('someone@example.test'),
        ...stolen.header(),
      },
      body: JSON.stringify({ name: 'Changed' }),
    });
    expect(updateUser.status).toBe(404);
    // The request carried someone else, so the cookie's session ended too.
    expect(await me(stolen)).toBeNull();
    const signIn = await fetch(`${app.server.base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base },
      body: JSON.stringify({ email: 'cookie-owner@example.test', password: 'password-123456' }),
    });
    expect(await signIn.json()).toMatchObject({ user: { name: 'Signed Up' } });
  });

  it('gives a WebSocket room the person dispatch verified, and nobody on a public request', async () => {
    const base = app.server.base;
    const whoami = await upgrade(base, '/socket?whoami', dispatched('Room@Example.test'));
    expect(JSON.parse(whoami.body)).toEqual({ email: 'room@example.test' });
    expect((await upgrade(base, '/socket', dispatched('room@example.test'))).status).toBe(101);
    expect((await upgrade(base, '/socket', {})).status).toBe(401);
  });

  function signIn(email: string) {
    return fetch(`${app.server.base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base },
      body: JSON.stringify({ email, password: 'password-123456' }),
    });
  }

  it('takes over an unverified account: its password and sessions no longer work', async () => {
    // Someone signs up with alice's email while the project is public. Nothing verifies it.
    const attacker = new CookieJar().apply(await signUp('alice@example.test'));
    expect((await me(attacker))?.email).toBe('alice@example.test');

    // Protected: Access signs the real alice in, into that account.
    expect((await me(new CookieJar(), dispatched('alice@example.test')))?.email).toBe(
      'alice@example.test',
    );

    // Public again: neither the password nor the earlier session gets in.
    expect(await me(attacker)).toBeNull();
    expect((await signIn('alice@example.test')).status).toBe(401);
  });

  it('leaves a verified account its password and sessions', async () => {
    const owner = new CookieJar().apply(await signUp('verified@example.test'));
    const verified = await fetch(`${app.server.base}/verify-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base },
      body: JSON.stringify({ email: 'verified@example.test' }),
    });
    expect(verified.status).toBe(204);

    expect((await me(new CookieJar(), dispatched('verified@example.test')))?.email).toBe(
      'verified@example.test',
    );

    expect((await me(owner))?.email).toBe('verified@example.test');
    expect((await signIn('verified@example.test')).status).toBe(200);
  });

  it('keeps a session Access started after the project goes public', async () => {
    const jar = new CookieJar();
    await me(jar, dispatched('stays@example.test'));
    expect((await me(jar))?.email).toBe('stays@example.test');
  });

  it('ignores VOID_DEV_ACCESS_EMAIL in a production build', async () => {
    expect(await me(new CookieJar())).toBeNull();
  });
});

describe('Access sign-in racing password sign-up and sign-in (production)', () => {
  const app = startApp('production', {}, { raceHooks: true });

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(app.server.base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base, ...headers },
      body: JSON.stringify(body),
    });
  }

  function signIn(email: string) {
    return post('/api/auth/sign-in/email', { email, password: 'password-123456' });
  }

  async function me(jar: CookieJar, headers: Record<string, string> = {}) {
    const response = await fetch(`${app.server.base}/me`, {
      headers: { ...headers, ...jar.header() },
    });
    jar.apply(response);
    return response.status === 401 ? null : await response.json<{ email: string }>();
  }

  it('takes over an account a password sign-up created while Access was signing its email in', async () => {
    expect((await me(new CookieJar(), dispatched('raced-signup@example.test')))?.email).toBe(
      'raced-signup@example.test',
    );
    expect((await signIn('raced-signup@example.test')).status).toBe(401);
    const left = await fetch(`${app.server.base}/credentials?email=raced-signup@example.test`);
    expect((await left.json<{ rows: { account: Array<string> } }>()).rows.account).toEqual([]);
  });

  it('deletes every credential on an unverified account it takes over', async () => {
    expect(
      (
        await post('/api/auth/sign-up/email', {
          email: 'everything@example.test',
          password: 'password-123456',
          name: 'Everything',
        })
      ).status,
    ).toBe(200);
    expect((await post('/credentials', { email: 'everything@example.test' })).status).toBe(204);
    const seeded = await fetch(`${app.server.base}/credentials?email=everything@example.test`);
    expect(await seeded.json()).toMatchObject({
      rows: {
        account: expect.arrayContaining(['credential', 'github']),
        twoFactor: ['twoFactor'],
        walletAddress: ['walletAddress'],
        passkey: ['passkey'],
        apikey: ['apikey'],
      },
      user: { emailVerified: false, twoFactorEnabled: true, phoneNumberVerified: true },
    });

    expect((await me(new CookieJar(), dispatched('everything@example.test')))?.email).toBe(
      'everything@example.test',
    );

    const left = await fetch(`${app.server.base}/credentials?email=everything@example.test`);
    expect(await left.json()).toEqual({
      rows: {
        account: [],
        session: ['session'],
        twoFactor: [],
        walletAddress: [],
        passkey: [],
        apikey: [],
      },
      user: {
        emailVerified: true,
        twoFactorEnabled: false,
        phoneNumber: null,
        phoneNumberVerified: false,
      },
    });
  });

  /**
   * Holds the request `send` starts at `point`, lets Access sign `email` in (taking the account
   * over) meanwhile, then lets the request finish.
   */
  async function takeOverDuring(point: string, email: string, send: () => Promise<Response>) {
    expect((await post('/gate', { point })).status).toBe(204);
    const attempt = send();
    await vi.waitFor(async () => {
      expect(await (await fetch(`${app.server.base}/gate`)).json()).toEqual({ waiting: true });
    });
    expect((await me(new CookieJar(), dispatched(email)))?.email).toBe(email);
    await post('/gate', { point: null });
    return await attempt;
  }

  async function credentials(email: string) {
    const response = await fetch(`${app.server.base}/credentials?email=${email}`);
    return await response.json<{ rows: Record<string, Array<string>> }>();
  }

  async function signUp(email: string) {
    const response = await post('/api/auth/sign-up/email', {
      email,
      password: 'password-123456',
      name: 'Signed Up',
    });
    expect(response.status).toBe(200);
    return new CookieJar().apply(response);
  }

  it('refuses a password sign-in that read the password before the takeover', async () => {
    await signUp('racer@example.test');
    const response = await takeOverDuring('session:/sign-in/email', 'racer@example.test', () =>
      signIn('racer@example.test'),
    );
    expect(response.status).toBe(401);
    expect(await me(new CookieJar().apply(response))).toBeNull();
  });

  it('refuses a sign-up whose password login lands after the takeover', async () => {
    const response = await takeOverDuring('user:/sign-up/email', 'split@example.test', () =>
      post('/api/auth/sign-up/email', {
        email: 'split@example.test',
        password: 'password-123456',
        name: 'Split',
      }),
    );
    expect(response.status).toBe(401);
    // Better Auth runs the guard once the request is done, so a cookie may name the deleted session.
    expect(await me(new CookieJar().apply(response))).toBeNull();
    // Only Access's session, and no password.
    expect((await credentials('split@example.test')).rows).toMatchObject({
      account: [],
      session: ['session'],
    });
    expect((await signIn('split@example.test')).status).toBe(401);
  });

  async function signUpHeldAtPasswordLogin(email: string) {
    const response = await takeOverDuring('account:/sign-up/email', email, () =>
      post('/api/auth/sign-up/email', { email, password: 'password-123456', name: 'Held' }),
    );
    expect(response.status).toBe(401);
    const jar = new CookieJar().apply(response);
    expect(await me(jar)).toBeNull();
    expect((await credentials(email)).rows).toMatchObject({ account: [], session: ['session'] });
    return jar;
  }

  it('refuses a sign-up held before its password login while Access takes over', async () => {
    await signUpHeldAtPasswordLogin('held@example.test');
  });

  it('leaves a refused sign-up no cached session cookie', async () => {
    expect((await post('/gate', { cookieCache: true })).status).toBe(204);
    try {
      const jar = await signUpHeldAtPasswordLogin('held-cached@example.test');
      expect(
        Array.from(jar.cookies.keys()).filter((name) => name.endsWith('session_data')),
      ).toEqual([]);
    } finally {
      await post('/gate', { cookieCache: false });
    }
  });

  it('deletes a credential a plugin saves during the takeover and refuses the request', async () => {
    const attacker = await signUp('late-passkey@example.test');
    // The endpoint reads the session, then waits to save its passkey.
    const response = await takeOverDuring('passkey:register', 'late-passkey@example.test', () =>
      post('/api/auth/passkey/fixture-register', {}, attacker.header()),
    );
    expect(response.status).toBe(401);
    expect((await credentials('late-passkey@example.test')).rows).toMatchObject({
      passkey: [],
      session: ['session'],
    });
  });

  it('refuses the new session of a password change that raced the takeover', async () => {
    const attacker = await signUp('changer@example.test');
    const response = await takeOverDuring('session:/change-password', 'changer@example.test', () =>
      post(
        '/api/auth/change-password',
        {
          currentPassword: 'password-123456',
          newPassword: 'password-654321',
          revokeOtherSessions: true,
        },
        attacker.header(),
      ),
    );
    expect(response.status).toBe(401);
    expect(await me(attacker.apply(response))).toBeNull();
    expect((await credentials('changer@example.test')).rows).toMatchObject({
      account: [],
      session: ['session'],
    });
  });

  it('refuses a two-factor challenge opened before the takeover', async () => {
    const attacker = await signUp('two-factor@example.test');
    const enabled = await post(
      '/api/auth/two-factor/enable',
      { password: 'password-123456' },
      attacker.header(),
    );
    expect(enabled.status).toBe(200);
    const { backupCodes } = await enabled.json<{ backupCodes: Array<string> }>();

    // Signing in with the password opens a challenge for the second factor.
    const challenge = new CookieJar();
    const signedIn = await signIn('two-factor@example.test');
    challenge.apply(signedIn);
    expect(await signedIn.json()).toMatchObject({ twoFactorRedirect: true });

    expect((await me(new CookieJar(), dispatched('two-factor@example.test')))?.email).toBe(
      'two-factor@example.test',
    );

    const verified = await post(
      '/api/auth/two-factor/verify-backup-code',
      { code: backupCodes[0] },
      challenge.header(),
    );
    expect(verified.ok).toBe(false);
    expect(await me(challenge.apply(verified))).toBeNull();
  });

  it('still signs the person in through Access right after a takeover', async () => {
    await signUp('returning@example.test');
    expect((await me(new CookieJar(), dispatched('returning@example.test')))?.email).toBe(
      'returning@example.test',
    );
    // Another browser, while the takeover still holds off every other sign-in.
    const second = new CookieJar();
    expect((await me(second, dispatched('returning@example.test')))?.email).toBe(
      'returning@example.test',
    );
    expect(second.hasSession()).toBe(true);
  });
});

describe('Access sign-in on void dev with VOID_DEV_ACCESS_EMAIL', () => {
  const app = startApp('dev', { VOID_DEV_ACCESS_EMAIL });

  it('signs in that person, as on a protected project', async () => {
    const response = await fetch(`${app.server.base}/me`);
    expect(await response.json()).toEqual({ email: 'developer@example.test', name: 'developer' });
    const signUp = await fetch(`${app.server.base}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base },
      body: JSON.stringify({ email: 'a@example.test', password: 'password-123456', name: 'A' }),
    });
    expect(signUp.status).toBe(404);
  });
});

describe('void dev without VOID_DEV_ACCESS_EMAIL', () => {
  const app = startApp('dev', {});

  it('signs nobody in and leaves the app’s own sign-in on, as on a public project', async () => {
    expect((await fetch(`${app.server.base}/me`)).status).toBe(401);
    const signUp = await fetch(`${app.server.base}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base },
      body: JSON.stringify({ email: 'a@example.test', password: 'password-123456', name: 'A' }),
    });
    expect(signUp.status).toBe(200);
  });
});
