import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile, realpath } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { JWTPayload } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const cli = join(packageRoot, 'dist/cli/cli.mjs');
const AUDIENCE = 'app-aud';
const DEV_EMAIL = 'dev@example.test';

const teamKey = await generateKeyPair('RS256', { extractable: true });
const publicJwk = { ...(await exportJWK(teamKey.publicKey)), kid: 'team-key', use: 'sig' };

/** Serves a team's certs, or fails like an unreachable Access when `up` is false. */
async function certsServer(up: boolean) {
  const server = createServer((request, response) => {
    if (up && request.url === '/cdn-cgi/access/certs') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ keys: [publicJwk] }));
      return;
    }
    response.writeHead(503).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, team: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const certs = await certsServer(true);
const team = certs.team;
// The fixture app uses this team for its `outage.localhost` origin.
const outage = await certsServer(false);

/**
 * `fetch` with a `Host` header naming another origin on the same server. Fetch won't set
 * `Host`, so this goes through node:http.
 */
function fetchWithHost(
  host: string,
  url: string,
  init: { method: string; headers: Record<string, string> },
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: init.method, headers: { ...init.headers, host } });
    req.on('response', (incoming) => {
      let body = '';
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk: string) => (body += chunk));
      incoming.on('end', () => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
            headers.append(name, item);
          }
        }
        resolve(new Response(body, { status: incoming.statusCode, headers }));
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function sign(claims: JWTPayload = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: team,
    aud: [AUDIENCE],
    email: 'Person@Example.test',
    name: 'Person Example',
    type: 'app',
    iat: now - 60,
    exp: now + 3600,
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'team-key' })
    .sign(teamKey.privateKey);
}

/**
 * A Void app whose `auth.ts` signs people in with `cloudflareAccess()`. `platform` adds the
 * binding that Void platform dispatch deploys with Workers it sets Access identity headers for.
 */
const VOID_DEV_ACCESS_EMAIL = 'developer@example.test';

async function createApp({ platform = false }: { platform?: boolean } = {}): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'void-cloudflare-access-')));
  const write = async (path: string, source: string) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await write(
    'package.json',
    JSON.stringify({ type: 'module', name: 'cloudflare-access-fixture' }),
  );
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
          ACCESS_TEAM_DOMAIN: team,
          ACCESS_OUTAGE_TEAM_DOMAIN: outage.team,
          ACCESS_AUD: AUDIENCE,
          BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters',
          ...(platform ? { __VOID_ACCESS_IDENTITY: '1', __PROJECT_ID: 'project-a' } : {}),
        },
      },
    })};`,
  );
  await write(
    'auth.ts',
    `import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';

// One config per origin: outage.localhost uses a team whose certs are down, and
// no-audience.localhost an empty audience.
export default defineAuth(({ defaults, env, origin }) => ({
  ...defaults,
  user: {
    additionalFields: {
      secretNote: { type: 'string', required: false, returned: false, defaultValue: 'hidden' },
    },
  },
  plugins: [
    cloudflareAccess({
      teamDomain: String(
        new URL(origin).hostname === 'outage.localhost'
          ? env.ACCESS_OUTAGE_TEAM_DOMAIN
          : env.ACCESS_TEAM_DOMAIN,
      ),
      // An empty audience is a disabled config: nobody signs in, not even devUser.
      audience: new URL(origin).hostname === 'no-audience.localhost' ? '' : String(env.ACCESS_AUD),
      devUser: { email: ${JSON.stringify(DEV_EMAIL)}, name: 'Dev User' },
    }),
  ],
}));
`,
  );
  const route = `import { getUser } from 'void/auth';
export const GET = () => Response.json({ email: getUser()?.email ?? null, name: getUser()?.name ?? null });
export const POST = GET;
`;
  await write('routes/index.ts', 'export const GET = () => new Response("ok");\n');
  await write('routes/me.ts', route);
  // Calls `/me`, or `path`, with the method and headers it's sent, and reports who is signed in there
  // and here.
  await write(
    'routes/call-me.ts',
    `import { defineHandler } from 'void';
import { getUser } from 'void/auth';
import { fetch } from 'void/client';
const signedIn = () => getUser()?.email ?? null;
export const POST = defineHandler(async (c) => {
  const before = signedIn();
  const { method, path = '/me', ...headers } = await c.req.json();
  const { email } = await fetch(path, { method, headers });
  return { before, inner: email, after: signedIn() };
});
`,
  );
  await write(
    'routes/identity.ts',
    `import { defineHandler, getAccessIdentity } from 'void';
