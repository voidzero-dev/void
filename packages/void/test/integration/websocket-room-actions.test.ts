import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kCurrentWorker, Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { compileRouteTable, compileWorkerEntry } from '../../src/router/compile.ts';
import type { ScanResult } from '../../src/router/scan.ts';

const root = join(import.meta.dirname, '..', '..', '..', '..');
const temporary = mkdtempSync(join(tmpdir(), 'void-room-actions-'));
const output = join(temporary, 'dist');
const routeTablePath = join(temporary, 'virtual-void-routes.ts');
const workerPath = join(temporary, 'worker.ts');
const runtimeEnvPath = join(root, 'packages/void/src/runtime/env/runtime.ts');
const roomRuntimePath = join(root, 'packages/void/src/runtime/ws/room.ts');

type MiniflareInstance = {
  ready: Promise<URL>;
  dispatchFetch(input: string, init?: RequestInit): Promise<Response>;
  getQueueProducer<Body = unknown>(
    bindingName: string,
  ): Promise<{ send(body: Body): Promise<void> }>;
  dispose(): Promise<void>;
};

let miniflare: MiniflareInstance;

async function connect(url: URL, accountId: string, session: string) {
  const response = await miniflare.dispatchFetch(
    new URL(`/relay/${accountId}?session=${session}`, url).toString(),
    { headers: { Upgrade: 'websocket' } },
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  socket.accept();
  const closed = new Promise<CloseEvent>((resolve) => {
    socket.addEventListener('close', (event) => resolve(event), { once: true });
  });
  return { socket, closed };
}

async function call(url: URL, path: string, params: Record<string, string>) {
  const target = new URL(path, url);
  for (const [key, value] of Object.entries(params)) {
    target.searchParams.set(key, value);
  }
  return miniflare.dispatchFetch(target.toString());
}

function sleep(ms: number) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      return false;
    }
    await sleep(10);
  }
  return true;
}

