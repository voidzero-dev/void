import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { connectLiveStream } from '../../src/runtime/live/client.ts';
import type { LiveSubscriptionStatus } from '../../src/runtime/live/client.ts';

const repository = join(import.meta.dirname, '../../../..');
const SUBSCRIBERS = 300;

// Real Durable Objects in workerd, through one built Worker.
describe('live topic parts in a built Worker', () => {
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
    await write(
      'src/live.ts',
      `import { defineLiveStream } from 'void/live';
export const live = defineLiveStream({
  id: 'parts',
  allowAnonymousControl: true,
  limits: { maxSubscriptionsPerTopic: ${SUBSCRIBERS} },
});
// Small events, to show a spike past 256 subscribers leaves no lasting cost.
export const spike = defineLiveStream({
  id: 'spike',
  allowAnonymousControl: true,
  limits: { maxEncodedEventSize: 1024 },
});
// One subscription per topic, so replacements can wait on each other.
export const swap = defineLiveStream({
  id: 'swap',
  allowAnonymousControl: true,
  limits: { maxSubscriptionsPerTopic: 1 },
});
// Its hook holds subscribes to "slow", so a request can reach the connection after a later one.
export const slow = defineLiveStream({
  id: 'slow',
  allowAnonymousControl: true,
  onSubscribe: async ({ topic }) => {
    if (topic === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  },
});
`,
    );
    // Its checks need a service that a PUT to the route turns on or off: one topic answers 503
    // without it, one throws, and the 'hangs' ones time out. A PUT answers how many of those ran at
    // the same time.
    await write(
      'src/checked.ts',
      `import { defineLiveStream } from 'void/live';
export const service = { up: false, hanging: 0, mostHanging: 0 };
export const checked = defineLiveStream({
  id: 'checked',
  allowAnonymousControl: true,
  async onSubscribe({ topic }) {
    if (service.up || topic.startsWith('open')) return;
    if (topic.startsWith('hangs')) {
      service.hanging += 1;
      service.mostHanging = Math.max(service.mostHanging, service.hanging);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      service.hanging -= 1;
      throw new Error('timed out');
    }
    if (topic === 'throws') throw new Error('service detail');
    return new Response('service detail', { status: 503 });
  },
});
`,
    );
    // What each topic's check returns or throws. The topics of one request share a rejected
    // permission lookup, as with a request cache.
    await write(
      'src/decided.ts',
      `import { HTTPException } from 'hono/http-exception';
import { defineLiveStream, forwardLiveStream } from 'void/live';
const lookups = new WeakMap();
function lookup(request, status) {
  const cached = lookups.get(request) ?? {};
  lookups.set(request, cached);
  return (cached[status] ??= Promise.reject(
    new HTTPException(status, { res: new Response('Ask an editor') }),
  ));
}
const wrapped = new WeakMap();
async function decide(request, topic) {
  if (topic.startsWith('wraps-')) {
    if (!wrapped.has(request)) wrapped.set(request, new Response('Ask an editor'));
    throw new HTTPException(Number(topic.slice(6)), { res: wrapped.get(request) });
  }
  if (topic.startsWith('shared-')) await lookup(request, Number(topic.slice(7, 10)));
  if (topic === 'json') {
    throw Object.assign(new Error('denied'), { status: 403, getResponse: () => ({ reason: 'denied' }) });
  }
  if (topic === 'broken') {
    throw Object.assign(new Error('denied'), {
      status: 403,
      getResponse() { throw new Error('no response'); },
    });
  }
  if (topic === 'read') {
    const res = new Response('Ask an editor');
    await res.text();
    throw new HTTPException(403, { res });
  }
  if (topic === 'returned') return new HTTPException(403);
  if (topic === 'false') return false;
}
export const decided = defineLiveStream({
  id: 'decided',
  allowAnonymousControl: true,
  onSubscribe: ({ request, topic }) => decide(request, topic),
});
/** Answers with the topics that reached the other app. */
export const forwarded = (request) =>
  forwardLiveStream(request, {
    authorize: (topic) => decide(request, topic),
    async fetch(upstream) {
      const { connectionId, operations } = await upstream.json();
      const results = operations.map(({ id }) => ({ ok: true, kind: 'subscribe', id }));
      return Response.json({ accepted: true, connectionId, results });
    },
  });
// Two topics fit in one request, and each 'down' one takes a while to fail.
export const crowded = defineLiveStream({
  id: 'crowded',
  allowAnonymousControl: true,
  limits: { maxOperationsPerControlRequest: 2 },
  async onSubscribe({ topic }) {
    if (topic === 'open') return;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return new Response(null, { status: 503 });
  },
});
`,
    );
    await write(
      'routes/api/decided.ts',
      `import { defineHandler } from 'void';
import { decided, forwarded } from '../../src/decided.ts';
export const GET = defineHandler((c) => decided.connect(c));
export const POST = defineHandler((c) => decided.control(c));
export const PUT = defineHandler((c) => forwarded(new Request(c.req.raw, { method: 'POST' })));
`,
    );
    await write(
      'routes/api/crowded.ts',
      `import { defineHandler } from 'void';
import { crowded } from '../../src/decided.ts';
export const GET = defineHandler((c) => crowded.connect(c));
export const POST = defineHandler((c) => crowded.control(c));
`,
    );
    await write(
      'routes/api/checked.ts',
      `import { defineHandler } from 'void';
import { checked, service } from '../../src/checked.ts';
export const GET = defineHandler((c) => checked.connect(c));
export const POST = defineHandler((c) => checked.control(c));
export const PUT = defineHandler(async (c) => {
  const up = c.req.query('up');
  if (up) service.up = up === 'true';
  else await checked.publish('unavailable', { n: Number(c.req.query('n')) });
  return c.text(String(service.mostHanging));
});
`,
    );
    await write(
      'routes/api/slow.ts',
      `import { defineHandler } from 'void';
import { slow } from '../../src/live.ts';
export const GET = defineHandler((c) => slow.connect(c));
export const POST = defineHandler((c) => slow.control(c));
export const PUT = defineHandler(async (c) => {
  await slow.publish(c.req.query('topic') ?? '', { n: Number(c.req.query('n')) });
  return c.text('published');
});
`,
    );
    await write(
      'routes/api/spike.ts',
      `import { defineHandler } from 'void';
import { spike } from '../../src/live.ts';
export const GET = defineHandler((c) => spike.connect(c));
export const POST = defineHandler((c) => spike.control(c));
export const PUT = defineHandler(async (c) => {
  await spike.publish('spike', { n: Number(c.req.query('n')) });
  return c.text('published');
});
`,
    );
    await write(
      'routes/api/swap.ts',
      `import { defineHandler } from 'void';
import { swap } from '../../src/live.ts';
export const GET = defineHandler((c) => swap.connect(c));
export const POST = defineHandler((c) => swap.control(c));
export const PUT = defineHandler(async (c) => {
  await swap.publish(c.req.query('topic') ?? '', { n: Number(c.req.query('n')) });
  return c.text('published');
});
`,
    );
    await write(
      'routes/api/news.ts',
      `import { defineHandler } from 'void';
import { live } from '../../src/live.ts';
export const GET = defineHandler((c) => live.connect(c, { owner: c.req.query('owner') ?? null }));
export const POST = defineHandler((c) => live.control(c, { owner: c.req.query('owner') ?? null }));
export const PUT = defineHandler(async (c) => {
  await live.publish(c.req.query('topic') ?? 'news', { n: Number(c.req.query('n')) });
  return c.text('published');
});
export const DELETE = defineHandler(async (c) => {
  await live.revoke('news', c.req.query('owner') ?? '');
  return c.text('revoked');
});
`,
    );
    const build = spawnSync('vp', ['run', 'build'], {
      cwd: fixture.root,
      encoding: 'utf8',
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
    });
    expect(build.status, build.stderr || build.stdout).toBe(0);

    const server = await startServer(
      (port) => spawnFixtureServer(fixture.root, 'preview', port),
      20_000,
    );
    cleanups.push(() => killChild(server.child));
    base = server.base;
    output = server.output;
  }, 120_000);

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
  });

  // A topic past 256 subscribers splits into parts, every subscriber gets each publish, a
  // subscriber replaces itself in a full topic, and a revoke reaches a subscriber in a part.
  it('serves 300 subscribers on one full topic, replaces two in place and revokes one', async () => {
    const url = `${base}/api/news`;

    const subscribers: Array<AsyncGenerator<string, void>> = [];
    // Node's fetch cancels a body once its Response is garbage-collected, so keep them.
    const responses: Array<Response> = [];
    onTestFinished(async () => {
      await Promise.all(subscribers.map((frames) => frames.return(undefined)));
    });
    for (let index = 0; index < SUBSCRIBERS; index++) {
      const connectionId = `connection-${String(index).padStart(8, '0')}`;
      const owner = `user:${index}`;
      const connection = await fetch(`${url}?connectionId=${connectionId}&owner=${owner}`);
      expect(connection.status, output()).toBe(200);
      responses.push(connection);
      const frames = readEvents(connection.body!);
      expect((await frames.next()).value).toContain('event: ready');
      subscribers.push(frames);
      const control = await fetch(`${url}?owner=${owner}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId,
          operations: [{ kind: 'subscribe', id: 'news', topic: 'news' }],
        }),
      });
      const { results } = await control.json<{ results: Array<{ ok: boolean }> }>();
      expect(results[0].ok, `subscriber ${index}: ${JSON.stringify(results)}`).toBe(true);
    }

    expect(await (await fetch(`${url}?n=1`, { method: 'PUT' })).text()).toBe('published');
    const first = await Promise.all(subscribers.map(async (frames) => (await frames.next()).value));
    const missed = first.flatMap((frame, index) => (frame?.includes('"n":1') ? [] : [index]));
    expect(missed).toEqual([]);
    expect(responses).toHaveLength(SUBSCRIBERS);

    // The topic is full. Subscribing again with the same id replaces the row in place, in the root
    // (the first subscriber) and in part 1 (the last).
    for (const index of [0, SUBSCRIBERS - 1]) {
      const control = await fetch(`${url}?owner=user:${index}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId: `connection-${String(index).padStart(8, '0')}`,
          operations: [{ kind: 'subscribe', id: 'news', topic: 'news' }],
        }),
      });
      const { results } = await control.json<{ results: Array<{ ok: boolean }> }>();
      expect(results[0], `replacing subscriber ${index}`).toMatchObject({ ok: true });
    }

    // The last subscriber is in part 1.
    const last = subscribers[SUBSCRIBERS - 1];
    expect(
      await (await fetch(`${url}?owner=user:${SUBSCRIBERS - 1}`, { method: 'DELETE' })).text(),
    ).toBe('revoked');
    expect((await last.next()).value).toContain('event: revoked');

    expect(await (await fetch(`${url}?n=2`, { method: 'PUT' })).text()).toBe('published');
    expect((await subscribers[0].next()).value).toContain('"n":2');
    expect((await subscribers[SUBSCRIBERS - 2].next()).value).toContain('"n":2');

    // Resubscribing the same id while publishes to its topic are in flight must leave it live.
    // A topic with one subscriber publishes quickly enough to land inside the replacement.
    const resubscribe = async () => {
      const response = await fetch(`${url}?owner=user:0`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId: 'connection-00000000',
          operations: [{ kind: 'subscribe', id: 'solo', topic: 'solo' }],
        }),
      });
      return response.json<{ results: Array<{ ok: boolean }> }>();
    };
    expect((await resubscribe()).results[0].ok).toBe(true);
    for (let round = 0; round < 5; round++) {
      const [{ results }] = await Promise.all([
        resubscribe(),
        ...Array.from({ length: 5 }, (_, index) =>
          fetch(`${url}?topic=solo&n=${round * 10 + index}`, { method: 'PUT' }),
        ),
      ]);
      expect(results[0].ok).toBe(true);
      const marker = 1000 + round;
      await fetch(`${url}?topic=solo&n=${marker}`, { method: 'PUT' });
      expect(await nextMatching(subscribers[0], `"n":${marker}`), `round ${round}`).toBe(true);
    }
  }, 180_000);

  // One subscriber past 256 opens a part. Once it and everyone else leave, events are sized by
  // the ids the topic still holds, so a small event publishes again.
  it('publishes small events again after a spike to 257 subscribers ends', async () => {
    const url = `${base}/api/spike`;
    const subscribers: Array<AsyncGenerator<string, void>> = [];
    const responses: Array<Response> = [];
    onTestFinished(async () => {
      await Promise.all(subscribers.map((frames) => frames.return(undefined)));
    });
    const control = async (index: number, kind: 'subscribe' | 'unsubscribe') => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId: `spike-connection-${String(index).padStart(8, '0')}`,
          operations: [{ kind, id: 's', topic: 'spike' }],
        }),
      });
      const { results } = await response.json<{ results: Array<{ ok: boolean }> }>();
      expect(results[0].ok, `${kind} ${index}: ${JSON.stringify(results)}`).toBe(true);
    };
    const publish = async (n: number) => {
      const response = await fetch(`${url}?n=${n}`, { method: 'PUT' });
      expect(response.status, `publish ${n}: ${output()}`).toBe(200);
    };
    for (let index = 0; index < 257; index++) {
      const connection = await fetch(
        `${url}?connectionId=spike-connection-${String(index).padStart(8, '0')}`,
      );
      expect(connection.status, output()).toBe(200);
      responses.push(connection);
      const frames = readEvents(connection.body!);
      expect((await frames.next()).value).toContain('event: ready');
      subscribers.push(frames);
    }
    for (let index = 0; index < 256; index++) {
      await control(index, 'subscribe');
    }
    await publish(1);
    await control(256, 'subscribe');
    await publish(2);
    expect(await nextMatching(subscribers[256], '"n":2')).toBe(true);
    await control(256, 'unsubscribe');
    await publish(3);
    for (let index = 0; index < 256; index++) {
      await control(index, 'unsubscribe');
    }
    await publish(4);
    expect(responses).toHaveLength(257);
  }, 180_000);

  // The live client against the built Worker, with topics that hold one subscription each.
  it('swaps two subscriptions between full topics, and an old handle removes a waiting replacement', async () => {
    const url = new URL(`${base}/api/swap`);
    const sent = new Map<string, Array<{ kind: string; id: string; topic?: string }>>();
    // Holds the second connection's first unsubscribe until the test lets it go.
    let releaseUnsubscribe!: () => void;
    const unsubscribeReleased = new Promise<void>((resolve) => {
      releaseUnsubscribe = resolve;
    });
    const open = (name: string) => {
      sent.set(name, []);
      const client = connectLiveStream(url, {
        eventSource: FetchEventSource,
        retryDelay: 50,
        releaseHiddenAfter: false,
        fetch: async (input, init) => {
          const operations: Array<{ kind: string; id: string; topic?: string }> = JSON.parse(
            String(init?.body),
          ).operations;
          sent.get(name)!.push(...operations);
          if (
            name === 'second' &&
            operations.some((operation) => operation.kind === 'unsubscribe')
          ) {
            await unsubscribeReleased;
          }
          return await fetch(input, init);
        },
      });
      onTestFinished(() => client.close());
      return client;
    };
    const received: Array<string> = [];
    const onEvent = (event: { subscriptionId: string; data: unknown }) =>
      received.push(`${event.subscriptionId}:${(event.data as { n: number }).n}`);

    const first = open('first');
    await first.subscribe({ id: 'one', topic: 'x' });
    await first.subscribe({ id: 'two', topic: 'y' });
    const [, unsubscribeTwo] = await within(
      Promise.all([
        first.subscribe({ id: 'one', topic: 'y', onEvent }),
        first.subscribe({ id: 'two', topic: 'x', onEvent }),
      ]),
      'the swap',
    );
    await fetch(`${url}?topic=x&n=1`, { method: 'PUT' });
    await fetch(`${url}?topic=y&n=2`, { method: 'PUT' });
    await vi.waitFor(() => expect([...received].sort()).toEqual(['one:2', 'two:1']));

    // x is full, so the replacement waits to retry, and the handle it replaces removes it. The
    // client releases b's old subscription on z for the retry, and that unsubscribe is still out
    // when the old handle removes the replacement.
    const second = open('second');
    const unsubscribeOld = await second.subscribe({ id: 'b', topic: 'z' });
    // Every status it reported: 'retrying' lasts until the retry timer, at most 50 ms.
    const statuses: Array<LiveSubscriptionStatus['state']> = [];
    const replacement = second.subscribe({
      id: 'b',
      topic: 'x',
      onStatus: (next) => statuses.push(next.state),
    });
    // unsubscribeOld() rejects it at once, so listen before the removal waits on the server.
    const rejected = expect(replacement).rejects.toThrow('unsubscribed before it was placed');
    await vi.waitFor(() => expect(statuses).toContain('retrying'));
    const removed = unsubscribeOld();
    releaseUnsubscribe();
    await within(removed, 'unsubscribing the old handle');
    await rejected;
    const before = sent.get('second')!.length;
    await unsubscribeTwo();
    await new Promise((resolve) => {
      setTimeout(resolve, 500);
    });
    expect(sent.get('second')!.slice(before)).toEqual([]);
    await within(first.subscribe({ id: 'three', topic: 'z' }), 'subscribing to the freed topic');
  }, 30_000);

  const unavailable = 'live: checking this topic failed with status 503.';
  describe.each([
    ['defineLiveStream()', 'POST'],
    ['forwardLiveStream()', 'PUT'],
  ])('%s', (_name, method) => {
    it.each([
      ['getResponse() returns an object', ['json'], 'INTERNAL_ERROR', 'live: internal error.'],
      ['getResponse() throws', ['broken'], 'INTERNAL_ERROR', 'live: internal error.'],
      ['an HTTPException is returned', ['returned'], 'INTERNAL_ERROR', 'live: internal error.'],
      ['false is returned', ['false'], 'INTERNAL_ERROR', 'live: internal error.'],
      // The text is gone, so the client gets the default message.
      ['the response was read', ['read'], 'FORBIDDEN', 'Forbidden'],
      ['two share a 403', ['shared-403:a', 'shared-403:b'], 'FORBIDDEN', 'Ask an editor'],
      ['two share a 503', ['shared-503:a', 'shared-503:b'], 'INTERNAL_ERROR', unavailable],
    ])('subscribes only to the healthy topic when %s', async (_case, topics, code, message) => {
      const url = `${base}/api/decided`;
      const connectionId = `connection-${crypto.randomUUID()}`;
      const connection = await fetch(`${url}?connectionId=${connectionId}`);
      onTestFinished(() => connection.body!.cancel());
      const response = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId,
          operations: [...topics, 'open'].map((topic) => ({ kind: 'subscribe', id: topic, topic })),
        }),
      });
      expect(await response.json()).toMatchObject({
        accepted: true,
        results: [
          ...topics.map((id) => ({ ok: false, id, error: { code, message } })),
          { ok: true, id: 'open' },
        ],
      });
    });
  });

  it.each([
    ['defineLiveStream()', 'POST', [403, 503]],
    ['defineLiveStream()', 'POST', [503, 403]],
    ['forwardLiveStream()', 'PUT', [403, 503]],
    ['forwardLiveStream()', 'PUT', [503, 403]],
  ])(
    'keeps the status of each exception around one response in %s %s: %j',
    async (_name, method, statuses) => {
      const response = await fetch(`${base}/api/decided`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          connectionId: `connection-${crypto.randomUUID()}`,
          operations: statuses.map((status) => ({
            kind: 'subscribe',
            id: String(status),
            topic: `wraps-${status}`,
          })),
        }),
      });
      expect(await response.json()).toMatchObject({
        results: statuses.map((status) => ({
          id: String(status),
          error:
            status === 403
              ? { code: 'FORBIDDEN', message: 'Ask an editor' }
              : { code: 'INTERNAL_ERROR', message: unavailable },
        })),
      });
    },
  );

  it('subscribes to a topic while the checks of more topics than two requests hold fail', async () => {
    const url = new URL(`${base}/api/crowded`);
    const requests: Array<Array<string>> = [];
    const client = connectLiveStream(url, {
      eventSource: FetchEventSource,
      // Shorter than a failing request, so a retry is due before the next request goes out.
      retryDelay: 1,
      releaseHiddenAfter: false,
      fetch: async (input, init) => {
        const { operations } = JSON.parse(String(init?.body)) as {
          operations: Array<{ topic: string }>;
        };
        requests.push(operations.map(({ topic }) => topic));
        return await fetch(input, init);
      },
    });
    onTestFinished(() => client.close());
    for (const id of ['down:0', 'down:1', 'down:2', 'down:3', 'down:4', 'down:5']) {
      client.subscribe({ id, topic: id }).catch(() => {});
    }
    await within(client.subscribe({ id: 'open', topic: 'open' }), 'the healthy topic');
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(6), 10_000);
    const failing = [
      ['down:0', 'down:1'],
      ['down:2', 'down:3'],
      ['down:4', 'down:5'],
    ];
    expect(requests.slice(0, 7)).toEqual([
      ...failing,
      // Left out of the third request, so they have their turn first.
      failing[0],
      ['open'],
      failing[1],
      failing[2],
    ]);
  }, 30_000);

  // The server answers the first subscribe, but the answer is held and its signal ignored, like a
  // stalled proxy. Once the stream drops, that answer must not hold back restoring on the next one.
  it('retries topics whose check failed until it passes, without disturbing another topic', async () => {
    const url = new URL(`${base}/api/checked`);
    await fetch(`${url}?up=false`, { method: 'PUT' });
    let streams = 0;
    const client = connectLiveStream(url, {
      eventSource: class extends FetchEventSource {
        constructor(source: string) {
          super(source);
          streams += 1;
        }
      },
      retryDelay: 50,
      releaseHiddenAfter: false,
      fetch,
    });
    onTestFinished(() => client.close());
    const statuses: Record<string, Array<LiveSubscriptionStatus>> = {};
    const subscribe = (topic: string) => {
      const seen: Array<LiveSubscriptionStatus> = (statuses[topic] = []);
      return client.subscribe({ id: topic, topic, onStatus: (status) => seen.push(status) });
    };
    const failing = Promise.all([subscribe('unavailable'), subscribe('throws')]);
    await within(subscribe('open'), 'the topic whose check passes');
    for (const topic of ['unavailable', 'throws']) {
      expect(statuses[topic].at(-1)).toMatchObject({
        state: 'retrying',
        error: {
          code: 'INTERNAL_ERROR',
          message:
            topic === 'throws'
              ? 'live: internal error.'
              : 'live: checking this topic failed with status 503.',
        },
      });
    }

    await fetch(`${url}?up=true`, { method: 'PUT' });
    await within(failing, 'the topics whose check failed');
    expect(statuses.unavailable.at(-1)).toEqual({ state: 'live', missed: false });
    expect(statuses.open.map(({ state }) => state)).toEqual(['connecting', 'live']);
    expect(streams).toBe(1);
  }, 30_000);

  it('brings a live topic back, and says it missed events, when its check fails on a reconnect', async () => {
    const url = new URL(`${base}/api/checked`);
    const put = (query: string) => fetch(`${url}?${query}`, { method: 'PUT' });
    await put('up=true');
    const sources: Array<FetchEventSource> = [];
    const client = connectLiveStream(url, {
      eventSource: class extends FetchEventSource {
        constructor(source: string) {
          super(source);
          sources.push(this);
        }
      },
      retryDelay: 50,
      releaseHiddenAfter: false,
      fetch,
    });
    onTestFinished(() => client.close());
    const statuses: Array<LiveSubscriptionStatus> = [];
    const received: Array<unknown> = [];
    await within(
      client.subscribe({
        id: 'card',
        topic: 'unavailable',
        onEvent: (event) => received.push(event.data),
        onStatus: (status) => statuses.push(status),
      }),
      'the first subscribe',
    );
    await put('n=1');
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }]));

    await put('up=false');
    sources[0].dispatchEvent(new Event('error'));
    await vi.waitFor(
      () =>
        expect(statuses.at(-1)).toMatchObject({
          state: 'retrying',
          error: { code: 'INTERNAL_ERROR' },
        }),
      5000,
    );
    await put('n=2');
    await put('up=true');
    // The page reads again, as after any reconnect that missed something.
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual({ state: 'live', missed: true }), 5000);
    await put('n=3');
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }, { n: 3 }]));
    expect(statuses.some(({ state }) => state === 'refused')).toBe(false);
    expect(sources).toHaveLength(2);
  }, 30_000);

  it('restores a topic, and takes a new one, while the checks of ten others time out', async () => {
    const url = new URL(`${base}/api/checked`);
    await fetch(`${url}?up=true`, { method: 'PUT' });
    const sources: Array<FetchEventSource> = [];
    const requests: Array<string> = [];
    const client = connectLiveStream(url, {
      eventSource: class extends FetchEventSource {
        constructor(source: string) {
          super(source);
          sources.push(this);
        }
      },
      retryDelay: 50,
      releaseHiddenAfter: false,
      fetch: async (input, init) => {
        requests.push(String(init?.body));
        return await fetch(input, init);
      },
    });
    onTestFinished(() => client.close());
    const last = new Map<string, LiveSubscriptionStatus>();
    const subscribe = (topic: string) =>
      client.subscribe({ id: topic, topic, onStatus: (status) => last.set(topic, status) });
    const hanging = Array.from({ length: 10 }, (_, index) => `hangs:${index}`);
    await within(Promise.all([...hanging, 'open'].map(subscribe)), 'the first subscribes');

    await fetch(`${url}?up=false`, { method: 'PUT' });
    sources[0].dispatchEvent(new Event('error'));
    expect(last.get('open')?.state).not.toBe('live');
    // The first request on the new stream has every topic. The slow checks run at the same time, so
    // it takes as long as one of them. This counts instead of timing, for a busy machine.
    const restore = requests.length;
    await vi.waitFor(() => expect(last.get('open')?.state).toBe('live'), 20_000);
    expect(requests[restore]).toContain('"open"');
    expect(await (await fetch(`${url}?up=false`, { method: 'PUT' })).text()).toBe('10');
    // A new topic waits for the request that's out, if any, and goes in the next one.
    const before = requests.length;
    await within(subscribe('open:new'), 'a new topic', 20_000);
    expect(requests.findIndex((body) => body.includes('"open:new"'))).toBe(before);
    expect(requests.filter((body) => body.includes('"open:new"'))).toHaveLength(1);
    expect(hanging.map((topic) => last.get(topic)?.state)).not.toContain('live');
    expect(sources).toHaveLength(2);
  }, 60_000);

  it('restores on a new stream without waiting for an answer the dropped stream still owes', async () => {
    const url = new URL(`${base}/api/swap`);
    const sources: Array<FetchEventSource> = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedServer!: () => void;
    const answered = new Promise<void>((resolve) => {
      reachedServer = resolve;
    });
    const signals: Array<AbortSignal | null | undefined> = [];
    const client = connectLiveStream(url, {
      eventSource: class extends FetchEventSource {
        constructor(source: string) {
          super(source);
          sources.push(this);
        }
      },
      retryDelay: 50,
      releaseHiddenAfter: false,
      fetch: async (input, init) => {
        signals.push(init?.signal);
        if (signals.length > 1) {
          return await fetch(input, init);
        }
        const response = await fetch(input, { ...init, signal: null });
        reachedServer();
        await held;
        return response;
      },
    });
    onTestFinished(() => {
      release();
      client.close();
    });
    const received: Array<unknown> = [];
    const subscribed = client.subscribe({
      id: 'held',
      topic: 'held',
      onEvent: (event) => received.push(event.data),
    });

    await within(answered, 'the first subscribe');
    sources[0].dispatchEvent(new Event('error'));
    await within(subscribed, 'restoring on the new stream');
    expect(sources).toHaveLength(2);
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    await fetch(`${url}?topic=held&n=1`, { method: 'PUT' });
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }]));
  }, 30_000);

  // The first subscribe waits in a slow onSubscribe hook. The client replaces it, the stream drops,
  // and the replacement is placed on the new stream before the first request reaches the
  // connection. That request was for the dropped stream, so it must not replace the new one.
  it('ignores a subscribe for a dropped stream that finishes after its replacement', async () => {
    const url = new URL(`${base}/api/slow`);
    const sources: Array<FetchEventSource> = [];
    const order: Array<string> = [];
    let answered!: (body: unknown) => void;
    const firstAnswer = new Promise<unknown>((resolve) => {
      answered = resolve;
    });
    let calls = 0;
    const client = connectLiveStream(url, {
      eventSource: class extends FetchEventSource {
        constructor(source: string) {
          super(source);
          sources.push(this);
        }
      },
      retryDelay: 50,
      releaseHiddenAfter: false,
      fetch: async (input, init) => {
        calls += 1;
        if (calls > 1) {
          return await fetch(input, init);
        }
        // It reaches the server even though the client gives up on it.
        const response = await fetch(input, { ...init, signal: null });
        order.push('original');
        answered(await response.clone().json());
        return response;
      },
    });
    onTestFinished(() => client.close());
    const received: Array<unknown> = [];
    const original = client
      .subscribe({ id: 'card', topic: 'slow' })
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(calls).toBe(1));
    const replacement = client.subscribe({
      id: 'card',
      topic: 'fast',
      onEvent: (event) => received.push(event.data),
    });

    sources[0].dispatchEvent(new Event('error'));
    await within(replacement, 'placing the replacement');
    order.push('replacement');
    const answer = await within(firstAnswer, 'the original request');
    expect(order).toEqual(['replacement', 'original']);
    await fetch(`${url}?topic=fast&n=1`, { method: 'PUT' });
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }]));
    // The server refused it as a request for a stream that has closed.
    expect(answer).toMatchObject({ accepted: false, error: { code: 'CONNECTION_CLOSED' } });
    expect(await original).toMatchObject({ code: 'CONNECTION_CLOSED' });
  }, 30_000);

  // Without a generation the server can't tell the first subscribe is for the dropped stream, so
  // the client must wait for it before placing the replacement on the new stream.
  it.each([
    {
      name: 'a ready event that comes after the fallback',
      ready: (event: MessageEvent, first: boolean, dispatch: (event: Event) => void) => {
        setTimeout(() => dispatch(event), first ? 2000 : 0);
      },
    },
    {
      name: 'an older Worker',
      // A Worker from before generations sends `ready` without one.
      ready: (event: MessageEvent, _first: boolean, dispatch: (event: Event) => void) => {
        const { generation: _, ...data } = JSON.parse(String(event.data));
        dispatch(new MessageEvent('ready', { data: JSON.stringify(data) }));
      },
    },
  ])(
    'waits for a subscribe without a generation that finishes last, with $name',
    async ({ ready }) => {
      const url = new URL(`${base}/api/slow`);
      const sources: Array<FetchEventSource> = [];
      const order: Array<string> = [];
      let answered!: () => void;
      const firstAnswer = new Promise<void>((resolve) => {
        answered = resolve;
      });
      let calls = 0;
      const client = connectLiveStream(url, {
        eventSource: class extends FetchEventSource {
          constructor(source: string) {
            super(source);
            sources.push(this);
          }

          override dispatchEvent(event: Event): boolean {
            if (event.type !== 'ready') {
              return super.dispatchEvent(event);
            }
            ready(event as MessageEvent, this === sources[0], (next) => super.dispatchEvent(next));
            return true;
          }
        },
        retryDelay: 50,
        releaseHiddenAfter: false,
        fetch: async (input, init) => {
          calls += 1;
          if (calls > 1) {
            return await fetch(input, init);
          }
          // It reaches the server even if the client aborts it.
          const response = await fetch(input, { ...init, signal: null });
          order.push('original');
          answered();
          return response;
        },
      });
      onTestFinished(() => client.close());
      const received: Array<unknown> = [];
      const original = client
        .subscribe({ id: 'card', topic: 'slow' })
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5000 });
      const replacement = client.subscribe({
        id: 'card',
        topic: 'fast',
        onEvent: (event) => received.push(event.data),
      });

      sources[0].dispatchEvent(new Event('error'));
      await within(replacement, 'placing the replacement');
      order.push('replacement');
      await within(firstAnswer, 'the original request');
      await fetch(`${url}?topic=fast&n=1`, { method: 'PUT' });
      await vi.waitFor(() => expect(received).toEqual([{ n: 1 }]));
      expect(order).toEqual(['original', 'replacement']);
      expect(await original).toMatchObject({ code: 'CONNECTION_CLOSED' });
    },
    30_000,
  );
});

/** Rejects with `label` if the promise takes longer than `limit` milliseconds. */
async function within<Value>(promise: Promise<Value>, label: string, limit = 5000): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} took over ${limit} ms`)), limit);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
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
      // Closed, or the server went away: both end the stream below.
    }
    if (!this.controller.signal.aborted) {
      this.dispatchEvent(new Event('error'));
    }
  }
}

/** Reads frames until one contains `text`, or gives up after a few seconds. */
async function nextMatching(frames: AsyncGenerator<string, void>, text: string): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const next = await Promise.race([
      frames.next(),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), Math.max(1, deadline - Date.now()));
      }),
    ]);
    if (!next || next.done) {
      return false;
    }
    if (next.value.includes(text)) {
      return true;
    }
  }
  return false;
}

/** Yields event frames, skipping the connected and keep-alive comments. */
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