export const GET = defineHandler((c) => Response.json(getAccessIdentity(c.req.raw)));
`,
  );
  // Calls Better Auth directly with the request's own headers, as an app handler may.
  await write(
    'routes/handler-session.ts',
    `import { defineHandler } from 'void';
import { getAuth } from 'void/auth';
export const GET = defineHandler(async (c) => {
  const result = await getAuth(c).api.getSession({ headers: c.req.raw.headers });
  return Response.json({ id: result?.session.id ?? null });
});
`,
  );
  // Accepts any message, so the fixture needs no schema library.
  const anything =
    "{ '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } }";
  await write(
    'routes/socket.ws.ts',
    `import { getSession } from 'void/auth';
import { defineWebSocket } from 'void/ws';
export default defineWebSocket({
  messages: { client: ${anything}, server: ${anything} },
  onBeforeConnect(ctx) {
    // \`?whoami\` reports the room's user and session instead of connecting.
    if (new URL(ctx.request.url).searchParams.has('whoami')) {
      return Response.json({ email: ctx.user?.email ?? null, session: getSession()?.session ?? null });
    }
    if (!ctx.user) {
      return new Response('Unauthorized', { status: 401 });
    }
  },
  onRequest: (ctx) =>
    Response.json({ email: ctx.user?.email ?? null, token: getSession()?.session.token ?? null }),
});
`,
  );
  // Adds the Worker's user to a `?whoami` answer from a room, and with `?whoami=call` who its call
  // of `/me` signs in.
  await write(
    'middleware/02.whoami.ts',
    `import { defineMiddleware } from 'void';
