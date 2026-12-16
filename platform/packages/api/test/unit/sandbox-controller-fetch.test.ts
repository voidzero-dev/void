import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

const root = join(import.meta.dirname, '..', '..', '..', '..', '..');
// Reuse the core SDK's declared Miniflare test dependency.
const require = createRequire(join(root, 'packages/void/package.json'));
const { Miniflare, convertV4MiniflareOptions } = await import(require.resolve('miniflare'));
const temporary = mkdtempSync(join(tmpdir(), 'void-controller-fetch-'));
type TestSocket = {
  accept(): void;
  send(message: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number }) => void): void;
};
type TestResponse = Response & { webSocket: TestSocket | null };
let runtime: {
  dispatchFetch(url: string, init?: RequestInit): Promise<TestResponse>;
  dispose(): Promise<void>;
};

const fetchApp = (deployment: 'a' | 'b', path: string, init?: RequestInit) =>
  runtime.dispatchFetch(`http://${deployment}.test${path}`, init);

async function connect(deployment: 'a' | 'b', id: string, headers: Record<string, string> = {}) {
  const response = await fetchApp(deployment, `/ws/${id}`, {
    headers: { ...headers, upgrade: 'websocket' },
  });
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const messages: Array<string> = [];
  const waiters: Array<() => void> = [];
  socket.addEventListener('message', (event) => {
    messages.push(String(event.data));
    for (const resolve of waiters.splice(0)) {
      resolve();
    }
  });
  const closed = new Promise<number>((resolve) => {
    socket.addEventListener('close', (event) => resolve(event.code));
  });
  socket.accept();
  const next = async (): Promise<string> => {
    while (messages.length === 0) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    return messages.shift()!;
  };
  return { socket, next, closed };
}

const delay = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

