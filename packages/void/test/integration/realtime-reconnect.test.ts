import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, connect as connectTcp } from 'node:net';
import type { Server, Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { connectLiveStream } from '../../src/runtime/live/client.ts';
import type { LiveSubscriptionStatus } from '../../src/runtime/live/client.ts';
import { connect } from '../../src/runtime/ws/index.ts';
import type {
  ConnectCommonOptions,
  VoidSocketCloseEvent,
  VoidSocketStatus,
} from '../../src/runtime/ws/index.ts';

const repository = join(import.meta.dirname, '../../../..');

// A room that closes a connection with the code its client asks for (1012 is a restart, such as
// a deploy, and 4001 is the room refusing the connection), or echoes a message with how many
// messages onMessage has seen in this room. Its schema accepts only objects.
const ROOM = `import { defineRoom } from 'void/ws';
const object = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (value) =>
      typeof value === 'object' && value !== null ? { value } : { issues: [{ message: 'not an object' }] },
  },
};
export default defineRoom({
  messages: { client: object, server: object },
  async onMessage(ctx, event) {
    const messages = ((await ctx.storage.get('messages')) ?? 0) + 1;
    await ctx.storage.put('messages', messages);
    if (event.close) {
      ctx.connection.close(event.close, 'test');
    } else {
      await ctx.connection.send({ echo: event.echo, messages });
    }
  },
});
`;

const STREAM = `import { defineHandler } from 'void';
import { defineLiveStream } from 'void/live';
const live = defineLiveStream({ id: 'reconnect', allowAnonymousControl: true });
export const GET = defineHandler((c) => live.connect(c));
export const POST = defineHandler((c) => live.control(c));
`;

describe.each(['dev', 'preview'] as const)('realtime clients reconnecting in %s', (mode) => {
  let base = '';
  let output: () => string = () => '';
  const cleanups: Array<() => unknown> = [];

  beforeAll(async () => {
    const fixture = await createIsolatedPlayground(repository, 'playground/ssr');
    cleanups.push(fixture.cleanup);
    const write = async (path: string, source: string) => {
      const file = join(fixture.root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, source);
    };
    await write('routes/reconnect/[room].ws.ts', ROOM);
    await write('routes/api/reconnect.ts', STREAM);
    if (mode === 'preview') {
      const build = spawnSync('vp', ['run', 'build'], {
        cwd: fixture.root,
        encoding: 'utf8',
        env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
      });
      expect(build.status, build.stderr || build.stdout).toBe(0);
    }
    const server = await startServer(
      (port) => spawnFixtureServer(fixture.root, mode, port),
      30_000,
    );
    cleanups.push(() => killChild(server.child));
    base = server.base;
    output = server.output;
  }, 180_000);

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  let rooms = 0;
  /** A connection to a fresh room, with when each socket opened and closed. */
  function openRoom(options: ConnectCommonOptions & { room?: string } = {}) {
    const room = options.room ?? `${mode}-${++rooms}`;
    const socket = (
      connect as unknown as (path: string, options: TestConnectOptions) => TestSocket
    )('/reconnect/[room]', { baseURL: base, params: { room }, ...options });
    const opens: Array<number> = [];
    const closes: Array<{ at: number } & VoidSocketCloseEvent> = [];
    socket.on('open', () => opens.push(Date.now()));
    socket.on('close', (event) => closes.push({ at: Date.now(), ...event }));
    const statuses = [socket.status];
    socket.on('status', (status) => statuses.push(status));
    const messages: Array<unknown> = [];
    socket.on('message', (message) => messages.push(message));
    const errors: Array<unknown> = [];
    socket.on('error', (error) => errors.push(error));
    onTestFinished(() => socket.close());
    return { room, socket, opens, closes, statuses, messages, errors };
  }

  // Every viewer of a deployed app drops at once. Before, each came back exactly one delay later.
  it('spreads reconnects when every client drops at once', async () => {
    const first = openRoom({ reconnectDelayMs: 2000 });
    const clients = [
      first,
      ...Array.from({ length: 19 }, () => openRoom({ room: first.room, reconnectDelayMs: 2000 })),
    ];
    await vi.waitFor(() => expect(clients.every(({ opens }) => opens.length === 1)).toBe(true), {
      timeout: 10_000,
    });

    for (const { socket } of clients) {
      socket.send({ close: 1012 });
    }
    await vi.waitFor(() => expect(clients.every(({ opens }) => opens.length === 2)).toBe(true), {
      timeout: 10_000,
    });

    const waits = clients.map(({ opens, closes }) => opens[1] - closes[0].at);
    expect(
      closeCodes(clients).every((code) => code === 1012),
      output(),
    ).toBe(true);
    // Each retry waits anywhere from 0 to 2 s, so 20 clients spread over most of that range.
    expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(500);
    expect(Math.max(...waits)).toBeLessThan(4000);
  }, 30_000);

  it('reconnects at once when the browser comes back online', async () => {
    const network = stubWindow();
    // Near the longest wait the backoff allows: about 29.7 s, under the 30 s cap.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const proxy = await startProxy(new URL(base));
    onTestFinished(() => proxy.close());
    const { opens, closes } = openRoom({ baseURL: proxy.url, reconnectDelayMs: 60_000 });
    await vi.waitFor(() => expect(opens).toHaveLength(1), { timeout: 10_000 });

    proxy.offline();
    await vi.waitFor(() => expect(closes).toHaveLength(1), { timeout: 10_000 });
    proxy.online();
    network.dispatchEvent(new Event('online'));

    await vi.waitFor(() => expect(opens).toHaveLength(2), { timeout: 5000 });
  }, 30_000);

  it('reconnects at once when the tab becomes visible', async () => {
    stubWindow();
    const page = stubDocument();
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const { socket, opens, closes } = openRoom({ reconnectDelayMs: 60_000 });
    await vi.waitFor(() => expect(opens).toHaveLength(1), { timeout: 10_000 });

    page.setVisibility('hidden');
    socket.send({ close: 1012 });
    await vi.waitFor(() => expect(closes).toHaveLength(1), { timeout: 10_000 });
    page.setVisibility('visible');

    await vi.waitFor(() => expect(opens).toHaveLength(2), { timeout: 5000 });
  }, 30_000);

  it('retries a 4xxx close, and stops when a close listener calls close()', async () => {
    const { socket, opens, closes } = openRoom({ reconnectDelayMs: 50 });
    await vi.waitFor(() => expect(opens).toHaveLength(1), { timeout: 10_000 });

    // An app code retries like any other close.
    socket.send({ close: 4001 });
    await vi.waitFor(() => expect(opens).toHaveLength(2), { timeout: 10_000 });

    // The app decides a revoked session stays closed.
    socket.on('close', (event) => {
      if (event.code === 4001) {
        socket.close();
      }
    });
    socket.send({ close: 4001 });
    await vi.waitFor(() => expect(closes).toHaveLength(2), { timeout: 10_000 });
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    expect(closes.map(({ code }) => code)).toEqual([4001, 4001]);
    expect(opens).toHaveLength(2);
    expect(socket.status).toEqual({ state: 'closed' });
  }, 30_000);

  it('reports each status, with retryAt and the close while retrying', async () => {
    const { socket, statuses } = openRoom({ reconnectDelayMs: 200 });
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual({ state: 'open' }), { timeout: 10_000 });

    socket.send({ close: 1012 });
    // Four statuses later: retrying, connecting, then open again.
    await vi.waitFor(() => expect(statuses.at(4)).toEqual({ state: 'open' }), { timeout: 10_000 });
    socket.close();
    await vi.waitFor(() => expect(statuses.at(-1)?.state).toBe('closed'), { timeout: 10_000 });

    expect(statuses, output()).toEqual([
      { state: 'connecting' },
      { state: 'open' },
      {
        state: 'retrying',
        retryAt: expect.any(Number),
        close: { code: 1012, reason: 'test', wasClean: true },
      },
      { state: 'connecting' },
      { state: 'open' },
      { state: 'closed' },
    ]);
  }, 30_000);

  it('releases a hidden tab, buffers sends, and reopens and delivers them when visible', async () => {
    stubWindow();
    const page = stubDocument();
    const { socket, statuses, closes, messages } = openRoom({ releaseHiddenAfter: 300 });
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual({ state: 'open' }), { timeout: 10_000 });

    page.setVisibility('hidden');
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual({ state: 'paused' }), { timeout: 5000 });
    expect(closes).toMatchObject([{ code: 1000, reason: 'tab hidden', wasClean: true }]);
    socket.send({ echo: 'sent while hidden' });
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
    expect(messages).toEqual([]);

    page.setVisibility('visible');
    await vi.waitFor(() => expect(messages).toEqual([{ echo: 'sent while hidden', messages: 1 }]), {
      timeout: 10_000,
    });
  }, 30_000);

  it('finds a half-open socket when the browser comes back online, and reconnects', async () => {
    const network = stubWindow();
    const proxy = await startProxy(new URL(base));
    onTestFinished(() => proxy.close());
    const { socket, statuses, closes, messages, errors } = openRoom({
      baseURL: proxy.url,
      heartbeat: 'wake',
    });
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual({ state: 'open' }), { timeout: 10_000 });

    // A healthy socket answers the wake ping, and the pong never reaches message listeners.
    network.dispatchEvent(new Event('online'));
    await new Promise((resolve) => {
      setTimeout(resolve, 1000);
    });
    expect(closes).toEqual([]);
    // An unfiltered pong would fail JSON.parse and reach error listeners instead.
    expect(messages).toEqual([]);
    expect(errors).toEqual([]);

    // The laptop slept: the socket still looks open, but nothing gets through.
    proxy.stall();
    network.dispatchEvent(new Event('online'));
    await vi.waitFor(
      () =>
        expect(closes).toMatchObject([
          { code: 1006, reason: 'heartbeat timeout', wasClean: false },
        ]),
      { timeout: 15_000, interval: 200 },
    );
    expect(statuses.at(-1)?.state).toMatch(/retrying|connecting|open/);
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual({ state: 'open' }), { timeout: 10_000 });
    socket.send({ echo: 'after reconnect' });
    await vi.waitFor(() => expect(messages).toEqual([{ echo: 'after reconnect', messages: 1 }]), {
      timeout: 10_000,
    });
  }, 40_000);

  it('answers void:ping in the runtime, before onMessage or the schema sees it', async () => {
    const url = new URL(`/reconnect/${mode}-ping-${++rooms}`, base);
    url.protocol = 'ws:';
    const socket = new WebSocket(url);
    onTestFinished(() => socket.close());
    const received: Array<string> = [];
    socket.addEventListener('message', (event) => received.push(String(event.data)));
    let closed: number | undefined;
    socket.addEventListener('close', (event) => (closed = event.code));
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve);
      socket.addEventListener('error', reject);
    });

    socket.send('void:ping');
    await vi.waitFor(() => expect(received, output()).toEqual(['void:pong']), { timeout: 5000 });
    // Not JSON and not an object: had the room seen it, it would have closed with 1007.
    socket.send(JSON.stringify({ echo: 'counted' }));
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 5000 });
    expect(JSON.parse(received[1])).toEqual({ echo: 'counted', messages: 1 });
    expect(closed).toBeUndefined();
  }, 30_000);

  it('reconnects a live stream at once when the browser comes back online', async () => {
    const network = stubWindow();
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const proxy = await startProxy(new URL(base));
    onTestFinished(() => proxy.close());
    const client = connectLiveStream(new URL('/api/reconnect', proxy.url), {
      eventSource: FetchEventSource,
      retryDelay: 60_000,
    });
    onTestFinished(() => client.close());
    const statuses: Array<LiveSubscriptionStatus> = [];
    await client.subscribe({
      id: 'feed',
      topic: 'news',
      onStatus: (status) => statuses.push(status),
    });
    expect(statuses.at(-1), output()).toEqual({ state: 'live', missed: false });

    proxy.offline();
    await vi.waitFor(() => expect(statuses.at(-1)).toMatchObject({ state: 'retrying' }), {
      timeout: 10_000,
    });
    proxy.online();
    network.dispatchEvent(new Event('online'));

    await vi.waitFor(() => expect(statuses.at(-1)).toMatchObject({ state: 'live' }), {
      timeout: 5000,
    });
  }, 30_000);
});