import { getUser } from 'void/auth';
import { fetch } from 'void/client';
export default defineMiddleware(async (c, next) => {
  if (c.req.query('whoami') === undefined) {
    return next();
  }
  const worker = getUser()?.email ?? '';
  const called = c.req.query('whoami') === 'call' ? await fetch('/me') : null;
  await next();
  c.res = new Response(c.res.body, c.res);
  c.res.headers.set('x-worker-user', worker);
  if (called) c.res.headers.set('x-called-user', called.email ?? 'nobody');
});
`,
  );
  await write(
    'middleware/01.rewrite.ts',
    `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (c.req.path === '/rewritten-socket') {
    return c.rewrite('/socket');
  }
  if (c.req.path === '/rewritten-session') {
    return c.rewrite('/api/auth/get-session');
  }
  if (c.req.path === '/rewritten-handler-session') {
    return c.rewrite('/handler-session');
  }
  await next();
});
`,
  );
  await write(
    'routes/user-fields.ts',
    "import { getUser } from 'void/auth';\nexport const GET = () => Response.json(Object.keys(getUser() ?? {}).sort());\n",
  );
  await write(
    'routes/session-count.ts',
    "import { env } from 'cloudflare:workers';\nexport const GET = async () => Response.json(await env.DB.prepare('select count(*) as count from session').first('count'));\n",
  );
  await write(
    'routes/user-count.ts',
    "import { env } from 'cloudflare:workers';\nexport const GET = async () => Response.json(await env.DB.prepare('select count(*) as count from user').first('count'));\n",
  );
  return root;
}

/** A browser's cookie jar for one origin: later cookies replace earlier ones, Max-Age=0 removes one. */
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

  header(): string {
    return Array.from(this.cookies, ([name, value]) => `${name}=${value}`).join('; ');
  }

  sessionToken(): string | undefined {
    for (const [name, value] of this.cookies) {
      if (name.endsWith('better-auth.session_token')) {
        return value;
      }
    }
    return undefined;
  }
}

type Me = { email: string | null; name: string | null };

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

function describeApp(mode: 'dev' | 'production') {
  describe(`cloudflareAccess() in a Void app (${mode})`, () => {
    let root: string;
    let server: StartedServer;

    beforeAll(async () => {
      root = await createApp();
      if (mode === 'production') {
        // The preview reads the local D1 database, which needs the auth tables first.
        await run(root, cli, ['db', 'push']);
        // Set for the build too: a production build must ignore it.
        await run(root, vp, ['build'], { NODE_ENV: 'production', VOID_DEV_ACCESS_EMAIL });
      }
      server = await startServer(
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
            {
              cwd: root,
              env: { ...process.env, VOID_INSPECTOR_PORT: 'false', VOID_DEV_ACCESS_EMAIL },
            },
          ),
        60_000,
        { expectStatus: 200 },
      );
    }, 150_000);

    afterAll(async () => {
      if (server) {
        await killChild(server.child);
      }
      if (root) {
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });

    async function me(
      jar: CookieJar,
      {
        token,
        path = '/me',
        method = 'GET',
        headers = {},
        site,
      }: {
        token?: string;
        path?: string;
        method?: string;
        headers?: Record<string, string>;
        /** Sends the request to `<site>.localhost`, an origin with its own auth config. */
        site?: 'outage' | 'no-audience';
      } = {},
    ): Promise<{ response: Response; body: Me }> {
      const cookie = jar.header();
      const init = {
        method,
        headers: {
          ...headers,
          ...(token ? { 'cf-access-jwt-assertion': token } : {}),
          ...(cookie ? { cookie } : {}),
        },
      };
      const response = site
        ? await fetchWithHost(
            `${site}.localhost:${new URL(server.base).port}`,
            server.base + path,
            init,
          )
        : await fetch(server.base + path, init);
      jar.apply(response);
      const text = await response.text();
      expect(response.status, `${text}\n${server.output().slice(-3000)}`).toBe(200);
      return { response, body: JSON.parse(text) as Me };
    }

    async function signIn(): Promise<CookieJar> {
      const jar = new CookieJar();
      const { body } = await me(jar, { token: await sign() });
      expect(body).toEqual({ email: 'person@example.test', name: 'Person Example' });
      expect(jar.sessionToken()).toBeDefined();
      return jar;
    }

    it('signs a visitor in from a valid token and keeps the session while it verifies', async () => {
      const jar = await signIn();
      const session = jar.sessionToken();
      const { response, body } = await me(jar, { token: await sign() });
      expect(body.email).toBe('person@example.test');
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(jar.sessionToken()).toBe(session);
    });

    it('signs a call of the app to itself in as the visitor, or as the user of its own token', async () => {
      const call = async (visitor: Record<string, string>, own: Record<string, string>) => {
        const response = await fetch(`${server.base}/call-me`, {
          method: 'POST',
          headers: { ...visitor, 'content-type': 'application/json', origin: server.base },
          body: JSON.stringify(own),
        });
        const text = await response.text();
        expect(response.status, `${text}\n${server.output().slice(-3000)}`).toBe(200);
        return JSON.parse(text) as unknown;
      };
      // Signed in already, so that counting starts no session.
      const headers = {
        'cf-access-jwt-assertion': await sign(),
        cookie: (await signIn()).header(),
      };
      const count = async () =>
        (await fetch(`${server.base}/session-count`, { headers })).json<number>();
      const ada = { 'cf-access-jwt-assertion': await sign({ email: 'ada@example.test' }) };
      const bob = { 'cf-access-jwt-assertion': await sign({ email: 'bob@example.test' }) };
      const before = await count();
      expect(await call(ada, {})).toEqual({
        before: 'ada@example.test',
        inner: 'ada@example.test',
        after: 'ada@example.test',
      });
      // The call goes on with the session that the visitor's first request started.
      expect(await count()).toBe(before + 1);
      expect(await call(ada, bob)).toEqual({
        before: 'ada@example.test',
        inner: 'bob@example.test',
        after: 'ada@example.test',
      });
    });

    // On `void dev`, `devUser` signs in for any request without a token.
    const withoutToken = mode === 'dev' ? DEV_EMAIL : null;

    it('gives a call of the app to itself no more rights than the request that made it', async () => {
      const jar = await signIn();
      const call = async (origin: string, own: Record<string, string>) => {
        const response = await fetch(`${server.base}/call-me`, {
          method: 'POST',
          headers: {
            'cf-access-jwt-assertion': await sign(),
            cookie: jar.header(),
            'content-type': 'application/json',
            origin,
          },
          body: JSON.stringify(own),
        });
        return response.json<unknown>();
      };
      const person = 'person@example.test';
      for (const method of ['GET', 'POST']) {
        expect(await call(server.base, { method })).toEqual({
          before: person,
          inner: person,
          after: person,
        });
        expect(await call('https://other.example', { method })).toEqual({
          before: null,
          inner: withoutToken,
          after: null,
        });
      }
      const bob = { 'cf-access-jwt-assertion': await sign({ email: 'bob@example.test' }) };
      expect(await call('https://other.example', bob)).toEqual({
        before: null,
        inner: 'bob@example.test',
        after: null,
      });
    });

    it('ends the session when the token has expired', async () => {
      const jar = await signIn();
      const now = Math.floor(Date.now() / 1000);
      const { body } = await me(jar, { token: await sign({ iat: now - 7200, exp: now - 60 }) });
      expect(body.email).toBeNull();
      expect(jar.sessionToken()).toBeUndefined();
    });

    it('ends the session when the token is for another audience', async () => {
      const jar = await signIn();
      const { body } = await me(jar, { token: await sign({ aud: ['another-app'] }) });
      expect(body.email).toBeNull();
      expect(jar.sessionToken()).toBeUndefined();
    });

    it('ends the session when a request carries no token, even with the email header', async () => {
      const jar = await signIn();
      const session = jar.sessionToken();
      const { body } = await me(jar, {
        headers: { 'cf-access-authenticated-user-email': 'person@example.test' },
      });
      // The dev server falls back to the dev user; a production build signs nobody in.
      expect(body.email).toBe(mode === 'dev' ? DEV_EMAIL : null);
      expect(jar.sessionToken()).not.toBe(session);
      if (mode === 'production') {
        expect(jar.sessionToken()).toBeUndefined();
      }
    });

    it("replaces the session with the other person's when the token is for someone else", async () => {
      const jar = await signIn();
      const first = jar.sessionToken();
      const { body } = await me(jar, {
        token: await sign({ email: 'other@example.test', name: 'Other Person' }),
      });
      expect(body).toEqual({ email: 'other@example.test', name: 'Other Person' });
      expect(jar.sessionToken()).toBeDefined();
      expect(jar.sessionToken()).not.toBe(first);
    });

    it('signs the request out but keeps the session when the certs cannot be fetched', async () => {
      const jar = await signIn();
      const session = jar.sessionToken();
      const signedOut = await me(jar, {
        site: 'outage',
        token: await sign({ iss: outage.team }),
      });
      expect(signedOut.body.email).toBeNull();
      expect(signedOut.response.headers.getSetCookie()).toEqual([]);
      expect(jar.sessionToken()).toBe(session);

      const { body } = await me(jar, { token: await sign() });
      expect(body.email).toBe('person@example.test');
      expect(jar.sessionToken()).toBe(session);
    });

    async function sessionCount(): Promise<number> {
      // A token that doesn't verify, so the dev server doesn't sign the dev user in here.
      const response = await fetch(`${server.base}/session-count`, {
        headers: { 'cf-access-jwt-assertion': 'not-a-token' },
      });
      return await response.json<number>();
    }

    it('keeps the saved sessions as they are in a call of the app to itself', async () => {
      const email = 'caller@example.test';
      const token = await sign({ email });
      const jarOf = async (user: string) => {
        const jar = new CookieJar();
        await me(jar, { token: await sign({ email: user }) });
        return jar;
      };
      const other = 'called@example.test';
      const others = await jarOf(other);
      const called = { 'cf-access-jwt-assertion': await sign({ email: other }) };
      const calls: Array<[own: Record<string, string>, inner: string]> = [
        [{}, email],
        [{ path: '/socket' }, email],
        [{ cookie: 'theme=dark' }, email],
        [{ cookie: others.header() }, email],
        [called, other],
        [{ ...called, method: 'POST' }, other],
        [{ ...called, path: '/socket' }, other],
        [{ ...called, cookie: 'theme=dark' }, other],
      ];
      for (const [own, inner] of calls) {
        const label = JSON.stringify(Object.keys(own));
        const before = await sessionCount();
        const response = await fetch(`${server.base}/call-me`, {
          method: 'POST',
          headers: {
            'cf-access-jwt-assertion': token,
            'content-type': 'application/json',
            origin: server.base,
          },
          body: JSON.stringify(own),
        });
        const jar = new CookieJar().apply(response);
        expect(await response.json(), label).toEqual({ before: email, inner, after: email });
        // Only the caller's own session is new, and the browser goes on with it.
        expect(await sessionCount(), label).toBe(before + 1);
        const session = jar.sessionToken();
        expect(session, label).toBeDefined();
        expect((await me(jar, { token })).response.headers.getSetCookie(), label).toEqual([]);
        expect(jar.sessionToken(), label).toBe(session);
        expect(await sessionCount(), label).toBe(before + 1);
      }
      const kept = others.sessionToken();
      await me(others, { token: called['cf-access-jwt-assertion'] });
      expect(others.sessionToken()).toBe(kept);
    });

    it('creates one session row per signed-in request', async () => {
      const before = await sessionCount();
      // The lookup runs in Void's middleware and again in the `/api/auth` handler.
      const response = await fetch(`${server.base}/api/auth/get-session`, {
        headers: { 'cf-access-jwt-assertion': await sign() },
      });
      const jar = new CookieJar().apply(response);
      expect(await response.json()).toMatchObject({
        session: { token: jar.sessionToken()?.split('.')[0] },
      });
      expect(await sessionCount()).toBe(before + 1);

      await me(new CookieJar(), { token: await sign() });
      expect(await sessionCount()).toBe(before + 2);
    });

    describe('WebSocket upgrades', () => {
      type Upgraded = {
        status: number;
        cookies: Array<string>;
        headers: Record<string, unknown>;
        body: string;
      };

      /** Sends a WebSocket upgrade with an Access token and the jar's cookies, from `origin` (none when null). */
      function upgrade(
        path: string,
        token: string,
        {
          jar = new CookieJar(),
          origin = server.base,
        }: { jar?: CookieJar; origin?: string | null } = {},
      ): Promise<Upgraded> {
        const cookie = jar.header();
        return new Promise((resolve, reject) => {
          const req = httpRequest(server.base + path, {
            headers: {
              connection: 'Upgrade',
              upgrade: 'websocket',
              ...(origin ? { origin } : {}),
              'sec-websocket-version': '13',
              'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
              'cf-access-jwt-assertion': token,
              ...(cookie ? { cookie } : {}),
            },
          });
          req.on('upgrade', (response, socket) => {
            socket.destroy();
            resolve({
              status: response.statusCode ?? 0,
              cookies: response.headers['set-cookie'] ?? [],
              headers: response.headers,
              body: '',
            });
          });
          req.on('response', (response) => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk: string) => (body += chunk));
            response.on('end', () =>
              resolve({
                status: response.statusCode ?? 0,
                cookies: response.headers['set-cookie'] ?? [],
                headers: response.headers,
                body,
              }),
            );
          });
          req.on('error', reject);
          req.end();
        });
      }

      /** The user the Worker and the room each give an upgrade, without connecting. */
      async function whoami(
        token: string,
        options?: { jar?: CookieJar; origin?: string | null },
      ): Promise<{ worker: string | null; room: string | null; cookies: Array<string> }> {
        const answer = await upgrade('/socket?whoami', token, options);
        expect(answer.status, answer.body).toBe(200);
        return {
          worker: (answer.headers['x-worker-user'] as string | undefined) || null,
          room: (JSON.parse(answer.body) as { email: string | null }).email,
          cookies: answer.cookies,
        };
      }

      async function signInTo(path: string, token: string): Promise<CookieJar> {
        const response = await fetch(server.base + path, {
          headers: { origin: server.base, 'cf-access-jwt-assertion': token },
        });
        await response.body?.cancel();
        const jar = new CookieJar().apply(response);
        expect(jar.sessionToken()).toBeDefined();
        return jar;
      }

      const cleared = (cookies: Array<string>) =>
        cookies.some((cookie) => cookie.includes('better-auth.session_token=;'));

      // The route refuses a connection without a user, so 101 means the connection has one.
      it('gives an upgrade without a session the token’s user and saves no session', async () => {
        const before = await sessionCount();
        const token = await sign({ email: 'socket@example.test' });
        for (let attempt = 0; attempt < 3; attempt++) {
          const upgraded = await upgrade('/socket', token);
          expect(upgraded.status).toBe(101);
          expect(upgraded.cookies).toEqual([]);
        }
        expect(await whoami(token)).toEqual({
          worker: 'socket@example.test',
          room: 'socket@example.test',
          cookies: [],
        });
        expect(await sessionCount()).toBe(before);
      });

      // A Node client, like the one in the WebSockets guide, may send no Origin.
      it('gives an upgrade without an Origin the token’s user and saves no session', async () => {
        const before = await sessionCount();
        const token = await sign({ email: 'node-client@example.test' });
        expect((await upgrade('/socket', token, { origin: null })).status).toBe(101);
        expect(await whoami(token, { origin: null })).toEqual({
          worker: 'node-client@example.test',
          room: 'node-client@example.test',
          cookies: [],
        });
        expect(await sessionCount()).toBe(before);
      });

      it('gives a connection’s session the lifetime of a saved session', async () => {
        type Lifetime = { session: { createdAt: string; expiresAt: string } };
        const lifetime = ({ session }: Lifetime) =>
          Date.parse(session.expiresAt) - Date.parse(session.createdAt);
        const token = await sign({ email: 'lifetime@example.test' });
        const connection = await upgrade('/socket?whoami', token);
        const saved = await fetch(`${server.base}/api/auth/get-session`, {
          headers: { 'cf-access-jwt-assertion': token },
        });
        const expected = lifetime(await saved.json<Lifetime>());
        expect(expected).toBeGreaterThan(5 * 60 * 1000);
        expect(Math.abs(lifetime(JSON.parse(connection.body) as Lifetime) - expected)).toBeLessThan(
          2000,
        );
      });

      it('gives an upgrade from an untrusted origin no user', async () => {
        const before = await sessionCount();
        const token = await sign({ email: 'socket@example.test' });
        const origin = 'https://attacker.example';
        expect((await upgrade('/socket', token, { origin })).status).toBe(401);
        expect(await whoami(token, { origin })).toEqual({ worker: null, room: null, cookies: [] });
        expect(await sessionCount()).toBe(before);
      });

      it("gives the Worker's calls of the app to itself the same user as the upgrade", async () => {
        const token = await sign();
        const jar = await signInTo('/me', token);
        const called = async (origin: string) =>
          (await upgrade('/socket?whoami=call', token, { jar, origin })).headers['x-called-user'];
        expect(await called(server.base)).toBe('person@example.test');
        expect(await called('https://other.example')).toBe(withoutToken ?? 'nobody');
      });

      it("saves no session for the Worker's calls of the app to itself", async () => {
        const token = await sign({ email: 'socket@example.test' });
        const before = await sessionCount();
        for (const origin of [server.base, null, 'https://other.example']) {
          const { headers, cookies } = await upgrade('/socket?whoami=call', token, { origin });
          expect(headers['x-called-user']).toBe(
            origin === 'https://other.example' ? (withoutToken ?? 'nobody') : 'socket@example.test',
          );
          expect(cookies).toEqual([]);
        }
        expect(await sessionCount()).toBe(before);
      });

      it('neither replaces a session nor connects the token’s user from an untrusted origin', async () => {
        const jar = await signInTo('/me', await sign({ email: 'socket@example.test' }));
        const before = await sessionCount();
        // Void ignores the session cookie from an untrusted origin, so the session is untouched.
        expect(
          await whoami(await sign({ email: 'other-socket@example.test' }), {
            jar,
            origin: 'https://attacker.example',
          }),
        ).toEqual({ worker: null, room: null, cookies: [] });
        expect(await sessionCount()).toBe(before);
      });

      it('starts a session for the same request without Upgrade', async () => {
        const before = await sessionCount();
        await signInTo('/socket', await sign({ email: 'socket@example.test' }));
        expect(await sessionCount()).toBe(before + 1);
      });

      it('keeps the session an upgrade carries', async () => {
        const token = await sign({ email: 'socket@example.test' });
        const jar = await signInTo('/me', token);
        const before = await sessionCount();
        const upgraded = await upgrade('/socket', token, { jar });
        expect(upgraded.status).toBe(101);
        expect(upgraded.cookies).toEqual([]);
        expect(await whoami(token, { jar })).toEqual({
          worker: 'socket@example.test',
          room: 'socket@example.test',
          cookies: [],
        });
        expect(await sessionCount()).toBe(before);
      });

      it('ends the session an upgrade carries and connects the token’s user instead', async () => {
        const jar = await signInTo('/me', await sign({ email: 'socket@example.test' }));
        const before = await sessionCount();
        const answer = await whoami(await sign({ email: 'other-socket@example.test' }), { jar });
        expect(answer).toMatchObject({
          worker: 'other-socket@example.test',
          room: 'other-socket@example.test',
        });
        expect(cleared(answer.cookies)).toBe(true);
        expect(await sessionCount()).toBe(before - 1);
      });

      it('gives an upgrade through c.rewrite() its user', async () => {
        const token = await sign({ email: 'rewrite@example.test' });
        const before = await sessionCount();
        const cookieless = await upgrade('/rewritten-socket', token);
        expect(cookieless.status).toBe(101);
        expect(cookieless.cookies).toEqual([]);
        expect(await sessionCount()).toBe(before);

        const jar = await signInTo('/me', token);
        const withSession = await upgrade('/rewritten-socket', token, { jar });
        expect(withSession.status).toBe(101);
        expect(await sessionCount()).toBe(before + 1);
      });
    });

    it('creates one session row for a request rewritten to the session endpoint', async () => {
      const before = await sessionCount();
      const response = await fetch(`${server.base}/rewritten-session`, {
        headers: { 'cf-access-jwt-assertion': await sign({ email: 'endpoint@example.test' }) },
      });
      const jar = new CookieJar().apply(response);
      expect(await response.json()).toMatchObject({
        session: { token: jar.sessionToken()?.split('.')[0] },
      });
      expect(await sessionCount()).toBe(before + 1);
    });

    it('gives a rewritten handler that calls Better Auth the session the browser keeps', async () => {
      const before = await sessionCount();
      const token = await sign({ email: 'handler@example.test' });
      const jar = new CookieJar();
      const first = await fetch(`${server.base}/rewritten-handler-session`, {
        headers: { 'cf-access-jwt-assertion': token },
      });
      jar.apply(first);
      const { id } = await first.json<{ id: string | null }>();
      expect(id).not.toBeNull();
      const next = await fetch(`${server.base}/handler-session`, {
        headers: { 'cf-access-jwt-assertion': token, cookie: jar.header() },
      });
      expect(await next.json()).toEqual({ id });
      expect(await sessionCount()).toBe(before + 1);
    });

    it('gives a WebSocket route the session its HTTP request started', async () => {
      const before = await sessionCount();
      const response = await fetch(`${server.base}/socket`, {
        headers: { 'cf-access-jwt-assertion': await sign({ email: 'room@example.test' }) },
      });
      const jar = new CookieJar().apply(response);
      expect(await response.json()).toEqual({
        email: 'room@example.test',
        token: jar.sessionToken()?.split('.')[0],
      });
      expect(await sessionCount()).toBe(before + 1);
    });

    it('signs nobody in when the audience is empty, devUser included', async () => {
      const withToken = await me(new CookieJar(), { site: 'no-audience', token: await sign() });
      expect(withToken.body.email).toBeNull();
      const withoutToken = await me(new CookieJar(), { site: 'no-audience' });
      expect(withoutToken.body.email).toBeNull();
    });

    it('keeps fields marked returned: false out of getUser() on the first request', async () => {
      const response = await fetch(`${server.base}/user-fields`, {
        headers: { 'cf-access-jwt-assertion': await sign({ email: 'fields@example.test' }) },
      });
      const fields = await response.json<Array<string>>();
      expect(fields).toContain('email');
      expect(fields).not.toContain('secretNote');
    });

    it('does not start a session for a cross-origin POST', async () => {
      const jar = new CookieJar();
      const { body } = await me(jar, {
        method: 'POST',
        token: await sign(),
        headers: { origin: 'https://attacker.example' },
      });
      expect(body.email).toBeNull();
      expect(jar.sessionToken()).toBeUndefined();

      const sameOrigin = await me(jar, {
        method: 'POST',
        token: await sign(),
        headers: { origin: server.base },
      });
      expect(sameOrigin.body.email).toBe('person@example.test');
    });

    it('serves only the session lookup and sign-out under /api/auth', async () => {
      const jar = await signIn();
      const session = await fetch(`${server.base}/api/auth/get-session`, {
        headers: { cookie: jar.header(), 'cf-access-jwt-assertion': await sign() },
      });
      expect(await session.json()).toMatchObject({ user: { email: 'person@example.test' } });
      const signUp = await fetch(`${server.base}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: server.base },
        body: JSON.stringify({ email: 'a@example.test', password: 'password-123456', name: 'A' }),
      });
      expect(signUp.status).toBe(404);
      const listSessions = await fetch(`${server.base}/api/auth/list-sessions`, {
        headers: { cookie: jar.header() },
      });
      expect(listSessions.status).toBe(404);
    });

    it(
      mode === 'dev'
        ? 'getAccessIdentity() returns VOID_DEV_ACCESS_EMAIL on the dev server'
        : 'getAccessIdentity() ignores VOID_DEV_ACCESS_EMAIL in a production build',
      async () => {
        const identity = await fetch(`${server.base}/identity`);
        expect(await identity.json()).toEqual(
          mode === 'dev' ? { email: VOID_DEV_ACCESS_EMAIL, name: null, sub: null } : null,
        );
      },
    );

    it('ignores Void platform identity headers that no platform dispatch set', async () => {
      const headers = {
        'void-access-email': 'person@example.test',
        'void-access-sub': 'id',
        'void-access-project': 'project-a',
      };
      const identity = await fetch(`${server.base}/identity`, { headers });
      expect(await identity.json()).toEqual(
        mode === 'dev' ? { email: VOID_DEV_ACCESS_EMAIL, name: null, sub: null } : null,
      );
      const { body } = await me(new CookieJar(), { headers });
      expect(body.email).toBe(mode === 'dev' ? DEV_EMAIL : null);
    });

    it(
      mode === 'dev'
        ? 'signs in the dev user on the dev server when there is no token'
        : 'ignores the dev user in a production build',
      async () => {
        const { body } = await me(new CookieJar());
        expect(body).toEqual(
          mode === 'dev' ? { email: DEV_EMAIL, name: 'Dev User' } : { email: null, name: null },
        );
      },
    );
  });
}