describe('server-side room actions through the generated Worker', () => {
  beforeAll(async () => {
    const routesDir = join(temporary, 'routes');
    const middlewareDir = join(temporary, 'middleware');
    await mkdir(routesDir, { recursive: true });
    await mkdir(middlewareDir, { recursive: true });

    await writeFile(
      join(routesDir, 'relay.ws.ts'),
      `const schema = { "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) } };
export default {
  __kind: "room",
  messages: { client: schema, server: schema },
  onConnect(ctx) {
    ctx.connection.setState({ sessionId: new URL(ctx.request.url).searchParams.get("session") });
  },
  async onMessage(ctx) {
    const seen = ((await ctx.storage.get("messages")) ?? 0) + 1;
    await ctx.storage.put("messages", seen);
  },
  actions: {
    async revokeSession(ctx, sessionId, code) {
      let closed = 0;
      for (const connection of ctx.room.getConnections()) {
        if (connection.state?.sessionId === sessionId) {
          connection.close(code, "session revoked");
          closed += 1;
        }
      }
      const calls = ((await ctx.storage.get("revocations")) ?? 0) + 1;
      await ctx.storage.put("revocations", calls);
      return { closed, calls, id: ctx.id, params: ctx.params };
    },
    async broadcast(ctx, text) {
      await ctx.room.broadcast({ type: "relay.message", text });
      return { sent: true };
    },
    async stats(ctx) {
      return {
        messages: (await ctx.storage.get("messages")) ?? 0,
        hasBinding: typeof ctx.env.RELAY_WS === "object",
      };
    },
  },
};
`,
    );

    const handler = (body: string) =>
      `import { getRoom } from ${JSON.stringify(roomRuntimePath)};
export async function GET(c) {
  const url = new URL(c.req.url);
  const accountId = url.searchParams.get("accountId");
  try {
    const room = getRoom("/relay/:accountId", { params: { accountId } });
    return Response.json(await room.actions.${body});
  } catch (error) {
    return Response.json({ error: error.message }, { status: 500 });
  }
}
`;
    await writeFile(
      join(routesDir, 'revoke.ts'),
      handler(
        'revokeSession(url.searchParams.get("session"), Number(url.searchParams.get("code") ?? 4001))',
      ),
    );
    await writeFile(
      join(routesDir, 'broadcast.ts'),
      handler('broadcast(url.searchParams.get("text"))'),
    );
    await writeFile(join(routesDir, 'stats.ts'), handler('stats()'));
    await writeFile(join(routesDir, 'unknown.ts'), handler('missingAction()'));

    // Observe the target's close event in workerd. Forwarding a server-initiated close
    // through Miniflare to Node adds about 10 seconds. The other clients stay in Node.
    await writeFile(
      join(routesDir, 'revoke-connected.ts'),
      `export async function GET(c) {
  const url = new URL(c.req.url);
  const relay = new URL('/relay/' + url.searchParams.get('accountId'), url);
  relay.searchParams.set('session', url.searchParams.get('session'));
  const target = await c.env.SELF.fetch(relay, { headers: { Upgrade: 'websocket' } });
  const socket = target.webSocket;
  if (!socket) return target;
  socket.accept();
  const closed = new Promise(resolve => {
    socket.addEventListener('close', ({ code, reason }) => resolve({ code, reason }), { once: true });
  });
  url.pathname = '/revoke';
  const response = await c.env.SELF.fetch(url);
  const result = await response.json();
  const close = result.closed ? await closed : null;
  return Response.json({ ...result, upgrade: target.status, close });
}
`,
    );

    const roomImport = `import { getRoom } from ${JSON.stringify(roomRuntimePath)};`;
    await writeFile(
      join(routesDir, 'assimilate.ts'),
      `${roomImport}
export async function GET(c) {
  const accountId = new URL(c.req.url).searchParams.get("accountId");
  const room = getRoom("/relay/:accountId", { params: { accountId } });
  const awaited = await room.actions;
  const resolved = await Promise.resolve(room.actions);
  return Response.json({ awaited: awaited === room.actions, resolved: resolved === room.actions });
}
`,
    );
    await writeFile(
      join(routesDir, 'helpers.ts'),
      `export async function GET(c) {
  const namespace = c.env.RELAY_WS;
  const stub = namespace.get(namespace.idFromName("accountId=acct_1"));
  const errors = {};
  for (const name of ["context", "handleFetch", "handleWebSocketMessage", "handleWebSocketClose"]) {
    try {
      await stub[name]();
      errors[name] = "callable";
    } catch (error) {
      errors[name] = error.message;
    }
  }
  const stats = await stub.__voidRoomAction({
    name: "stats",
    args: [],
    id: "accountId=acct_1",
    params: { accountId: "acct_1" },
  });
  return Response.json({ errors, stats });
}
`,
    );
    await writeFile(
      join(temporary, 'cron.ts'),
      `${roomImport}
export const cron = "*/5 * * * *";
export default async function () {
  const room = getRoom("/relay/:accountId", { params: { accountId: "acct_8" } });
  await room.actions.broadcast("from cron");
}
`,
    );
    await writeFile(
      join(temporary, 'queue.ts'),
      `${roomImport}
export default async function (batch) {
  const body = batch.messages[0].body;
  const room = getRoom("/relay/:accountId", { params: { accountId: body.accountId } });
  await room.actions.broadcast(body.text);
}
`,
    );

    const routeFile = (pattern: string, filePath: string) => ({
      pattern,
      methods: ['GET'],
      params: [],
      catchAll: false,
      env: null,
      filePath,
    });
    const scan: ScanResult = {
      routes: [
        routeFile('/revoke', 'revoke.ts'),
        routeFile('/revoke-connected', 'revoke-connected.ts'),
        routeFile('/broadcast', 'broadcast.ts'),
        routeFile('/stats', 'stats.ts'),
        routeFile('/unknown', 'unknown.ts'),
        routeFile('/assimilate', 'assimilate.ts'),
        routeFile('/helpers', 'helpers.ts'),
      ],
      websockets: [
        {
          pattern: '/relay/:accountId',
          methods: [],
          params: ['accountId'],
          catchAll: false,
          env: null,
          filePath: 'relay.ws.ts',
          className: 'RelayWs',
          bindingName: 'RELAY_WS',
          mode: 'room',
          hasAuthGate: false,
        },
      ],
      middleware: [],
      jobs: [{ filePath: 'cron.ts', name: 'cron', crons: ['*/5 * * * *'] }],
      queues: [{ filePath: 'queue.ts', name: 'relay-jobs', bindingName: 'QUEUE_RELAY_JOBS' }],
      pages: { pages: [], layouts: [], namedLayouts: [] },
    };

    await writeFile(
      routeTablePath,
      compileRouteTable(scan, routesDir, middlewareDir, temporary, temporary, null, {
        runtimeEnvPath,
        webSocketRuntimePath: join(root, 'packages/void/src/runtime/ws/server.ts'),
        projectRoot: temporary,
        homeDir: temporary,
        reactRefresh: false,
        auth: null,
      }),
    );
    await writeFile(
      workerPath,
      compileWorkerEntry({ webSocketClasses: ['RelayWs'], runtimeEnvPath, hasQueues: true }),
    );

    await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'void-room-actions-test',
          resolveId: (id) => (id === 'virtual:void-routes' ? routeTablePath : null),
        },
      ],
      ssr: { noExternal: true },
      build: {
        emptyOutDir: true,
        outDir: output,
        ssr: workerPath,
        target: 'esnext',
        rollupOptions: {
          external: [/^cloudflare:/, /^node:/],
          output: { entryFileNames: 'worker.mjs', codeSplitting: false },
        },
      },
    });

    miniflare = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        modulesRoot: output,
        scriptPath: join(output, 'worker.mjs'),
        bindings: { __VOID_PROXY_TOKEN: 'test-token' },
        serviceBindings: { SELF: kCurrentWorker },
        durableObjects: { RELAY_WS: { className: 'RelayWs', useSQLite: true } },
        queueProducers: { JOBS: 'relay-jobs' },
        queueConsumers: { 'relay-jobs': { maxBatchTimeout: 0.05 } },
      }),
    ) as unknown as MiniflareInstance;
  }, 30_000);

  afterAll(async () => {
    await miniflare?.dispose();
    await rm(temporary, { recursive: true, force: true });
  });

  it('reports the same instance id and params a connected client sees', async () => {
    const url = await miniflare.ready;
    const first = await call(url, '/stats', { accountId: 'acct_1' });
    expect(first.status).toBe(200);

    const other = await call(url, '/broadcast', { accountId: 'acct_2', text: 'nobody' });
    expect(await other.json()).toEqual({ sent: true });

    const response = await call(url, '/revoke', { accountId: 'acct_1', session: 'missing' });
    expect(await response.json()).toEqual({
      closed: 0,
      calls: 1,
      id: 'accountId=acct_1',
      params: { accountId: 'acct_1' },
    });
  });

  it('closes only the matching connections and keeps room storage', async () => {
    const url = await miniflare.ready;
    const bystander = await connect(url, 'acct_9', 'session_2');
    const elsewhere = await connect(url, 'acct_3', 'session_1');

    const response = await call(url, '/revoke-connected', {
      accountId: 'acct_9',
      session: 'session_1',
      code: '4001',
    });
    expect(await response.json()).toMatchObject({
      closed: 1,
      calls: 1,
      upgrade: 101,
      close: { code: 4001, reason: 'session revoked' },
    });

    // A delayed close event could make a disconnected client look open.
    // Check that both other clients can still receive a message after revocation.
    const received = new Set<string>();
    bystander.socket.addEventListener('message', () => received.add('bystander'));
    elsewhere.socket.addEventListener('message', () => received.add('elsewhere'));
    await call(url, '/broadcast', { accountId: 'acct_9', text: 'ping' });
    await call(url, '/broadcast', { accountId: 'acct_3', text: 'ping' });
    await waitFor(() => received.size === 2);
    expect(received).toEqual(new Set(['bystander', 'elsewhere']));

    const again = await call(url, '/revoke', { accountId: 'acct_9', session: 'session_1' });
    expect(await again.json()).toMatchObject({ closed: 0, calls: 2 });

    bystander.socket.close(1000, 'done');
    elsewhere.socket.close(1000, 'done');
    await Promise.all([bystander.closed, elsewhere.closed]);
  });

  it('broadcasts from an action to the addressed room only', async () => {
    const url = await miniflare.ready;
    const first = await connect(url, 'acct_4', 'session_1');
    const second = await connect(url, 'acct_4', 'session_2');
    const other = await connect(url, 'acct_5', 'session_1');

    const messages: Array<string> = [];
    first.socket.addEventListener('message', (event) => messages.push(String(event.data)));
    second.socket.addEventListener('message', (event) => messages.push(String(event.data)));
    other.socket.addEventListener('message', (event) => messages.push(String(event.data)));

    const response = await call(url, '/broadcast', { accountId: 'acct_4', text: 'hello' });
    expect(await response.json()).toEqual({ sent: true });

    expect(await waitFor(() => messages.length === 2)).toBe(true);
    expect(messages).toEqual([
      JSON.stringify({ type: 'relay.message', text: 'hello' }),
      JSON.stringify({ type: 'relay.message', text: 'hello' }),
    ]);

    first.socket.close(1000, 'done');
    second.socket.close(1000, 'done');
    other.socket.close(1000, 'done');
    await Promise.all([first.closed, second.closed, other.closed]);
  });

  it('keeps internal helpers off the RPC surface while intended RPC still works', async () => {
    const url = await miniflare.ready;
    const response = await call(url, '/helpers', {});
    expect(response.status).toBe(200);
    const body = await response.json<{
      errors: Record<string, string>;
      stats: { messages: number; hasBinding: boolean };
    }>();
    for (const name of [
      'context',
      'handleFetch',
      'handleWebSocketMessage',
      'handleWebSocketClose',
    ]) {
      expect(body.errors[name]).toMatch(/does not implement the method/i);
    }
    expect(body.stats.hasBinding).toBe(true);
    expect(typeof body.stats.messages).toBe('number');
  });

  it('stays out of Promise assimilation inside the worker', async () => {
    const url = await miniflare.ready;
    const response = await call(url, '/assimilate', { accountId: 'acct_1' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ awaited: true, resolved: true });
  });

  it('runs actions from cron and queue handlers', async () => {
    const url = await miniflare.ready;
    const target = await connect(url, 'acct_8', 'session_1');
    const messages: Array<string> = [];
    target.socket.addEventListener('message', (event) => messages.push(String(event.data)));

    const scheduled = await miniflare.dispatchFetch(new URL('/__void/scheduled', url).toString(), {
      method: 'POST',
      headers: { 'x-void-internal': 'test-token' },
      body: JSON.stringify({ cron: '*/5 * * * *', scheduledTime: Date.now() }),
    });
    expect(scheduled.status).toBe(200);
    expect(await waitFor(() => messages.length === 1)).toBe(true);

    const producer = await miniflare.getQueueProducer<{ accountId: string; text: string }>('JOBS');
    await producer.send({ accountId: 'acct_8', text: 'from queue' });
    expect(await waitFor(() => messages.length === 2)).toBe(true);

    expect(messages).toEqual([
      JSON.stringify({ type: 'relay.message', text: 'from cron' }),
      JSON.stringify({ type: 'relay.message', text: 'from queue' }),
    ]);

    target.socket.close(1000, 'done');
    await target.closed;
  });

  it('reports unknown actions without running anything', async () => {
    const url = await miniflare.ready;
    const response = await call(url, '/unknown', { accountId: 'acct_6' });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'ws: Unknown room action "missingAction".' });
  });

  it('cannot be reached from client messages or ordinary HTTP', async () => {
    const url = await miniflare.ready;
    const target = await connect(url, 'acct_7', 'session_1');

    target.socket.send(
      JSON.stringify({ name: 'revokeSession', args: ['session_1', 4001], id: 'accountId=acct_7' }),
    );
    expect((await Promise.race([target.closed, sleep(100).then(() => 'open')])) as unknown).toBe(
      'open',
    );
    const stats = await call(url, '/stats', { accountId: 'acct_7' });
    expect(await stats.json()).toEqual({ messages: 1, hasBinding: true });

    const http = await miniflare.dispatchFetch(new URL('/relay/acct_7', url).toString(), {
      method: 'POST',
      headers: { 'x-void-room-action': 'revokeSession' },
      body: JSON.stringify({ sessionId: 'session_1' }),
    });
    expect(http.status).toBe(426);

    target.socket.close(1000, 'done');
    await target.closed;
  });
});
