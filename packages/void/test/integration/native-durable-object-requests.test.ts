/**
 * Every call Cloudflare makes to a class registered with `defineDurableObject()` is one Void
 * request. The app is built and served as an app is, and queries a real PostgreSQL protocol server.
 */
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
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
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

const files = {
  'src/visit.ts': `import { requestLocal } from 'void';
export const visit = requestLocal(() => ({ id: crypto.randomUUID() }));
`,
  'durable-objects/library.ts': `import { DurableObject, RpcTarget } from 'cloudflare:workers';
import { callApp } from 'void/apps';
import { db, sql } from 'void/db';
import { defineDurableObject } from 'void/durable';
import { waitUntil } from 'void';
import { visit } from '../src/visit.ts';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Shelf extends RpcTarget {
  size() { return 3; }
}

class LibraryObject extends DurableObject {
  #books = ['Emma'];
  constructedIn = 'a request';

  constructor(ctx, env) {
    super(ctx, env);
    try { visit.get(); } catch { this.constructedIn = 'no request'; }
  }

  /** What this call sees of its request, reading it twice. Its background work is stored later. */
  async look(from) {
    const first = visit.get();
    waitUntil(wait(20).then(() => this.ctx.storage.put('background:' + from, 'finished')));
    await wait(1);
    return { id: first.id, same: visit.get() === first };
  }
  record(from) {
    return this.look(from).then((seen) => this.ctx.storage.put(from, seen));
  }
  recorded() { return this.ctx.storage.list().then((all) => Object.fromEntries(all)); }

  call() { return this.look('call'); }
  blocked() { return this.ctx.blockConcurrencyWhile(() => this.look('blocked')); }

  async setAlarm() { await this.ctx.storage.setAlarm(Date.now()); }
  async alarm() {
    const run = ((await this.ctx.storage.get('alarms')) ?? 0) + 1;
    await this.record('alarm ' + run);
    await this.ctx.storage.put('alarms', run);
  }

  async hold(id, ms) {
    visit.get().id = id;
    await wait(ms);
    return visit.get().id;
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return Response.json(await this.look('fetch'));
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  async webSocketMessage(socket, message) {
    socket.send(JSON.stringify({ message, ...(await this.look('message')) }));
  }
  webSocketClose() { return this.record('close'); }
  webSocketError() { return this.record('error'); }

  stream() {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const write = async () => {
      for (let chunk = 0; chunk < 2; chunk++) {
        await wait(20);
        await writer.write(new TextEncoder().encode(JSON.stringify(await this.look('stream')) + '\\n'));
      }
      await writer.close();
    };
    waitUntil(write());
    return readable;
  }

  /** Opens a socket to another object and keeps it after this call returns. */
  async follow(feed) {
    visit.get().id = 'the call that opened the socket';
    const { webSocket } = await Library.get(feed).fetch('https://library.invalid/', {
      headers: { Upgrade: 'websocket' },
    });
    webSocket.accept();
    webSocket.addEventListener('message', ({ data }) => {
      let direct;
      try { direct = visit.get().id; } catch { direct = 'no request'; }
      this.ctx.waitUntil(this.ctx.storage.put('listener ' + data, direct));
      this.ctx.waitUntil(Library.getById(this.ctx.id).receive(String(data)));
    });
  }
  // As in the guide: the work begins directly in the method Cloudflare calls.
  receive(message) {
    waitUntil(this.ctx.storage.put('own stub ' + message, { id: visit.get().id, same: true }));
  }
  announce(text) {
    for (const socket of this.ctx.getWebSockets()) socket.send(text);
  }

  // Postgres answers a query in a critical section only on a connection opened inside it.
  async queryThenBlock() {
    await db.execute(sql\`select 1\`);
    await this.ctx.blockConcurrencyWhile(() => db.execute(sql\`select 1\`));
    await this.ctx.storage.transaction(() => db.execute(sql\`select 1\`));
    return 'answered';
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

  // What the class looks like from inside and from outside.
  books() { return this.#books; }
  get shelf() { return new Shelf(); }
  get request() { return visit.get().id === visit.get().id && this.#books.length; }
  fail() { throw new RangeError('No such book'); }
  describe() {
    return {
      class: this.constructor.name,
      instance: this instanceof LibraryObject,
      constructedIn: this.constructedIn,
    };
  }
}

export const Library = defineDurableObject({ class: LibraryObject });
export default Library;
`,
  'routes/library.ts': `import { defineHandler } from 'void';
import { Library } from '../durable-objects/library.ts';
export const GET = defineHandler(async (c) => {
  const { name = 'main', call, with: argument } = c.req.query();
  const library = Library.get(name);
  if (!call) return library.fetch(c.req.raw);
  if (call === 'overlap') return c.json(await Promise.all([library.hold('a', 60), library.hold('b', 30)]));
  if (call === 'stream') return new Response(await library.stream());
  if (call === 'shelf') return c.json(await library.shelf.size());
  if (call === 'request') return c.json(await library.request);
  if (call === 'fail') return c.json(await library.fail().catch((error) => [error.name, error.message]));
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

type Look = { id: string; same: boolean };
/** A call that read its request local twice and got one value. */
const oneRequest = { id: expect.any(String) as string, same: true };

let fixture: IsolatedPlayground;
let postgres: PGlite;
let postgresServer: ReturnType<typeof createServer>;
let databaseUrl: string;

beforeAll(async () => {
  postgres = new PGlite();
  postgresServer = createServer(postgres);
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

/** Calls `call` on the object `name` through the app's route. */
function libraryAt(base: string | URL) {
  const url = (name: string, query: Record<string, string>) => {
    const target = new URL('/library', base);
    target.search = new URLSearchParams({ name, ...query }).toString();
    return target;
  };
  const call = async <T>(name: string, method: string, argument?: string): Promise<T> => {
    const query = { call: method, ...(argument === undefined ? {} : { with: argument }) };
    const response = await fetch(url(name, query));
    const body = await response.text();
    expect(response.status, body).toBe(200);
    return (method === 'stream' ? body : JSON.parse(body)) as T;
  };
  /** What the object stored, once it stored all of `keys`. */
  const recorded = async (name: string, ...keys: Array<string>) =>
    vi.waitFor(
      async () => {
        const all = await call<Record<string, unknown>>(name, 'recorded');
        expect(Object.keys(all)).toEqual(expect.arrayContaining(keys));
        return all as Record<string, Look>;
      },
      { timeout: 10_000, interval: 50 },
    );
  return { url, call, recorded };
}

type LibraryClient = ReturnType<typeof libraryAt>;

async function expectRequests({ call, recorded, url }: LibraryClient, name: string) {
  const looks = [
    await call<Look>(name, 'call'),
    await call<Look>(name, 'call'),
    await call<Look>(name, 'blocked'),
    await (await fetch(url(name, {}))).json<Look>(),
  ];
  expect(looks).toEqual(looks.map(() => oneRequest));
  expect(new Set(looks.map((look) => look.id)).size).toBe(looks.length);

  await call(name, 'setAlarm');
  await recorded(name, 'alarm 1');
  await vi.waitFor(async () => expect((await recorded(name)).alarms).toBe(1));
  await call(name, 'setAlarm');
  const all = await recorded(name, 'alarm 2', 'background:alarm 1', 'background:alarm 2');
  expect([all['alarm 1'], all['alarm 2']]).toEqual([oneRequest, oneRequest]);
  expect(all['alarm 1'].id).not.toBe(all['alarm 2'].id);
  expect(all).toMatchObject({
    'background:call': 'finished',
    'background:blocked': 'finished',
    'background:fetch': 'finished',
  });
}

/** A listener on a socket the object opened has no request. A call to its own stub has one. */
async function expectListener({ call, recorded }: LibraryClient, name: string) {
  await call(name, 'follow', `${name} feed`);
  await call(`${name} feed`, 'announce', 'one');
  await call(`${name} feed`, 'announce', 'two');
  const all = await recorded(name, 'listener one', 'listener two', 'own stub one', 'own stub two');
  expect(all).toMatchObject({
    'listener one': 'no request',
    'listener two': 'no request',
    'own stub one': oneRequest,
    'own stub two': oneRequest,
  });
  expect(all['own stub one'].id).not.toBe(all['own stub two'].id);
}

describe('a class registered with defineDurableObject() on a built Worker', () => {
  let projectDir: string;
  let server: ReturnType<typeof createTestServer>;
  let library: LibraryClient;
  let workerName: string;

  beforeAll(async () => {
    projectDir = await mkdtemp(join(tmpdir(), 'native-durable-object-'));
    const worker = JSON.parse(await readFile(getWorkerConfigPath(fixture.root), 'utf8')) as {
      name: string;
      env?: Record<string, unknown>;
    };
    workerName = worker.name;
    await cp(getWorkerDir(fixture.root), getWorkerDir(projectDir), { recursive: true });
    await cp(getRootConfigPath(fixture.root), getRootConfigPath(projectDir));
    await writeFile(
      getWorkerConfigPath(projectDir),
      JSON.stringify({
        ...worker,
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
    server = createTestServer();
    await server.update({ workers: [{ projectDir }, { miniflareConfig: inbox as never }] });
    library = libraryAt((await server.listen()).url);
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    await rm(projectDir, { recursive: true, force: true });
  });

  it('begins a request for each RPC call, fetch and alarm', () => expectRequests(library, 'main'));

  it('keeps calls that overlap apart', async () => {
    expect(await library.call('main', 'overlap')).toEqual(['a', 'b']);
  });

  it('begins a request for a message that wakes a hibernated object', async () => {
    const url = library.url('chat', {});
    url.protocol = 'ws:';
    const socket = new WebSocket(url);
    onTestFinished(() => socket.close());
    await once(socket, 'open');
    const say = async (text: string) => {
      const reply = once(socket, 'message');
      socket.send(text);
      const [{ data }] = (await reply) as [MessageEvent<string>];
      return JSON.parse(data) as Look;
    };
    const before = await say('before');
    await server.getWorker(workerName).evictDurableObject('LibraryDurableObject', {
      name: 'chat',
      webSockets: 'hibernate',
    });
    const after = await say('after');
    expect([before, after]).toEqual([
      { message: 'before', ...oneRequest },
      { message: 'after', ...oneRequest },
    ]);
    expect(after.id).not.toBe(before.id);
    socket.close();
    expect(await library.recorded('chat', 'close', 'background:message')).toMatchObject({
      close: oneRequest,
    });
  });

  it('begins a request for a socket error', async () => {
    const { hostname, port, pathname, search } = library.url('broken', {});
    const socket = connect(Number(port), hostname);
    onTestFinished(() => void socket.destroy());
    socket.write(
      `GET ${pathname}${search} HTTP/1.1\r\nHost: ${hostname}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    await once(socket, 'data');
    // A client must mask its frames, and reserved bits must be zero.
    socket.write(Uint8Array.from([0xf1, 0x01, 0x61]));
    expect(await library.recorded('broken', 'error')).toMatchObject({ error: oneRequest });
  });

  it('keeps the request of a call while it writes the stream it returned', async () => {
    const chunks = (await library.call<string>('main', 'stream')).trim().split('\n');
    const looks = chunks.map((chunk) => JSON.parse(chunk) as Look);
    expect(looks).toEqual([oneRequest, oneRequest]);
    expect(looks[0].id).toBe(looks[1].id);
    await library.recorded('main', 'background:stream');
  });

  it('answers a query inside a critical section after an earlier query', async () => {
    expect(await library.call('sql', 'queryThenBlock')).toBe('answered');
  }, 10_000);

  it("reports the caller's own error when it gives up on opening a socket", async () => {
    expect(await library.call('main', 'abortedSocket')).toBe('The caller gave up');
  });

  it("begins a request for each socket event passed to the object's own stub", () =>
    expectListener(library, 'relay'));

  it('runs the class as the app wrote it', async () => {
    expect(await library.call('main', 'describe')).toEqual({
      class: 'LibraryObject',
      instance: true,
      constructedIn: 'no request',
    });
    expect(await library.call('main', 'books')).toEqual(['Emma']);
    expect(await library.call('main', 'request')).toBe(1);
    expect(await library.call('main', 'shelf')).toBe(3);
    expect(await library.call('main', 'fail')).toEqual(['RangeError', 'No such book']);
  });
});

it.each(['dev', 'preview'])(
  'begins a request for each call to a native Durable Object in %s',
  async (script) => {
    const server = await startServer(
      (port) => spawnFixtureServer(fixture.root, script, port),
      30_000,
    );
    onTestFinished(() => killChild(server.child));
    // Dev and preview keep the app's local storage, so each uses an object of its own.
    await expectRequests(libraryAt(server.base), script);
    await expectListener(libraryAt(server.base), `${script} relay`);
  },
  60_000,
);
