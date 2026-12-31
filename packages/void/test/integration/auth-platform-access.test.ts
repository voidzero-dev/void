import { mkdir, mkdtemp, rm, symlink, writeFile, realpath } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const cli = join(packageRoot, 'dist/cli/cli.mjs');
const VOID_DEV_ACCESS_EMAIL = 'Developer@Example.test';

/**
 * A Void app with Void auth and, unless `ownAuth`, no `auth.ts`: nothing about Access anywhere.
 * The vars are the ones a Void platform deploys with a project's Worker.
 */
async function createApp({ ownAuth = false }: { ownAuth?: boolean } = {}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'void-platform-access-')));
  const write = async (path: string, source: string) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await write('package.json', JSON.stringify({ type: 'module', name: 'platform-access-fixture' }));
  await write(
    'vite.config.mjs',
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  await write(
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
  await write('routes/index.ts', 'export const GET = () => new Response("ok");\n');
  // The guide's example, as a route: `requireAuth()` returns the person Access signed in.
  await write(
    'routes/me.ts',
    `import { defineHandler } from 'void';
import { requireAuth } from 'void/auth';

export const GET = defineHandler((c) => {
  const user = requireAuth(c);
  return { email: user.email, name: user.name };
});
`,
  );
  // Who is signed in here, and in a call of the app to itself.
  await write(
    'routes/call-me.ts',
    `import { defineHandler } from 'void';
import { getUser } from 'void/auth';
import { fetch } from 'void/client';
export const POST = defineHandler(async (c) => {
  const headers = await c.req.json();
  const inner = await fetch('/me', { retry: 0, headers }).then(({ email }) => email, ({ status }) => status);
  return { here: getUser()?.email ?? null, inner };
});
`,
  );
  if (ownAuth) {
    // Auth of its own: the defaults, with email and password sign-in.
    await write(
      'auth.ts',
      `import { defineAuth } from 'void/auth';

export default defineAuth(({ defaults }) => defaults);
`,
    );
  }
  // Stands in for a verification email the person followed.
  await write(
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
  await write(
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

async function run(
  cwd: string,
  entry: string,
  args: Array<string>,
  env: NodeJS.ProcessEnv = {},
): Promise<void> {
  const result = await spawnAsync(process.execPath, [entry, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, ...env },
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

async function build(root: string): Promise<void> {
  // The preview reads the local D1 database, which needs the auth tables first.
  await run(root, cli, ['db', 'push']);
  // Set for the build too: a production build must ignore it.
  await run(root, vp, ['build'], { NODE_ENV: 'production', VOID_DEV_ACCESS_EMAIL });
}

function serve(root: string, mode: 'dev' | 'production', env: NodeJS.ProcessEnv = {}) {
  return startServer(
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
        { cwd: root, env: { ...process.env, VOID_INSPECTOR_PORT: 'false', ...env } },
      ),
    60_000,
    { expectStatus: 200 },
  );
}

async function cleanupApp({ server, root }: { server?: StartedServer; root?: string }) {
  if (server) {
    await killChild(server.child);
  }
  if (root) {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function startApp(
  mode: 'dev' | 'production',
  env: NodeJS.ProcessEnv,
  fixture: { ownAuth?: boolean } = {},
) {
  const state: { root: string; server: StartedServer } = {} as never;
  beforeAll(async () => {
    state.root = await createApp(fixture);
    if (mode === 'production') {
      await build(state.root);
    }
    state.server = await serve(state.root, mode, env);
  }, 150_000);
  afterAll(() => cleanupApp(state));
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

  it('signs a call of the app to itself in as its caller', async () => {
    const person = 'person@example.test';
    const jar = new CookieJar();
    const call = async (origin: string, own: Record<string, string> = {}) => {
      const response = await fetch(`${app.server.base}/call-me`, {
        method: 'POST',
        headers: { ...dispatched(person), 'content-type': 'application/json', origin },
        body: JSON.stringify(own),
      });
      jar.apply(response);
      return response.json<unknown>();
    };
    expect(await call(app.server.base)).toEqual({ here: person, inner: person });
    expect(await call('https://other.example')).toEqual({ here: null, inner: 401 });
    // The caller goes on with the session it has.
    expect(await call(app.server.base, dispatched('other@example.test'))).toEqual({
      here: person,
      inner: 'other@example.test',
    });
    const next = await get('/me', jar, dispatched(person));
    expect(next.status).toBe(200);
    expect(next.headers.getSetCookie()).toEqual([]);
  });

  it('names a user from the email when the token has no name', async () => {
    expect(await me(new CookieJar(), dispatched('no.name@example.test'))).toEqual({
      email: 'no.name@example.test',
      name: 'no.name',
    });
  });

  it('gives a user named after the email the name Access sends later, in the same browser', async () => {
    const jar = new CookieJar();
    expect(await me(jar, dispatched('later@example.test'))).toEqual({
      email: 'later@example.test',
      name: 'later',
    });
    expect(await me(jar, dispatched('later@example.test', 'Later Name'))).toEqual({
      email: 'later@example.test',
      name: 'Later Name',
    });
  });

  it('keeps a name the person chose over the name Access sends', async () => {
    const jar = new CookieJar();
    await me(jar, dispatched('chooser@example.test'));
    // Public for a while: the Access session continues, and the person picks a name.
    const updated = await fetch(`${app.server.base}/api/auth/update-user`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base, ...jar.header() },
      body: JSON.stringify({ name: 'Chosen Name' }),
    });
    expect(updated.status).toBe(200);
    jar.apply(updated);
    expect(await me(jar, dispatched('chooser@example.test', 'Token Name'))).toEqual({
      email: 'chooser@example.test',
      name: 'Chosen Name',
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

  it('takes over an unverified account whose password session is still open in the same browser', async () => {
    // Signed up while the project was public, and still signed in when it becomes protected.
    const jar = new CookieJar().apply(await signUp('stayed@example.test'));
    expect((await me(jar))?.email).toBe('stayed@example.test');

    // The first protected visit, with that session's cookie.
    const session = await fetch(`${app.server.base}/api/auth/get-session`, {
      headers: { ...dispatched('stayed@example.test'), ...jar.header() },
    });
    jar.apply(session);
    expect(await session.json()).toMatchObject({
      user: { email: 'stayed@example.test', emailVerified: true },
    });

    // The browser stays signed in through Access, and the password is gone, not just refused
    // while the takeover holds.
    expect((await me(jar, dispatched('stayed@example.test')))?.email).toBe('stayed@example.test');
    const signedIn = await signIn('stayed@example.test');
    expect(signedIn.status).toBe(401);
    expect(await signedIn.json()).toMatchObject({ code: 'INVALID_EMAIL_OR_PASSWORD' });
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

describe('an app with an auth.ts on a protected Void platform project (production)', () => {
  const app = startApp('production', {}, { ownAuth: true });

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(app.server.base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: app.server.base, ...headers },
      body: JSON.stringify(body),
    });
  }

  async function me(jar: CookieJar, headers: Record<string, string> = {}) {
    const response = await fetch(`${app.server.base}/me`, {
      headers: { ...headers, ...jar.header() },
    });
    jar.apply(response);
    return response.status === 401 ? null : await response.json<{ email: string }>();
  }

  it('keeps its own sign-in and sessions, and Access signs nobody in', async () => {
    // Signed up while the project was public, with an email nobody verified.
    const signedUp = await post('/api/auth/sign-up/email', {
      email: 'owner@example.test',
      password: 'password-123456',
      name: 'Owner',
    });
    expect(signedUp.status).toBe(200);
    const owner = new CookieJar().apply(signedUp);

    // Protected now. Access verified that email in another browser, and signs nobody in.
    expect(await me(new CookieJar(), dispatched('owner@example.test'))).toBeNull();
    // The password still signs in, on a protected request too.
    const signIn = await post(
      '/api/auth/sign-in/email',
      { email: 'owner@example.test', password: 'password-123456' },
      dispatched('owner@example.test'),
    );
    expect(signIn.status).toBe(200);
    // And the session from before still works.
    expect((await me(owner))?.email).toBe('owner@example.test');
  });
});

describe('an Access user getting back in once the project is public (production)', () => {
  const state: { root?: string; server?: StartedServer } = {};
  afterAll(() => cleanupApp(state));

  function post(path: string, body: unknown, jar = new CookieJar()) {
    return fetch(state.server!.base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: state.server!.base, ...jar.header() },
      body: JSON.stringify(body),
    });
  }

  async function me(jar: CookieJar, headers: Record<string, string> = {}) {
    const response = await fetch(`${state.server!.base}/me`, {
      headers: { ...headers, ...jar.header() },
    });
    jar.apply(response);
    return response.status === 401 ? null : await response.json<{ email: string; name: string }>();
  }

  it('resets the password Access never gave them, then signs in to the same account', async () => {
    const root = await createApp();
    state.root = root;
    await build(root);
    state.server = await serve(root, 'production');

    // Protected: Access creates the user, who has no password.
    const person = { email: 'returning@example.test', name: 'Returning Person' };
    expect(await me(new CookieJar(), dispatched(person.email, person.name))).toEqual(person);
    await killChild(state.server.child);
    state.server = undefined;

    // Before the project goes public, the app sets up password reset, as the guide says. The
    // fixture's sender keeps each reset token where the test can read it, in place of an email.
    const write = async (path: string, source: string) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source);
    };
    await write('fixture-outbox.ts', 'export const outbox = new Map<string, string>();\n');
    await write(
      'routes/outbox.ts',
      `import { outbox } from '../fixture-outbox.ts';
export const GET = (c) => Response.json({ token: outbox.get(c.req.query('email')) ?? null });
`,
    );
    await write(
      'auth.ts',
      `import { defineAuth } from 'void/auth';
import { outbox } from './fixture-outbox.ts';

export default defineAuth(({ defaults }) => ({
  ...defaults,
  emailAndPassword: {
    ...defaults.emailAndPassword,
    enabled: true,
    sendResetPassword: async ({ user, token }) => {
      outbox.set(user.email, token);
    },
  },
}));
`,
    );
    await build(root);
    state.server = await serve(root, 'production');

    // Public: requests carry no Access identity.
    expect(await me(new CookieJar())).toBeNull();
    expect((await post('/api/auth/request-password-reset', { email: person.email })).status).toBe(
      200,
    );
    const outbox = await fetch(`${state.server.base}/outbox?email=${person.email}`);
    const { token } = await outbox.json<{ token: string | null }>();
    expect(token).toEqual(expect.any(String));
    const reset = await post('/api/auth/reset-password', {
      token,
      newPassword: 'new-password-123456',
    });
    expect(reset.status).toBe(200);

    const signIn = await post('/api/auth/sign-in/email', {
      email: person.email,
      password: 'new-password-123456',
    });
    expect(signIn.status).toBe(200);
    // The account Access created, with the name its token gave it.
    expect(await me(new CookieJar().apply(signIn))).toEqual(person);
  }, 300_000);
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
