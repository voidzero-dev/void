import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import type { JWTPayload } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { killChild, spawnTestServer, startServer } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');
const vp = join(packageRoot, 'node_modules/vite-plus/bin/vp');
const cli = join(packageRoot, 'dist/cli/cli.mjs');
const AUDIENCE = 'app-aud';
const DEV_EMAIL = 'dev@example.test';

const teamKey = await generateKeyPair('RS256', { extractable: true });
const publicJwk = { ...(await exportJWK(teamKey.publicKey)), kid: 'team-key', use: 'sig' };

/**
 * The team's certs. Under `/outage` the endpoint fails, as if Access were unreachable: the
 * fixture app uses that team for requests to `/outage/*`.
 */
const certs = createServer((request, response) => {
  if (request.url === '/cdn-cgi/access/certs') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [publicJwk] }));
    return;
  }
  response.writeHead(503).end();
});
certs.listen(0, '127.0.0.1');
await once(certs, 'listening');
const team = `http://127.0.0.1:${(certs.address() as AddressInfo).port}`;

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

/** A Void app whose `auth.ts` signs people in with `cloudflareAccess()`. */
function createApp(): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'void-cloudflare-access-')));
  const write = (path: string, source: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  mkdirSync(join(root, 'node_modules'));
  symlinkSync(packageRoot, join(root, 'node_modules/void'), 'junction');
  write('package.json', JSON.stringify({ type: 'module', name: 'cloudflare-access-fixture' }));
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
          ACCESS_TEAM_DOMAIN: team,
          ACCESS_AUD: AUDIENCE,
          BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters',
        },
      },
    })};`,
  );
  write(
    'auth.ts',
    `import { defineAuth } from 'void/auth';
import { cloudflareAccess } from 'void/auth/cloudflare-access';

export default defineAuth(({ defaults, env, request }) => ({
  ...defaults,
  plugins: [
    cloudflareAccess({
      teamDomain:
        String(env.ACCESS_TEAM_DOMAIN) +
        (new URL(request.url).pathname.startsWith('/outage/') ? '/outage' : ''),
      audience: String(env.ACCESS_AUD),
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
  write('routes/index.ts', 'export const GET = () => new Response("ok");\n');
  write('routes/me.ts', route);
  write('routes/outage/me.ts', route);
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

function run(cwd: string, entry: string, args: Array<string>, env: NodeJS.ProcessEnv = {}): void {
  const result = spawnSync(process.execPath, [entry, ...args], {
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
      root = createApp();
      if (mode === 'production') {
        // The preview reads the local D1 database, which needs the auth tables first.
        run(root, cli, ['db', 'push']);
        run(root, vp, ['build'], { NODE_ENV: 'production' });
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
        rmSync(root, { recursive: true, force: true });
      }
    });

    async function me(
      jar: CookieJar,
      {
        token,
        path = '/me',
        method = 'GET',
        headers = {},
      }: { token?: string; path?: string; method?: string; headers?: Record<string, string> } = {},
    ): Promise<{ response: Response; body: Me }> {
      const cookie = jar.header();
      const response = await fetch(server.base + path, {
        method,
        headers: {
          ...headers,
          ...(token ? { 'cf-access-jwt-assertion': token } : {}),
          ...(cookie ? { cookie } : {}),
        },
      });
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
      const outage = await me(jar, {
        path: '/outage/me',
        token: await sign({ iss: `${team}/outage` }),
      });
      expect(outage.body.email).toBeNull();
      expect(outage.response.headers.getSetCookie()).toEqual([]);
      expect(jar.sessionToken()).toBe(session);

      const { body } = await me(jar, { token: await sign() });
      expect(body.email).toBe('person@example.test');
      expect(jar.sessionToken()).toBe(session);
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

afterAll(async () => {
  certs.closeAllConnections();
  await new Promise<void>((done) => {
    certs.close(() => done());
  });
});
