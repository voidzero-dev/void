import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { scanPages } from '../../src/pages/scan.ts';
import { resolveProjectPaths } from '../../src/project-paths.ts';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import { scanDirectoryMiddleware } from '../../src/router/directory-middleware.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const root = join(import.meta.dirname, '..', '..', '..', '..');
const temporary = await mkdtemp(join(tmpdir(), 'void-websocket-middleware-'));
const output = join(temporary, 'dist');
const routeTablePath = join(temporary, 'virtual-void-routes.ts');
const workerPath = join(temporary, 'worker.ts');

type MiniflareInstance = {
  ready: Promise<URL>;
  dispatchFetch(input: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
  getBindings<T extends Record<string, unknown>>(): Promise<T>;
};

let miniflare: MiniflareInstance;

async function rejectedUpgrade(
  url: URL,
  headers: Record<string, string> = {},
): Promise<{ status: number | undefined; body: string }> {
  const upgrade = request(url, {
    agent: false,
    signal: AbortSignal.timeout(10_000),
    headers: {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      ...headers,
    },
  });
  const socket = once(upgrade, 'socket').then(async ([socket]) => {
    await once(socket, 'close');
  });
  const response = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    upgrade.once('error', reject);
    upgrade.once('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error('Unauthorized request unexpectedly upgraded to a WebSocket.'));
    });
    upgrade.once('response', (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.once('error', reject);
      response.once('end', () => resolve({ status: response.statusCode, body }));
    });
  });
  // Miniflare's dispatchFetch rejection path does not own/close its WebSocket
  // ClientRequest. Own this real upgrade request and wait for its TCP teardown.
  const completed = Promise.all([response, socket]);
  upgrade.end();
  try {
    return (await completed)[0];
  } finally {
    upgrade.destroy();
  }
}

