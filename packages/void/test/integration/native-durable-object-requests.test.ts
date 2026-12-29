/**
 * A native Durable Object class runs as the app wrote it. `waitUntil()` works in it as it is, and
 * `beginRequest()` begins a request where the app wants `requestLocal()`. The app is built and
 * served as an app is, and queries a real PostgreSQL protocol server.
 */
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  getRootConfigPath,
  getWorkerConfigPath,
  getWorkerDir,
} from '@cloudflare/build-output-utils';
import { createTestServer } from '@cloudflare/test-server';
import { PGlite } from '@electric-sql/pglite';
import { appCallBindingName } from '@void/deploy-core';
import { createServer } from 'pglite-server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const files = {
  'src/visit.ts': `import { AsyncLocalStorage } from 'node:async_hooks';
import { requestLocal } from 'void';
export const visit = requestLocal(() => ({ id: crypto.randomUUID() }));
/** Runs a function outside any request, as a callback that was registered there does. */
export const outsideRequests = AsyncLocalStorage.snapshot();
/** The app's own events, which any request can listen to and dispatch. */
export const news = new EventTarget();
`,
  'src/audit.ts': `import { pgTable, text } from 'void/schema-pg';
import { visit } from './visit.ts';
/** A query fills in the id once it runs. */
export const audit = pgTable('audit', { id: text('id').primaryKey().$defaultFn(() => visit.get().id) });
`,
  'durable-objects/library.ts': `import { DurableObject } from 'cloudflare:workers';
import { beginRequest, waitUntil } from 'void';
import { callApp } from 'void/apps';
import { fetch as fetchRoute } from 'void/client';
import { db, sql } from 'void/db';
import { defineDurableObject } from 'void/durable';
import { audit } from '../src/audit.ts';
import { visit } from '../src/visit.ts';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class LibraryObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.keep('constructor');
  }

  /** Stores something in the background, after the caller returned. */
  keep(from) {
    waitUntil(wait(20).then(() => this.ctx.storage.put('kept in ' + from, true)));
  }
  recorded() { return this.ctx.storage.list().then((all) => Object.fromEntries(all)); }

  rpc() { this.keep('rpc'); }
  blocked() { return this.ctx.blockConcurrencyWhile(async () => this.keep('blockConcurrencyWhile')); }
  timer() { setTimeout(() => this.keep('timer'), 50); }
  rejected() { waitUntil(Promise.reject(new Error('The shelf fell over'))); return 'returned'; }

  /** Reads the request local twice and stores what it saw. */
  async look(from) {
    const first = visit.get();
    await wait(1);
    await this.ctx.storage.put(from, { id: first.id, same: visit.get() === first });
  }
  async setAlarm() { await this.ctx.storage.setAlarm(Date.now()); }
  async alarm() {
    const run = ((await this.ctx.storage.get('alarms')) ?? 0) + 1;
    this.keep('alarm');
    await beginRequest(() => this.look('alarm ' + run));
    await this.ctx.storage.put('alarms', run);
  }

  hold(id, ms) {
    return beginRequest(async () => {
      visit.get().id = id;
      await wait(ms);
      return visit.get().id;
    });
  }
  nested() {
    return beginRequest(async () => {
      const outer = visit.get().id;
      const inner = await beginRequest(async () => visit.get().id);
      return { ownRequest: inner !== outer, outerKept: visit.get().id === outer };
    });
  }
  /** Calls a route of the app, whose own beginRequest() uses that route's request. */
  async callRoute() {
    const alone = await fetchRoute('/library?call=route');
    return beginRequest(async () => {
      const { id } = visit.get();
      const inside = await fetchRoute('/library?call=route');
      return { alone: alone.route, inside: inside.route, kept: visit.get().id === id };
    });
  }
  hasNavigator() { return typeof navigator !== 'undefined'; }
  bare() {
    try { return visit.get(); } catch (error) { return error.message; }
  }

  async fetch(request) {
    this.keep('fetch');
    if (request.headers.get('Upgrade') !== 'websocket') return Response.json('fetched');
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Opens a socket to another object and keeps it after this call returns. */
  async follow(feed) {
    const { webSocket } = await Library.get(feed).fetch('https://library.invalid/', {
      headers: { Upgrade: 'websocket' },
    });
    webSocket.accept();
    webSocket.addEventListener('message', ({ data }) => {
      this.keep('listener');
      waitUntil(beginRequest(() => this.look('message ' + data)));
    });
  }
  announce(texts) {
    for (const text of texts.split(',')) {
      for (const socket of this.ctx.getWebSockets()) socket.send(text);
    }
  }

  /** Opens a socket in a request that runs until two of its messages overlapped. */
  followInOneRequest(feed) {
    return beginRequest(async () => {
      const { id } = visit.get();
      const { webSocket } = await Library.get(feed).fetch('https://library.invalid/', {
        headers: { Upgrade: 'websocket' },
      });
      const messages = [];
      const both = Promise.withResolvers();
      webSocket.accept();
      webSocket.addEventListener('message', () => {
        waitUntil(beginRequest(async () => {
          const message = visit.get();
          if (messages.push(message.id) === 2) both.resolve();
          await both.promise;
          if (visit.get() !== message) messages.push('mixed up');
        }));
      });
      await Library.get(feed).announce('one,two');
      await both.promise;
      await wait(20);
      return { ids: new Set([id, ...messages]).size, messages: messages.length, kept: visit.get().id === id };
    });
  }

  // PostgreSQL answers a query in a critical section only on a connection opened inside it.
  queryThenBlock() {
    return beginRequest(async () => {
      await db.execute(sql\`select 1\`);
      await this.ctx.blockConcurrencyWhile(() => db.execute(sql\`select 1\`));
      return 'answered';
    });
  }

  // Returns a query, which only runs once something awaits it.
  async audit() {
    const [row] = await beginRequest(() => db.insert(audit).values({}).returning());
    return beginRequest(async () => {
      const outer = visit.get().id;
      const [inner] = await beginRequest(() => db.insert(audit).values({}).returning());
      const again = await beginRequest(() => db.insert(audit).values({ id: row.id })).then(
        () => 'stored twice',
        (error) => error.cause.message,
      );
      return { ids: new Set([outer, row.id, inner.id]).size, again };
    });
  }

  async abortedSocket() {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('The caller gave up')), 50);
    const headers = { Upgrade: 'websocket' };
    return callApp('inbox', '/late', { headers, signal: controller.signal }).then(
      () => 'opened',
      (error) => error.message,
    );
  }
}

export const Library = defineDurableObject({ class: LibraryObject });
export default Library;
`,
  'routes/library.ts': `import { beginRequest, defineHandler } from 'void';
import { Library } from '../durable-objects/library.ts';
import { news, outsideRequests, visit } from '../src/visit.ts';
export const GET = defineHandler(async (c) => {
  const { name, call, with: argument } = c.req.query();
  const library = Library.get(name ?? '');
  if (call === 'route') {
    const { id } = visit.get();
    const read = () => beginRequest(() => visit.get().id === id);
    return c.json({ route: read(), ...(name && { outside: outsideRequests(read) }) });
  }
  if (call === 'listen') {
    const { id } = visit.get();
    news.addEventListener(name, ({ detail }) => {
      const seen = beginRequest(() => visit.get().id);
      detail.push({ listening: seen === id, seen });
    });
    return c.json(null);
  }
  if (call === 'dispatch') {
    const detail = [];
    news.dispatchEvent(new CustomEvent(name, { detail }));
    return c.json(detail.map(({ listening, seen }) => ({ listening, dispatching: seen === visit.get().id })));
  }
  if (call === 'callbacks') {
    const { id } = visit.get();
    const same = () => beginRequest(() => visit.get().id === id);
    const { webSocket } = await library.fetch('https://library.invalid/', {
      headers: { Upgrade: 'websocket' },
    });
    const listener = new Promise((resolve) => {
      webSocket.addEventListener('message', () => resolve(same()));
    });
    webSocket.accept();
    const timer = new Promise((resolve) => setTimeout(() => resolve(same()), 10));
    await library.announce('hello');
    return c.json({ listener: await listener, timer: await timer });
  }
  if (call === 'fetch') return library.fetch('https://library.invalid/');
  if (call === 'overlap') return c.json(await Promise.all([library.hold('a', 60), library.hold('b', 30)]));
  return c.json((await library[call](argument)) ?? null);
});
`,
};