describe('managed Sandbox fetch through the platform controller', () => {
  beforeAll(async () => {
    writeFileSync(
      join(temporary, 'controller.ts'),
      `
import { SandboxService as Service, SandboxController } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export { default } from ${JSON.stringify(join(root, 'platform/packages/api/src/sandbox-controller-runtime.ts'))};
export class Native extends SandboxController {
  #sockets = new Set();
  #denied = false;
  #closes = [];
  #native = {
    running: false, images: { default: 'custom' },
    start: () => { this.#native.running = true; },
    // Stopping a container drops its TCP connections.
    destroy: async () => {
      this.#native.running = false;
      for (const socket of this.#sockets) socket.close(1011, 'stopped');
      this.#sockets.clear();
    },
    setInactivityTimeout: async () => {},
    exec: async () => ({
      pid: 1, stdin: null, stdout: null, stderr: null, exitCode: Promise.resolve(0),
      output: async () => ({ exitCode: 0, stdout: new ArrayBuffer(0), stderr: new ArrayBuffer(0) }),
      kill() {}, resize() {},
    }),
    // A container port: echoes WebSocket messages and describes plain requests.
    getTcpPort: port => ({
      fetch: async request => {
        const where = this.env.__VOID_DEPLOYMENT_ID + '/' + this.ctx.id.name + ':' + port;
        if (request.headers.get('upgrade') !== 'websocket') {
          const leaked = [...request.headers.keys()].filter(name => name.startsWith('x-void-sandbox'));
          return new Response(where + ' ' + new URL(request.url).pathname + ' ' + JSON.stringify(leaked));
        }
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        if (port === 9000) {
          // Sends faster than anyone reads.
          server.addEventListener('close', event => this.#closes.push(event.code));
          const chunk = new Uint8Array(1024 * 1024);
          void (async () => {
            for (let index = 0; index < 64 && server.readyState === 1; index++) {
              server.send(chunk);
              await new Promise(resolve => setTimeout(resolve, 1));
            }
          })();
          return new Response(null, { status: 101, webSocket: client });
        }
        server.send('ready ' + where);
        this.#sockets.add(server);
        server.addEventListener('message', event => {
          if (event.data === 'quit') { this.#sockets.delete(server); server.close(4001, 'quit'); }
          else server.send('echo ' + event.data);
        });
        server.addEventListener('close', event => { this.#sockets.delete(server); server.close(event.code, 'bye'); });
        return new Response(null, { status: 101, webSocket: client });
      },
    }),
  };
  constructor(ctx, env) {
    super(ctx, { ...env, __VOID_SANDBOX_CONTROL: {
      reserve: async () => (ctx.id.name === 'limited' ? { ok: false, reason: 'concurrency' } : { ok: true }), started: async () => ({ ok: true }),
      heartbeat: async () => (this.#denied ? { ok: false, reason: 'unavailable' } : { ok: true }),
      stopped: async () => {},
    } });
  }
  get container() { return this.#native; }
  async check() { await this.alarm(); return this.invoke('running', []); }
  deny() { this.#denied = true; }
  closes() { return this.#closes; }
}
export class SandboxService extends Service {
  async check(id) { return this.env.SANDBOX.getByName(id).check(); }
  async deny(id) { await this.env.SANDBOX.getByName(id).deny(); }
  async closes(id) { return this.env.SANDBOX.getByName(id).closes(); }
}
`,
    );
    writeFileSync(
      join(temporary, 'application.ts'),
      `
import { getSandbox } from ${JSON.stringify(join(root, 'packages/void/src/runtime/sandbox/index.ts'))};
import { UsageLimit } from ${JSON.stringify(join(root, 'packages/void/src/runtime/limits/index.ts'))};
export default { async fetch(request, env) {
  const [, route, id, port = '8080'] = new URL(request.url).pathname.split('/');
  if (route === 'raw') {
    // Tenant code calling its controller binding directly.
    const headers = new Headers(request.headers);
    headers.set('x-void-sandbox-port', port);
    return env.__VOID_SANDBOX.fetch(new Request('http://sandbox/raw', { headers }));
  }
  if (route === 'check') return Response.json(await env.__VOID_SANDBOX.check(id));
  if (route === 'deny') return Response.json(await env.__VOID_SANDBOX.deny(id));
  const sandbox = await getSandbox(id, { inactivityTimeoutMs: 50 });
  if (route === 'stall') {
    // Takes the socket but never reads it.
    const upgrade = new Request('http://sandbox/stall', { headers: { upgrade: 'websocket' } });
    const response = await sandbox.fetch(9000, upgrade);
    await new Promise(resolve => setTimeout(resolve, 300));
    return Response.json({
      status: response.status,
      closes: await env.__VOID_SANDBOX.closes(id),
      running: await env.__VOID_SANDBOX.check(id),
    });
  }
  if (route === 'discard') {
    const upgrade = new Request('http://sandbox/discard', { headers: { upgrade: 'websocket' } });
    const response = await sandbox.fetch(Number(port), upgrade);
    return new Response(String(response.status));
  }
  // Forward the incoming request as an app would, headers included.
  try {
    return await sandbox.fetch(Number(port), new Request('http://sandbox/' + route, request));
  } catch (error) {
    if (error instanceof UsageLimit) return error.response();
    throw error;
  }
} };
`,
    );
    for (const name of ['controller', 'application']) {
      await build({
        configFile: false,
        logLevel: 'silent',
        resolve: {
          alias: {
            'void/_sandbox-container': join(root, 'packages/void/src/runtime/sandbox/container.ts'),
            'void:sandbox-helper': join(
              root,
              'platform/packages/api/test/__mocks__/sandbox-helper.ts',
            ),
          },
        },
        ssr: { noExternal: true },
        build: {
          ssr: join(temporary, `${name}.ts`),
          outDir: temporary,
          emptyOutDir: false,
          target: 'esnext',
          rollupOptions: {
            external: [/^cloudflare:/, /^node:/],
            output: { entryFileNames: `${name}.mjs`, codeSplitting: false },
          },
        },
      });
    }
    const worker = {
      modules: true,
      compatibilityDate: '2026-09-30',
      compatibilityFlags: ['nodejs_compat'],
      modulesRoot: temporary,
    };
    // Two deployments, each with its own controller and Durable Object namespace,
    // as the platform provisions them.
    const deployment = (name: 'a' | 'b') => [
      {
        ...worker,
        name: `controller-${name}`,
        scriptPath: join(temporary, 'controller.mjs'),
        bindings: { __VOID_DEPLOYMENT_ID: name },
        // Stands in for a public URL such as workers.dev.
        routes: [`controller-${name}.test/*`],
        durableObjects: { SANDBOX: { className: 'Native', useSQLite: true } },
      },
      {
        ...worker,
        name: `application-${name}`,
        scriptPath: join(temporary, 'application.mjs'),
        routes: [`${name}.test/*`],
        serviceBindings: {
          __VOID_SANDBOX: { name: `controller-${name}`, entrypoint: 'SandboxService' },
        },
      },
    ];
    // oxlint-disable-next-line typescript/no-unsafe-call -- The Worker test environment resolves the SDK fixture dependency dynamically.
    runtime = new Miniflare(
      // oxlint-disable-next-line typescript/no-unsafe-call -- The Worker test environment resolves the SDK fixture dependency dynamically.
      convertV4MiniflareOptions({ workers: [...deployment('a'), ...deployment('b')] }),
    );
  }, 30_000);
  afterAll(async () => {
    await runtime?.dispose();
    rmSync(temporary, { recursive: true, force: true });
  });

  it('upgrades to a WebSocket on a container port and relays messages both ways', async () => {
    const { socket, next, closed } = await connect('a', 'chat');
    expect(await next()).toBe('ready a/chat:8080');
    socket.send('hello');
    expect(await next()).toBe('echo hello');
    socket.close(1000, 'done');
    expect(await closed).toBe(1000);
  });

  it('restores typed admission limits on an upgrade', async () => {
    const response = await fetchApp('a', '/ws/limited', { headers: { upgrade: 'websocket' } });
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ resource: 'sandbox', reason: 'concurrency' });
  });

  it('forwards plain HTTP sandbox.fetch() over RPC', async () => {
    const response = await fetchApp('a', '/page/web/3000');
    expect(await response.text()).toBe('a/web:3000 /page []');
  });

  it('forwards plain HTTP through the controller fetch without routing headers', async () => {
    const response = await fetchApp('a', '/raw/_/3000', {
      headers: { 'x-void-sandbox-id': 'web' },
    });
    expect(await response.text()).toBe('a/web:3000 /raw []');
  });

  it.each([
    ['an empty', '', 400],
    ['a 64 character', 'x'.repeat(64), 400],
  ])('rejects %s sandbox id', async (_name, id, status) => {
    const response = await fetchApp('a', '/raw/_/8080', { headers: { 'x-void-sandbox-id': id } });
    expect(response.status).toBe(status);
    expect(await response.text()).toBe('Sandbox id must contain between 1 and 63 characters.');
  });

  it.each(['0', '65536', 'http'])('rejects port %s', async (port) => {
    const response = await fetchApp('a', `/raw/_/${port}`, {
      headers: { 'x-void-sandbox-id': 'web' },
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Invalid Sandbox TCP port.');
  });

  it('keeps a sandbox with an open socket past its idle deadline', async () => {
    const { socket, next, closed } = await connect('a', 'idle');
    expect(await next()).toBe('ready a/idle:8080');
    await delay(150);
    expect(await (await fetchApp('a', '/check/idle')).json()).toBe(true);
    socket.close(1000, 'done');
    await closed;
    await delay(150);
    expect(await (await fetchApp('a', '/check/idle')).json()).toBe(false);
  });

  it('relays a close from the container, then lets the sandbox idle', async () => {
    const { socket, next, closed } = await connect('a', 'quits');
    expect(await next()).toBe('ready a/quits:8080');
    socket.send('quit');
    expect(await closed).toBe(4001);
    await delay(150);
    expect(await (await fetchApp('a', '/check/quits')).json()).toBe(false);
  });

  it('lets the sandbox idle when the app discards an upgraded response', async () => {
    expect(await (await fetchApp('a', '/discard/dropped')).text()).toBe('101');
    await expect.poll(async () => (await fetchApp('a', '/check/dropped')).json()).toBe(false);
  });

  it('stops a sandbox with an open socket when its heartbeat is denied', async () => {
    const { next, closed } = await connect('a', 'denied');
    expect(await next()).toBe('ready a/denied:8080');
    await fetchApp('a', '/deny/denied');
    expect(await (await fetchApp('a', '/check/denied')).json()).toBe(false);
    expect(await closed).toBe(1011);
  });

  it('disconnects a reader that falls too far behind instead of buffering without limit', async () => {
    const response = await fetchApp('a', '/stall/stalled');
    // 1013: try again later. The sandbox is free to idle afterwards.
    expect(await response.json()).toEqual({ status: 101, closes: [1013], running: false });
  });

  it("keeps the controller's public fetch from forwarding", async () => {
    const response = await runtime.dispatchFetch('http://controller-a.test/raw', {
      headers: { 'x-void-sandbox-id': 'web', 'x-void-sandbox-port': '3000' },
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Not found');
  });

  it("never reaches another deployment's sandbox", async () => {
    const a = await connect('a', 'shared');
    const b = await connect('b', 'shared');
    expect(await a.next()).toBe('ready a/shared:8080');
    expect(await b.next()).toBe('ready b/shared:8080');
    a.socket.close(1000);
    b.socket.close(1000);
    // A tenant naming a sandbox only addresses its own controller's namespace.
    const raw = await fetchApp('b', '/raw/_/8080', { headers: { 'x-void-sandbox-id': 'chat' } });
    expect(await raw.text()).toBe('b/chat:8080 /raw []');
  });

  it('routes an upgrade by the app, not by headers the client sent', async () => {
    const { socket, next } = await connect('a', 'mine', {
      'x-void-sandbox-id': 'other',
      'x-void-sandbox-port': '9999',
    });
    expect(await next()).toBe('ready a/mine:8080');
    socket.close(1000);
  });
});
