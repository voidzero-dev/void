import { realpathSync } from 'node:fs';
import { rm, mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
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

/**
 * An email/password app whose session refreshes on every lookup, so a WebSocket upgrade's
 * lookup sets a new session cookie. The room rejects the upgrade with what it saw.
 */
async function createApp(): Promise<string> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'void-auth-ws-upgrade-')));
  const write = async (path: string, source: string) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await write('package.json', JSON.stringify({ type: 'module', name: 'auth-ws-upgrade-fixture' }));
  await write(
    'vite.config.mjs',
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  );
  await write(
    'void.config.ts',
    `export default ${JSON.stringify({
      auth: { providers: ['email'] },
      routing: { rewrites: { '/team-chat': '/rooms/chat' } },
      worker: {
        compatibility_date: '2026-02-24',
        compatibility_flags: ['nodejs_compat'],
        vars: { BETTER_AUTH_SECRET: 'local-test-secret-with-at-least-32-characters' },
      },
    })};`,
  );
  await write(
    'auth.ts',
    `import { defineAuth } from 'void/auth';
export default defineAuth(({ defaults }) => ({ ...defaults, session: { updateAge: 0 } }));
`,
  );
  await write('routes/index.ts', 'export const GET = () => new Response("ok");\n');
  await write(
    'routes/form.ts',
    `import { defineHandler } from 'void';
import { getUser } from 'void/auth';
export const POST = defineHandler(async (c) =>
  Response.json({ body: await c.req.text(), user: getUser()?.email ?? null }),
);
`,
  );
  // Reports the rewrite as user middleware sees it, after Void's auth middleware.
  await write(
    'middleware/01.rewrite.ts',
    `import { defineMiddleware } from 'void';
export default defineMiddleware(async (c, next) => {
  if (c.req.header('x-report-rewrite')) {
    return c.json({ original: c.originalUrl()?.pathname ?? null, rewritten: c.isRewritten() });
  }
  if (c.req.path === '/old-form') {
    return c.rewrite('/form');
  }
  await next();
});
`,
  );
  const anything =
    "{ '~standard': { version: 1, vendor: 'fixture', validate: (value) => ({ value }) } }";
  await write(
    'routes/rooms/[room].ws.ts',
    `import { getUser } from 'void/auth';
import { defineWebSocket } from 'void/ws';
export default defineWebSocket({
  messages: { client: ${anything}, server: ${anything} },
  onRequest: async (ctx) =>
    Response.json({ body: await ctx.request.text(), user: getUser()?.email ?? null }),
  onBeforeConnect(ctx) {
    return Response.json(
      {
        cookie: ctx.request.headers.get('cookie'),
        forwarded: ctx.request.headers.get('x-void-auth-session'),
        user: ctx.user?.email ?? null,
      },
      { status: 409 },
    );
  },
});
`,
  );
  return root;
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

/** Sends a WebSocket upgrade and returns the non-101 answer. */
function upgrade(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string; cookies: Array<string> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
      },
    });
    req.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, body: '', cookies: [] });
    });
    req.on('response', (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () =>
        resolve({
          status: response.statusCode ?? 0,
          body,
          cookies: response.headers['set-cookie'] ?? [],
        }),
      );
    });
    req.on('error', reject);
    req.end();
  });
}

function describeApp(mode: 'dev' | 'production') {
  describe(`WebSocket upgrades that refresh the session (${mode})`, () => {
    let root: string;
    let server: StartedServer;
    let session: string;

    beforeAll(async () => {
      root = await createApp();
      if (mode === 'production') {
        await run(root, cli, ['db', 'push']);
        await run(root, vp, ['build'], { NODE_ENV: 'production' });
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
      const signUp = await fetch(`${server.base}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: server.base },
        body: JSON.stringify({
          email: `${mode}@example.test`,
          password: 'correct-horse-battery-staple',
          name: 'Room User',
        }),
      });
      expect(signUp.status, await signUp.text()).toBe(200);
      session = signUp.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';', 1)[0])
        .find((pair) => pair.includes('better-auth.session_token='))!;
      expect(session).toBeDefined();
    }, 150_000);

    afterAll(async () => {
      if (server) {
        await killChild(server.child);
      }
      if (root) {
        // Windows can keep the fixture locked briefly after the preview server exits.
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });

    it('hands the room every cookie the browser sent, in order', async () => {
      // A browser sends the cookie with the longer path first.
      const cookie = `theme=dark; ${session}; theme=light`;
      const response = await upgrade(`${server.base}/rooms/chat`, { cookie });
      expect(response.status, response.body).toBe(409);
      // The refresh reached the browser, and the room still got the request as sent.
      expect(response.cookies.some((value) => value.includes('better-auth.session_token='))).toBe(
        true,
      );
      expect(JSON.parse(response.body)).toEqual({
        cookie,
        forwarded: null,
        user: `${mode}@example.test`,
      });
    });

    it('keeps the original URL of a rewritten upgrade', async () => {
      const response = await upgrade(`${server.base}/team-chat`, {
        cookie: session,
        'x-report-rewrite': '1',
      });
      expect(JSON.parse(response.body)).toEqual({ original: '/team-chat', rewritten: true });
    });

    /** POSTs a form with the session cookie, so the session lookup refreshes it. */
    async function postForm(path: string): Promise<{ status: number; body: string }> {
      const response = await fetch(server.base + path, {
        method: 'POST',
        headers: {
          cookie: session,
          origin: server.base,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'name=Ada',
      });
      return { status: response.status, body: await response.text() };
    }

    it('keeps the body of a rewritten POST', async () => {
      const response = await postForm('/old-form');
      expect(response.status, response.body).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ body: 'name=Ada', user: `${mode}@example.test` });
    });

    it('keeps the body of a POST to a WebSocket route', async () => {
      const response = await postForm('/rooms/chat');
      expect(response.status, response.body).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ body: 'name=Ada', user: `${mode}@example.test` });
    });

    it('ignores a forwarded session header sent by the client', async () => {
      const response = await upgrade(`${server.base}/rooms/chat`, {
        'x-void-auth-session': session,
      });
      expect(JSON.parse(response.body)).toEqual({ cookie: null, forwarded: null, user: null });
    });
  });
}

describeApp('dev');
describeApp('production');