describeApp('dev');
describeApp('production');

describe('a production build behind Void platform dispatch', () => {
  let root: string;
  let server: StartedServer;
  // What dispatch sends project-a's Worker once it has verified the Access token.
  let dispatched: Record<string, string>;

  beforeAll(async () => {
    dispatched = {
      'cf-access-jwt-assertion': 'void-stripped',
      'void-access-email': 'Person@Example.test',
      'void-access-sub': 'person-id',
      'void-access-name': encodeURIComponent('Person Example'),
      'void-access-project': 'project-a',
      'void-access-audience': AUDIENCE,
    };
    root = await createApp({ platform: true });
    await run(root, cli, ['db', 'push']);
    await run(root, vp, ['build'], { NODE_ENV: 'production', VOID_DEV_ACCESS_EMAIL });
    server = await startServer(
      (port) =>
        spawnTestServer(
          process.execPath,
          [vp, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
          { cwd: root, env: { ...process.env, VOID_INSPECTOR_PORT: 'false' } },
        ),
      60_000,
      { expectStatus: 200 },
    );
  }, 150_000);

  afterAll(async () => {
    if (server) {
      await killChild(server.child);
    }
    if (root) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('getAccessIdentity() returns the identity dispatch verified', async () => {
    const response = await fetch(`${server.base}/identity`, { headers: dispatched });
    expect(await response.json()).toEqual({
      email: 'Person@Example.test',
      name: 'Person Example',
      sub: 'person-id',
    });
    // A public project: dispatch deleted any identity headers and set none.
    const unprotected = await fetch(`${server.base}/identity`);
    expect(await unprotected.json()).toBeNull();
  });

  it("getAccessIdentity() returns null for another project's identity", async () => {
    const response = await fetch(`${server.base}/identity`, {
      headers: { ...dispatched, 'void-access-project': 'project-b' },
    });
    expect(await response.json()).toBeNull();
  });

  it('cloudflareAccess() signs the visitor in from that identity', async () => {
    const jar = new CookieJar();
    const signedIn = await fetch(`${server.base}/me`, { headers: dispatched });
    jar.apply(signedIn);
    expect(await signedIn.json()).toEqual({ email: 'person@example.test', name: 'Person Example' });
    expect(jar.sessionToken()).toBeDefined();
  });

  it('signs a call of the app to itself in as its caller', async () => {
    const call = async (origin: string, method: string) => {
      const response = await fetch(`${server.base}/call-me`, {
        method: 'POST',
        headers: { ...dispatched, 'content-type': 'application/json', origin },
        body: JSON.stringify({ method }),
      });
      return response.json<unknown>();
    };
    for (const method of ['GET', 'POST']) {
      for (const [origin, email] of [
        [server.base, 'person@example.test'],
        ['https://other.example', null],
      ] as const) {
        expect(await call(origin, method)).toEqual({ before: email, inner: email, after: email });
      }
    }
  });

  it("cloudflareAccess() refuses an identity verified for an audience the app doesn't accept", async () => {
    const users = async () => (await fetch(`${server.base}/user-count`)).json<number>();
    const before = await users();
    const response = await fetch(`${server.base}/me`, {
      headers: {
        ...dispatched,
        'void-access-email': 'refused@example.test',
        'void-access-audience': 'shared-aud',
      },
    });
    expect(await response.json()).toEqual({ email: null, name: null });
    // The app's own plugin decides alone: Void's platform sign-in doesn't add the person first.
    expect(await users()).toBe(before);
  });

  it('cloudflareAccess() keeps verifying the token on a domain whose Access the owner manages', async () => {
    // A redeployed project with its own Access application on a custom domain. Dispatch doesn't
    // manage Access for that host, so it forwards the token and sets no identity headers.
    const headers = { 'cf-access-jwt-assertion': await sign() };
    const jar = new CookieJar();
    const signedIn = await fetch(`${server.base}/me`, { headers });
    jar.apply(signedIn);
    expect(await signedIn.json()).toEqual({ email: 'person@example.test', name: 'Person Example' });
    expect(jar.sessionToken()).toBeDefined();
    const identity = await fetch(`${server.base}/identity`, { headers });
    expect(await identity.json()).toBeNull();
  });
});

afterAll(async () => {
  for (const { server } of [certs, outage]) {
    server.closeAllConnections();
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
});