/** Answers a WebSocket upgrade after the caller gave up. */
const inbox = {
  name: 'inbox-stand-in',
  compatibilityDate: '2026-02-24',
  manifest: {
    mainModule: 'index.js',
    modules: {
      'index.js': {
        type: 'esm',
        contents: `import { WorkerEntrypoint } from 'cloudflare:workers';
export class VoidAppCall extends WorkerEntrypoint {
  async fetch() {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    return new Response(null, { status: 101, webSocket: client });
  }
}
export default { fetch: () => new Response('inbox') };`,
      },
    },
  },
};

/** A request that read its request local twice and got one value. */
const oneRequest = { id: expect.any(String) as string, same: true };

let fixture: IsolatedPlayground;
let postgres: PGlite;
let postgresServer: ReturnType<typeof createServer>;
let databaseUrl: string;
let openConnections = 0;

beforeAll(async () => {
  postgres = new PGlite();
  await postgres.exec('CREATE TABLE audit (id TEXT PRIMARY KEY)');
  postgresServer = createServer(postgres);
  postgresServer.on('connection', (socket: Socket) => {
    openConnections++;
    socket.once('close', () => openConnections--);
  });
  postgresServer.listen(0, '127.0.0.1');
  await once(postgresServer, 'listening');
  const { port } = postgresServer.address() as AddressInfo;
  databaseUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;

  fixture = await createIsolatedPlayground(
    join(import.meta.dirname, '../../../..'),
    'playground/pg-api-test',
  );
  await Promise.all(
    Object.entries({
      ...files,
      'void.config.ts': `import { defineConfig } from 'void/config';
export default defineConfig({
  database: 'pg',
  worker: { compatibility_date: '2026-02-24' },
  apps: { inbox: { project: 'inbox-stand-in' } },
});
`,
      '.env': `DATABASE_URL=${databaseUrl}\n`,
    }).map(async ([name, source]) => {
      await mkdir(dirname(join(fixture.root, name)), { recursive: true });
      await writeFile(join(fixture.root, name), source);
    }),
  );
  await execFileAsync('vp', ['build'], { cwd: fixture.root, stdio: 'pipe' });
}, 60_000);