describe('generated worker WebSocket middleware', () => {
  beforeAll(async () => {
    const routesDir = join(temporary, 'routes');
    const middlewareDir = join(temporary, 'middleware');
    const websocketPath = join(routesDir, 'chat', 'index.ws.ts');
    const httpRoutePath = join(routesDir, 'chat.ts');
    const middlewarePath = join(middlewareDir, '01.auth.ts');
    const runtimeEnvPath = join(temporary, 'runtime-env.ts');
    await mkdir(join(routesDir, 'chat'), { recursive: true });
    await mkdir(join(routesDir, 'upgrade-only'), { recursive: true });
    await mkdir(join(temporary, 'pages', 'upgrade-only'), { recursive: true });
    await mkdir(middlewareDir, { recursive: true });

    await writeFile(
      websocketPath,
      `const schema = { "~standard": { version: 1, vendor: "test", validate: value => ({ value }) } };
export default {
  __kind: "socket",
  messages: { client: schema, server: schema },
  async onConnect({ storage }) {
    await storage.put("dispatches", ((await storage.get("dispatches")) ?? 0) + 1);
  },
  async onRequest({ storage }) {
    return Response.json({ dispatches: (await storage.get("dispatches")) ?? 0 });
  },
  async onMessage({ socket }, event) {
    await socket.send(event);
  },
};\n`,
    );
    await writeFile(
      httpRoutePath,
      'export function GET(c) { c.header("x-http-handler", "GET"); return c.text("HTTP route"); }\n',
    );
    await Promise.all(
      (['socket', 'room'] as const).map(async (mode) => {
        await writeFile(
          join(routesDir, `${mode}.ws.ts`),
          `const schema = { "~standard": { version: 1, vendor: "test", validate: value => ({ value }) } };
export default {
  __kind: ${JSON.stringify(mode)},
  messages: { client: schema, server: schema },
  async onRequest(ctx) {
    const requests = ((await ctx.storage.get("requests")) ?? 0) + 1;
    await ctx.storage.put("requests", requests);
    return Response.json({ kind: ${JSON.stringify(mode)}, id: ctx.id, params: ctx.params, method: ctx.request.method, requests${mode === 'room' ? ', active: Array.from(ctx.room.getConnections()).length' : ''} }, { headers: { "x-ws-on-request": ${JSON.stringify(mode)} } });
  },
};\n`,
        );
      }),
    );
    await writeFile(
      join(routesDir, 'upgrade-only', '[id].ws.ts'),
      `const schema = { "~standard": { version: 1, vendor: "test", validate: value => ({ value }) } };
export default { __kind: "socket", messages: { client: schema, server: schema } };\n`,
    );
    const directoryGuard = `export default async (c, next) => {
  if (c.req.header('x-directory-deny') === 'throw') {
    throw Object.assign(new Error('directory blocked'), {
      status: 404, getResponse: () => new Response('directory blocked', { status: 404 }),
    });
  }
  if (c.req.header('x-directory-deny')) return c.text('directory blocked', 404);
  await next();
  c.header('x-directory-guard', 'passed');
};`;
    await Promise.all(
      ['chat', 'upgrade-only'].map(async (dir) => {
        await writeFile(join(routesDir, dir, '_middleware.ts'), directoryGuard);
      }),
    );
    await writeFile(
      join(routesDir, 'chat', 'check.ts'),
      'export const GET = (c) => c.text("nested HTTP");',
    );
    await writeFile(
      join(temporary, 'pages', 'upgrade-only', 'overlap.tsx'),
      'export default () => null;',
    );
    await writeFile(
      join(temporary, 'pages', 'upgrade-only', 'overlap.server.ts'),
      'export const actions = { save: () => undefined };',
    );
    await writeFile(
      middlewarePath,
      `export default async function auth(c, next) {
  if (c.req.raw.headers.get("authorization") !== "Bearer allowed") {
    return c.text("Unauthorized", 401);
  }
  if (c.req.path === '/code-rewrite') return c.rewrite('/upgrade-only/overlap');
  if (c.req.header('x-page-error')) throw Object.assign(new Error('page middleware'), {
    status: 404, getResponse: () => new Response('fallback error', { status: 404 }),
  });
  if (c.req.header('x-page-redirect')) return c.redirect('/done', 303);
  return next();
}\n`,
    );
    await writeFile(runtimeEnvPath, 'export function withRuntimeEnv(_env, fn) { return fn(); }\n');

    const scan: ScanResult = {
      routes: [
        {
          pattern: '/chat',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'chat.ts',
        },
        {
          pattern: '/chat/check',
          methods: ['GET'],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'chat/check.ts',
        },
      ],
      websockets: [
        {
          pattern: '/chat',
          methods: [],
          params: [],
          catchAll: false,
          env: null,
          filePath: 'chat/index.ws.ts',
          className: 'ChatWs',
          bindingName: 'CHAT_WS',
          mode: 'socket',
          hasAuthGate: false,
        },
        ...(['socket', 'room', 'upgrade-only'] as const).map((mode) => ({
          pattern: `/${mode}/:id`,
          methods: [],
          params: ['id'],
          catchAll: false,
          env: null,
          filePath: mode === 'upgrade-only' ? 'upgrade-only/[id].ws.ts' : `${mode}.ws.ts`,
          className: mode === 'room' ? 'RoomWs' : mode === 'socket' ? 'SocketWs' : 'UpgradeOnlyWs',
          bindingName:
            mode === 'room' ? 'ROOM_WS' : mode === 'socket' ? 'SOCKET_WS' : 'UPGRADE_ONLY_WS',
          mode: mode === 'room' ? ('room' as const) : ('socket' as const),
          hasAuthGate: false,
        })),
      ],
      middleware: [{ order: 1, filePath: '01.auth.ts' }],
      jobs: [],
      queues: [],
      pages: await scanPages(temporary),
    };
    scan.directoryMiddleware = scanDirectoryMiddleware(resolveProjectPaths(temporary), [
      ...scan.routes,
      ...(scan.websockets ?? []),
    ]);

    await writeFile(
      routeTablePath,
      compileRouteTable(
        scan,
        routesDir,
        middlewareDir,
        temporary,
        temporary,
        null,
        {
          runtimeEnvPath,
          webSocketRuntimePath: join(root, 'packages/void/src/runtime/ws/server.ts'),
          projectRoot: temporary,
          homeDir: temporary,
          reactRefresh: false,
          auth: null,
          redirectRules: [
            {
              source: '/forced-rewrite',
              destination: '/upgrade-only/overlap',
              status: 200,
              force: true,
            },
          ],
          fallbackRules: [
            { source: '/fallback-rewrite', destination: '/upgrade-only/overlap', status: 200 },
          ],
        },
        {
          pagesDir: join(temporary, 'pages'),
          pagesDirRelative: 'pages',
          clientEntryId: 'virtual:test-client',
        },
      ),
    );
    await writeFile(
      workerPath,
      compileWorkerEntry({
        webSocketClasses: ['ChatWs', 'SocketWs', 'RoomWs', 'UpgradeOnlyWs'],
        runtimeEnvPath,
      }),
    );

    await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'void-websocket-middleware-test',
          resolveId(id) {
            if (id === 'virtual:void-routes') {
              return routeTablePath;
            }
            if (id === 'virtual:void-pages-renderer') {
              return '\0fixture-pages-renderer';
            }
          },
          load(id) {
            if (id === '\0fixture-pages-renderer') {
              return 'export const renderPage = () => "<p>Page winner</p>";';
            }
          },
        },
      ],
      ssr: { noExternal: true },
      build: {
        emptyOutDir: true,
        outDir: output,
        ssr: workerPath,
        target: 'esnext',
        rollupOptions: {
          external: [/^cloudflare:/],
          output: { entryFileNames: 'worker.mjs', codeSplitting: false },
        },
      },
    });

    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        compatibilityFlags: ['nodejs_compat', 'web_socket_manual_reply_to_close'],
        durableObjects: {
          CHAT_WS: 'ChatWs',
          SOCKET_WS: 'SocketWs',
          ROOM_WS: 'RoomWs',
          UPGRADE_ONLY_WS: 'UpgradeOnlyWs',
        },
        modules: true,
        modulesRoot: output,
        scriptPath: join(output, 'worker.mjs'),
      }),
    ) as unknown as MiniflareInstance;
  }, 30_000);

  afterAll(async () => {
    await miniflare?.dispose();
    await rm(temporary, { force: true, recursive: true });
  });

  it('authorizes upgrades before Durable Object dispatch and preserves the WebSocket response', async () => {
    const unauthorized = await rejectedUpgrade(new URL('/chat', await miniflare.ready));

    expect(unauthorized.status).toBe(401);
    expect(unauthorized.body).toBe('Unauthorized');

    const { CHAT_WS } = await miniflare.getBindings<{
      CHAT_WS: DurableObjectNamespace;
    }>();
    const stub = CHAT_WS.get(CHAT_WS.idFromName('default'));
    const beforeAuthorized = await stub.fetch('http://localhost/chat');
    expect(await beforeAuthorized.json()).toEqual({ dispatches: 0 });

    const authorized = await miniflare.dispatchFetch('http://localhost/chat', {
      headers: { Authorization: 'Bearer allowed', Upgrade: 'websocket' },
    });

    expect(authorized.status).toBe(101);
    const socket = authorized.webSocket!;
    const closed = new Promise<CloseEvent>((resolve) => {
      socket.addEventListener('close', (event) => resolve(event), { once: true });
    });
    socket.accept();
    try {
      expect(authorized.headers.get('x-directory-guard')).toBe('passed');
      const afterAuthorized = await stub.fetch('http://localhost/chat');
      expect(await afterAuthorized.json()).toEqual({ dispatches: 1 });
      const timeout = AbortSignal.timeout(5000);
      const echoed = new Promise<MessageEvent>((resolve, reject) => {
        socket.addEventListener('message', resolve, { once: true });
        timeout.addEventListener('abort', () => reject(timeout.reason), { once: true });
      });
      socket.send(JSON.stringify({ value: 'round trip' }));
      expect(JSON.parse(String((await echoed).data))).toEqual({ value: 'round trip' });
    } finally {
      socket.close(1000, 'test complete');
      // Disposing workerd before this handshake can emit a Windows ECONNRESET.
      const closeEvent = await closed;
      expect(closeEvent.code).toBe(1000);
      expect(closeEvent.reason).toBe('test complete');
    }
  });

  it('uses the file guard for upgrades and ordinary fallbacks with zero dispatches on denial', async () => {
    const credentials = { Authorization: 'Bearer allowed', 'x-directory-deny': 'return' };
    const { CHAT_WS } = await miniflare.getBindings<{ CHAT_WS: DurableObjectNamespace }>();
    const stub = CHAT_WS.get(CHAT_WS.idFromName('default'));
    const before = await (await stub.fetch('http://localhost/chat')).json();
    const denied = await rejectedUpgrade(new URL('/chat', await miniflare.ready), credentials);
    expect(denied).toEqual({ status: 404, body: 'directory blocked' });
    for (const [url, method, status] of [
      ['/chat', 'GET', 200],
      ['/chat', 'POST', 404],
      ['/chat/check', 'GET', 404],
      ['/upgrade-only/ordinary', 'GET', 404],
    ] as const) {
      const response = await miniflare.dispatchFetch(`http://localhost${url}`, {
        headers: credentials,
        method,
      });
      expect(response.status, `${method} ${url}`).toBe(status);
    }
    expect(await (await stub.fetch('http://localhost/chat')).json()).toEqual(before);
  });

  it('keeps a thrown upgrade denial out of legacy Pages recovery through every rewrite', async () => {
    const headers = {
      Authorization: 'Bearer allowed',
      'x-directory-deny': 'throw',
      'X-VoidPages': 'true',
    };
    for (const url of [
      '/upgrade-only/overlap',
      '/code-rewrite',
      '/forced-rewrite',
      '/fallback-rewrite',
    ]) {
      const response = await rejectedUpgrade(new URL(url, await miniflare.ready), headers);
      expect(response, url).toEqual({ status: 404, body: 'directory blocked' });
    }
    const page = await miniflare.dispatchFetch('http://localhost/upgrade-only/overlap', {
      headers: { Authorization: headers.Authorization },
    });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Page winner');
    expect(page.headers.get('x-directory-guard')).toBeNull();
    const legacy = await miniflare.dispatchFetch('http://localhost/upgrade-only/overlap', {
      headers: { Authorization: headers.Authorization, 'X-VoidPages': 'true', 'x-page-error': '1' },
    });
    expect(legacy.status).toBe(200);
    expect(await legacy.text()).toBe('');
    const action = await miniflare.dispatchFetch(
      'http://localhost/upgrade-only/overlap?save&page=2',
      {
        method: 'POST',
        redirect: 'manual',
        headers: { Authorization: headers.Authorization, 'x-page-redirect': '1' },
      },
    );
    expect(action.status).toBe(303);
    expect(action.headers.get('Location')).toBe('/done?page=2');
  });

  it('continues non-upgrade requests to an HTTP route at the same path', async () => {
    const response = await miniflare.dispatchFetch('http://localhost/chat', {
      headers: { Authorization: 'Bearer allowed' },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-http-handler')).toBe('GET');
    expect(await response.text()).toBe('HTTP route');
  });

  it.each(['socket', 'room'] as const)(
    'forwards ordinary HTTP to the %s onRequest hook',
    async (mode) => {
      const response = await miniflare.dispatchFetch(`http://localhost/${mode}/ordinary`, {
        headers: { Authorization: 'Bearer allowed' },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-ws-on-request')).toBe(mode);
      expect(await response.json()).toEqual({
        kind: mode,
        id: 'id=ordinary',
        params: { id: 'ordinary' },
        method: 'GET',
        requests: 1,
        ...(mode === 'room' ? { active: 0 } : {}),
      });
    },
  );

  it('returns 426 for a WebSocket route without an ordinary HTTP hook', async () => {
    const response = await miniflare.dispatchFetch('http://localhost/upgrade-only/ordinary', {
      headers: { Authorization: 'Bearer allowed' },
    });
    expect(response.status).toBe(426);
    expect(await response.text()).toBe('Upgrade Required');
  });

  it.each(['socket', 'room', 'upgrade-only'] as const)(
    'authorizes ordinary %s requests before DO dispatch',
    async (mode) => {
      const response = await miniflare.dispatchFetch(`http://localhost/${mode}/restricted`);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('Unauthorized');
      const allowed = await miniflare.dispatchFetch(`http://localhost/${mode}/restricted`, {
        headers: { Authorization: 'Bearer allowed' },
      });
      expect(allowed.status).toBe(mode === 'upgrade-only' ? 426 : 200);
      if (mode !== 'upgrade-only') {
        expect((await allowed.json<{ requests: number }>()).requests).toBe(1);
      }
    },
  );

  it('keeps GET and HEAD HTTP precedence while other methods use onRequest', async () => {
    const head = await miniflare.dispatchFetch('http://localhost/chat', {
      method: 'HEAD',
      headers: { Authorization: 'Bearer allowed' },
    });
    expect(head.status).toBe(200);
    expect(head.headers.get('x-http-handler')).toBe('GET');
    expect(await head.text()).toBe('');
    const post = await miniflare.dispatchFetch('http://localhost/chat', {
      method: 'POST',
      headers: { Authorization: 'Bearer allowed' },
    });
    expect(post.status).toBe(200);
    expect(await post.json()).toEqual({ dispatches: 1 });
    const wsHead = await miniflare.dispatchFetch('http://localhost/socket/head', {
      method: 'HEAD',
      headers: { Authorization: 'Bearer allowed' },
    });
    expect(wsHead.status).toBe(200);
    expect(wsHead.headers.get('x-ws-on-request')).toBe('socket');
    expect(await wsHead.text()).toBe('');
  });
});

describe('rejected WebSocket upgrades in Vite', () => {
  let fixture: IsolatedPlayground;

  beforeAll(async () => {
    fixture = await createIsolatedPlayground(root, 'playground/websockets');
    await writeFile(
      join(fixture.root, 'routes', 'rejected.ws.ts'),
      `import * as v from 'valibot';
import { defineWebSocket } from 'void/ws';

export default defineWebSocket({
  messages: { client: v.string(), server: v.string() },
  onBeforeConnect() {
    return new Response('Sign in first', { status: 401 });
  },
});`,
    );
    const result = spawnSync('vp', ['run', 'build'], {
      cwd: fixture.root,
      encoding: 'utf8',
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
  });

  afterAll(() => fixture?.cleanup());

  it.each(['dev', 'preview'])('forwards the rejection status and body in %s', async (command) => {
    const server = await startServer(
      (port) => spawnFixtureServer(fixture.root, command, port),
      20_000,
    );
    try {
      expect(await rejectedUpgrade(new URL('/rejected', server.base))).toEqual({
        status: 401,
        body: 'Sign in first',
      });
    } finally {
      await killChild(server.child);
    }
  });
});
