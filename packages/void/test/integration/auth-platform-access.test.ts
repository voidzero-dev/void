import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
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
function createApp(): string {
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
  return root;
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

function startApp(mode: 'dev' | 'production', env: NodeJS.ProcessEnv) {
  const state: { root: string; server: StartedServer } = {} as never;
  beforeAll(async () => {
    state.root = createApp();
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

  it('keeps a session Access started after the project goes public', async () => {
    const jar = new CookieJar();
    await me(jar, dispatched('stays@example.test'));
    expect((await me(jar))?.email).toBe('stays@example.test');
  });

  it('ignores VOID_DEV_ACCESS_EMAIL in a production build', async () => {
    expect(await me(new CookieJar())).toBeNull();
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