afterAll(async () => {
  postgresServer?.close();
  await postgres?.close();
  await fixture?.cleanup();
});

type Recorded = Record<string, { id: string; same: boolean }>;

/** Calls methods of the app's objects through its route. */
function libraryAt(base: string | URL) {
  const call = async <T>(name: string, method: string, argument?: string): Promise<T> => {
    const url = new URL('/library', base);
    url.search = new URLSearchParams({
      name,
      call: method,
      ...(argument === undefined ? {} : { with: argument }),
    }).toString();
    const response = await fetch(url);
    const body = await response.text();
    expect(response.status, body).toBe(200);
    return JSON.parse(body) as T;
  };
  /** What the object stored, once it stored all of `keys`. */
  const recorded = async (name: string, ...keys: Array<string>) =>
    vi.waitFor(
      async () => {
        const all = await call<Recorded>(name, 'recorded');
        expect(Object.keys(all)).toEqual(expect.arrayContaining(keys));
        return all;
      },
      { timeout: 10_000, interval: 50 },
    );
  return { call, recorded };
}

type RunningApp = { base: string | URL; output?: () => string; stop(): Promise<void> };

async function startBuilt(...flags: Array<string>): Promise<RunningApp> {
  const projectDir = await mkdtemp(join(tmpdir(), 'native-durable-object-'));
  const worker = JSON.parse(await readFile(getWorkerConfigPath(fixture.root), 'utf8')) as {
    env?: Record<string, unknown>;
    compatibilityFlags?: Array<string>;
  };
  await cp(getWorkerDir(fixture.root), getWorkerDir(projectDir), { recursive: true });
  await cp(getRootConfigPath(fixture.root), getRootConfigPath(projectDir));
  await writeFile(
    getWorkerConfigPath(projectDir),
    JSON.stringify({
      ...worker,
      compatibilityFlags: [...(worker.compatibilityFlags ?? []), ...flags],
      env: {
        ...worker.env,
        DATABASE_URL: { type: 'text', value: databaseUrl },
        [appCallBindingName('inbox')]: {
          type: 'worker',
          worker: inbox.name,
          exportName: 'VoidAppCall',
          props: { caller: 'library' },
        },
      },
    }),
  );
  const server = createTestServer();
  await server.update({ workers: [{ projectDir }, { miniflareConfig: inbox as never }] });
  return {
    base: (await server.listen()).url,
    async stop() {
      await server.close();
      await rm(projectDir, { recursive: true, force: true });
    },
  };
}

async function startServed(script: string): Promise<RunningApp> {
  const server = await startServer(
    (port) => spawnFixtureServer(fixture.root, script, port),
    30_000,
  );
  return { base: server.base, output: server.output, stop: () => killChild(server.child) };
}