type TestConnectOptions = ConnectCommonOptions & { params: Record<string, string> };
type TestSocket = {
  readonly status: VoidSocketStatus;
  send(event: unknown): void;
  close(code?: number, reason?: string): void;
  on(type: 'status', handler: (status: VoidSocketStatus) => void): () => void;
  on(type: 'message', handler: (message: unknown) => void): () => void;
  on(type: 'error', handler: (error: unknown) => void): () => void;
  on(type: 'open', handler: () => void): () => void;
  on(type: 'close', handler: (event: VoidSocketCloseEvent) => void): () => void;
};

function closeCodes(
  clients: Array<{ closes: Array<VoidSocketCloseEvent> }>,
): Array<number | undefined> {
  return clients.map(({ closes }) => closes[0]?.code);
}

/** The browser window's `online` event, which Node doesn't have. */
function stubWindow(): EventTarget {
  const network = new EventTarget();
  vi.stubGlobal('addEventListener', network.addEventListener.bind(network));
  vi.stubGlobal('removeEventListener', network.removeEventListener.bind(network));
  return network;
}

/** The page's visibility, which Node doesn't have. */
class FakeDocument extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';

  setVisibility(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

function stubDocument(): FakeDocument {
  const page = new FakeDocument();
  vi.stubGlobal('document', page);
  return page;
}

/** A TCP proxy to the server whose network the test can cut, like a laptop losing Wi-Fi. */
async function startProxy(target: URL) {
  const sockets = new Set<Socket>();
  let connected = true;
  const server: Server = createServer((client) => {
    if (!connected) {
      client.destroy();
      return;
    }
    const upstream = connectTcp(Number(target.port), target.hostname);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    sockets.add(client).add(upstream);
    client.on('error', drop).on('close', drop);
    upstream.on('error', drop).on('close', drop);
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    offline() {
      connected = false;
      for (const socket of sockets) {
        socket.destroy();
      }
    },
    online() {
      connected = true;
    },
    /** Open connections stop carrying data without closing, like a socket after sleep. */
    stall() {
      for (const socket of sockets) {
        socket.unpipe();
        socket.pause();
      }
    },
    close() {
      this.offline();
      server.close();
    },
  };
}

/** The browser's EventSource, over Node's fetch, which has none. */
class FetchEventSource extends EventTarget {
  private readonly controller = new AbortController();

  constructor(url: string) {
    super();
    void this.read(url);
  }

  close(): void {
    this.controller.abort();
  }

  private async read(url: string): Promise<void> {
    try {
      const response = await fetch(url, { signal: this.controller.signal });
      if (response.ok && response.body) {
        this.dispatchEvent(new Event('open'));
        for await (const frame of readEvents(response.body)) {
          const type = /^event: (.*)$/m.exec(frame)?.[1] ?? 'message';
          const data = [...frame.matchAll(/^data: ?(.*)$/gm)].map((match) => match[1]).join('\n');
          this.dispatchEvent(new MessageEvent(type, { data }));
        }
      }
    } catch {
      // Closed, or the network went away: both end the stream below.
    }
    if (!this.controller.signal.aborted) {
      this.dispatchEvent(new Event('error'));
    }
  }
}

/** Yields event frames, skipping comments. */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<string, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!frame.startsWith(':')) {
          yield frame;
        }
        continue;
      }
      const result = await reader.read();
      if (result.done) {
        return;
      }
      buffer += decoder.decode(result.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