describe.each([
  { mode: 'a built Worker', start: () => startBuilt() },
  {
    mode: 'a built Worker without a global navigator',
    start: () => startBuilt('no_global_navigator'),
  },
  { mode: 'dev', start: () => startServed('dev') },
  { mode: 'preview', start: () => startServed('preview') },
])('a native Durable Object class in $mode', ({ mode, start }) => {
  let app: RunningApp;
  let library: ReturnType<typeof libraryAt>;
  // Dev and preview share the app's local storage.
  const named = (name: string) => `${mode} ${name}`;

  beforeAll(async () => {
    app = await start();
    library = libraryAt(app.base);
  }, 40_000);

  afterAll(async () => {
    await app?.stop();
  });

  it('has a global navigator, except where the app turned it off', async () => {
    expect(await library.call(named('navigator'), 'hasNavigator')).toBe(!mode.includes('without'));
  });

  it('finishes waitUntil() work from wherever the class started it', async () => {
    const name = named('keeper');
    for (const method of ['rpc', 'fetch', 'blocked', 'timer', 'setAlarm']) {
      await library.call(name, method);
    }
    await library.call(name, 'follow', named('keeper feed'));
    await library.call(named('keeper feed'), 'announce', 'hello');
    const places = ['constructor', 'rpc', 'fetch', 'blockConcurrencyWhile', 'timer', 'alarm'];
    await library.recorded(name, ...[...places, 'listener'].map((place) => `kept in ${place}`));
  });

  it('begins one request per beginRequest() in an alarm', async () => {
    const name = named('alarm');
    for (const run of [1, 2]) {
      await library.call(name, 'setAlarm');
      await vi.waitFor(async () => expect((await library.recorded(name)).alarms).toBe(run), 5000);
    }
    const all = await library.recorded(name);
    expect([all['alarm 1'], all['alarm 2']]).toEqual([oneRequest, oneRequest]);
    expect(all['alarm 1'].id).not.toBe(all['alarm 2'].id);
  });

  it('begins one request per event of a socket the object opened', async () => {
    const [name, feed] = [named('reader'), named('reader feed')];
    await library.call(name, 'follow', feed);
    await library.call(feed, 'announce', 'one');
    await library.call(feed, 'announce', 'two');
    const all = await library.recorded(name, 'message one', 'message two');
    expect([all['message one'], all['message two']]).toEqual([oneRequest, oneRequest]);
    expect(all['message one'].id).not.toBe(all['message two'].id);
  });

  it('keeps requests that overlap or nest apart', async () => {
    expect(await library.call(named('overlap'), 'overlap')).toEqual(['a', 'b']);
    expect(await library.call(named('overlap'), 'nested')).toEqual({
      ownRequest: true,
      outerKept: true,
    });
  });

  it('gives each socket message its own request while the one that opened the socket runs', async () => {
    const feed = named('open feed');
    expect(await library.call(named('open'), 'followInOneRequest', feed)).toEqual({
      ids: 3,
      messages: 2,
      kept: true,
    });
  });

  // Dev loads the module during a request, and workerd ties a snapshot to the request it was taken in.
  it.skipIf(mode === 'dev')(
    "uses the route's request in a route, and a new one in a callback from outside it",
    async () => {
      expect(await library.call(named('route'), 'route')).toEqual({ route: true, outside: false });
    },
  );

  it("keeps a route's request in its timer, and starts one in its WebSocket listener", async () => {
    expect(await library.call(named('callbacks'), 'callbacks')).toEqual({
      // workerd delivers a WebSocket message outside the async context the listener was added in.
      listener: false,
      timer: true,
    });
  });

  it('gives a route that the class calls its own request', async () => {
    expect(await library.call(named('caller'), 'callRoute')).toEqual({
      alone: true,
      inside: true,
      kept: true,
    });
  });

  it("runs a listener on the app's own EventTarget in the request that dispatches the event", async () => {
    const name = named('news');
    await library.call(name, 'listen');
    expect(await library.call(name, 'dispatch')).toEqual([{ listening: false, dispatching: true }]);
  });

  it('says how to begin a request where none is running', async () => {
    expect(await library.call(named('bare'), 'bare')).toMatch(
      /requestLocal\.get\(\) ran outside a request\. .* native Durable Object class\. Begin one there with beginRequest\(\) from void\./,
    );
  });

  it('answers a query in a critical section after an earlier one in the same request', async () => {
    expect(await library.call(named('sql'), 'queryThenBlock')).toBe('answered');
  }, 10_000);

  it('runs a query that beginRequest() gets from its function in that request, and closes its connection', async () => {
    expect(await library.call(named('audit'), 'audit')).toEqual({
      ids: 3,
      again: expect.stringContaining('duplicate key') as string,
    });
    await vi.waitFor(() => expect(openConnections).toBe(0), 5000);
  });

  it('logs rejected waitUntil() work without failing the call', async () => {
    expect(await library.call(named('rejected'), 'rejected')).toBe('returned');
    if (app.output) {
      await vi.waitFor(() => expect(app.output?.()).toContain('waitUntil() work failed'), 5000);
    }
  });

  // Only the test server has an app behind the binding.
  it.runIf(mode === 'a built Worker')(
    "reports the caller's own error when it gives up on opening a socket",
    async () => {
      expect(await library.call('caller', 'abortedSocket')).toBe('The caller gave up');
    },
  );
});
