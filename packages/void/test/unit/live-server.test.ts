import { HTTPException } from 'hono/http-exception';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import type { CloudContext } from '../../src/runtime/handler/index.ts';
import { UsageLimit } from '../../src/runtime/limits/index.ts';
import { __setLiveDev, defineLiveStream, forwardLiveStream } from '../../src/runtime/live/index.ts';
import type { LiveControlOperationResult, LiveLimits } from '../../src/runtime/live/index.ts';
import { createLiveDurableObject } from '../../src/runtime/live/server.ts';

const CURSOR = expect.stringMatching(/^[\w-]+:\d+$/);

const LIMITS: LiveLimits = {
  maxSubscriptionsPerConnection: 256,
  maxSubscriptionsPerTopic: 64,
  maxOperationsPerControlRequest: 100,
  maxQueuedEventsPerConnection: 100,
  maxEncodedEventSize: 64 * 1024,
  deliveryAttemptTimeoutMs: 1500,
};

describe('live Durable Object runtime', () => {
  // A Vite plugin or test runner evaluating a module again defines the same stream again.
  it('replaces a stream defined again outside a built Worker', () => {
    const id = `redefined-${crypto.randomUUID()}`;
    defineLiveStream({ id, allowAnonymousControl: true });
    expect(() => defineLiveStream({ id, allowAnonymousControl: true })).not.toThrow();
  });

  it('rejects a repeated stream id once the built Worker entry checks', async () => {
    vi.resetModules();
    const live = await import('../../src/runtime/live/index.ts');
    live.defineLiveStream({ id: 'before', allowAnonymousControl: true });
    live.defineLiveStream({ id: 'before', allowAnonymousControl: true });
    expect(() => live.__checkLiveStreamIds()).toThrow(
      'live: stream id "before" is defined twice in this Worker.',
    );

    vi.resetModules();
    const fresh = await import('../../src/runtime/live/index.ts');
    fresh.defineLiveStream({ id: 'once', allowAnonymousControl: true });
    fresh.__checkLiveStreamIds();
    expect(() => fresh.defineLiveStream({ id: 'once', allowAnonymousControl: true })).toThrow(
      'live: stream id "once" is defined twice in this Worker.',
    );
    expect(() =>
      fresh.defineLiveStream({ id: 'other', allowAnonymousControl: true }),
    ).not.toThrow();
  });

  it('rejects invalid live limits', () => {
    const id = `limits-${crypto.randomUUID()}`;

    expect(() =>
      defineLiveStream({
        id,
        allowAnonymousControl: true,
        limits: { maxQueuedEventsPerConnection: Number.NaN },
      }),
    ).toThrow('limits.maxQueuedEventsPerConnection must be a positive finite integer');
    expect(() =>
      defineLiveStream({
        id,
        allowAnonymousControl: true,
        limits: { maxSubscriptionsPerTopic: 16_385 },
      }),
    ).toThrow('limits.maxSubscriptionsPerTopic must be at most 16384');
  });

  it('tells each stream its generation and the most operations a control request may carry', async () => {
    const harness = createHarness();
    const stream = defineLiveStream({
      id: `ready-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      limits: { maxOperationsPerControlRequest: 10 },
    });
    const response = await stream.connect(
      liveContext(harness.env, 'https://void.live/live?connectionId=connection-ready-1'),
    );
    const reader = response.body!.getReader();

    expect(await readConnected(reader)).toEqual({
      maxOperationsPerControlRequest: 10,
      generation: 1,
    });
    await reader.cancel();
  });

  it('returns per-operation errors for invalid control operations', async () => {
    const harness = createHarness();
    const stream = defineLiveStream({
      id: `control-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
    });
    const connectionId = 'connection-control-1';
    const connectResponse = await stream.connect(
      liveContext(harness.env, `https://void.live/live?connectionId=${connectionId}`),
    );
    const reader = connectResponse.body!.getReader();
    await readConnected(reader);

    const controlResponse = await stream.control(
      liveContext(harness.env, 'https://void.live/live', {
        connectionId,
        operations: [
          { kind: 'subscribe', id: 'valid-card', topic: 'post:12' },
          { kind: 'subscribe', id: 'bad-topic', topic: '' },
          { kind: 'unsubscribe', id: 'bad\nid' },
        ],
      }),
    );
    const body = await controlResponse.json();

    expect(controlResponse.ok).toBe(true);
    expect(body).toMatchObject({
      accepted: true,
      results: [
        { ok: true, kind: 'subscribe', id: 'valid-card', topic: 'post:12' },
        { ok: false, kind: 'subscribe', id: 'bad-topic', error: { code: 'INVALID_TOPIC' } },
        { ok: false, kind: 'unsubscribe', error: { code: 'INVALID_SUBSCRIPTION_ID' } },
      ],
    });
    await reader.cancel();
  });

  it('relays the topics that match a relay pattern, and only those', async () => {
    const relayed = new Map<string, unknown>();
    const harness = createHarness({
      fetch(name, request) {
        if (!name.includes(':topic:') || new URL(request.url).pathname !== '/register') {
          return undefined;
        }
        return request.json<{ topic: string; relay?: unknown }>().then((body) => {
          relayed.set(body.topic, body.relay ?? null);
          return Response.json({ ok: true, part: 0, count: 1, cursor: 'test:0' });
        });
      },
    });
    const stream = defineLiveStream({
      id: `relay-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      relay: { dashboard: { path: '/live', topics: ['presence', 'changed:*:count', 'Person:*'] } },
    });
    const connectionId = 'connection-relay-1';
    const reader = (
      await stream.connect(
        liveContext(harness.env, `https://void.live/live?connectionId=${connectionId}`),
      )
    ).body!.getReader();
    await readConnected(reader);
    const topics = [
      'dashboard:presence',
      'dashboard:changed:a:count',
      'dashboard:changed:a:b:count',
      'dashboard:Person:1',
      'dashboard:Person:org:1',
      'dashboard:Person',
      'dashboard:presence:extra',
      'inbox:presence',
      'presence',
    ];
    await stream.control(
      liveContext(harness.env, 'https://void.live/live', {
        connectionId,
        operations: topics.map((topic, index) => ({ kind: 'subscribe', id: `s${index}`, topic })),
      }),
    );
    const via = (topic: string) => ({ app: 'dashboard', path: '/live', topic });
    expect(Object.fromEntries(relayed)).toEqual({
      'dashboard:presence': via('presence'),
      'dashboard:changed:a:count': via('changed:a:count'),
      'dashboard:changed:a:b:count': null,
      'dashboard:Person:1': via('Person:1'),
      'dashboard:Person:org:1': via('Person:org:1'),
      'dashboard:Person': null,
      'dashboard:presence:extra': null,
      'inbox:presence': null,
      presence: null,
    });
    await reader.cancel();
  });

  it('rejects a relay pattern with a partial wildcard or an empty segment', () => {
    const define =
      (topics: Array<string>, path = '/live') =>
      () =>
        defineLiveStream({
          id: `relay-invalid-${crypto.randomUUID()}`,
          relay: { dashboard: { path, topics } },
        });
    expect(define(['Person*'])).toThrow(
      'live: relay.dashboard.topics has "Person*". Each segment between colons is a name or a whole "*".',
    );
    expect(define(['Person::1'])).toThrow('Each segment between colons is a name or a whole "*"');
    expect(define(['presence'], 'live')).toThrow(
      'live: relay.dashboard.path must be a route path starting with "/".',
    );
  });

  it('prunes stale topic rows before enforcing the topic cap', async () => {
    const harness = createHarness();
    const topic = harness.stub('live:app:topic:topic-key');
    const limits = { ...LIMITS, maxSubscriptionsPerTopic: 1 };

    const stale = await register(topic, {
      connectionId: 'stale-connection-0001',
      subscriptionId: 'comments',
      limits,
    });
    expect(stale.ok).toBe(true);

    const current = await register(topic, {
      connectionId: 'current-connection-001',
      subscriptionId: 'comments',
      limits,
    });
    expect(current.ok).toBe(true);
  });

  it('bounds publish delivery attempts', async () => {
    const LiveDurableObject = createLiveDurableObject();
    const state = createState();
    const env = {
      VOID_LIVE: {
        idFromName(name: string) {
          return name as unknown as DurableObjectId;
        },
        get() {
          return {
            fetch() {
              return new Promise<Response>(() => {});
            },
          } as unknown as DurableObjectStub;
        },
      } as unknown as DurableObjectNamespace,
    };
    const topic = new LiveDurableObject(state, env);
    const limits = { ...LIMITS, deliveryAttemptTimeoutMs: 10 };

    await register(topic, {
      connectionId: 'slow-connection-0001',
      subscriptionId: 'comments',
      limits,
    });

    const startedAt = Date.now();
    const response = await topic.fetch(
      jsonRequest('/publish', {
        streamId: 'app',
        topic: 'post:12',
        topicKey: 'topic-key',
        data: { body: 'hello' },
        limits,
      }),
    );

    expect(response.ok).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it.each([
    ['/deliver', 'timeout'],
    ['/deliver', 'error'],
    ['/deliver', '503'],
    ['/check', 'timeout'],
    ['/check', 'error'],
    ['/check', '503'],
  ])('keeps subscriptions after a transient %s %s', async (path, failure) => {
    let failing = false;
    const harness = createHarness({
      fetch(_name, request) {
        if (failing && new URL(request.url).pathname === path) {
          if (failure === 'timeout') {
            return new Promise<Response>(() => {});
          }
          if (failure === 'error') {
            return Promise.reject(new Error('temporarily unavailable'));
          }
          return Promise.resolve(new Response('unavailable', { status: 503 }));
        }
      },
    });
    const { reader } = await connectAndSubscribe(harness, 'connection-transient-0001', [
      { kind: 'subscribe', id: 'card', topic: 'post:12' },
    ]);
    try {
      const topicName = `live:app:topic:${await topicDigest('app', 'post:12')}`;
      failing = true;
      vi.useFakeTimers();
      const operation =
        path === '/check'
          ? harness.alarm(topicName)
          : harness.stub(topicName).fetch(
              jsonRequest('/publish', {
                streamId: 'app',
                topic: 'post:12',
                topicKey: await topicDigest('app', 'post:12'),
                data: 'missed',
                limits: LIMITS,
              }),
            );
      await vi.advanceTimersByTimeAsync(1501);
      await operation;
      vi.useRealTimers();
      expect(await harness.subscriberCount(topicName)).toBe(1);
      failing = false;
      await harness.publish('app', 'post:12', { title: 'Recovered' });
      expect(parseData(await readFrame(reader))).toMatchObject({ data: { title: 'Recovered' } });
    } finally {
      vi.useRealTimers();
      await reader.cancel();
    }
  });

  it('fans out publish deliveries six at a time and prunes missing connections', async () => {
    const pending: Array<(response: Response) => void> = [];
    let calls = 0;
    const harness = createHarness({
      fetch(_name, request) {
        if (new URL(request.url).pathname === '/deliver') {
          calls++;
          return new Promise<Response>((resolve) => {
            pending.push(resolve);
          });
        }
      },
    });
    const topic = harness.stub('live:app:topic:topic-key');
    await registerSubscribers(topic, 7);

    const publish = topic.fetch(
      jsonRequest('/publish', {
        streamId: 'app',
        topic: 'post:12',
        topicKey: 'topic-key',
        data: { body: 'hello' },
        limits: LIMITS,
      }),
    );

    await vi.waitFor(() => expect(calls).toBe(6));
    expect(pending).toHaveLength(6);
    for (const resolve of pending.slice(0, 6)) {
      resolve(new Response('connection missing', { status: 410 }));
    }
    await vi.waitFor(() => expect(calls).toBe(7));
    pending[6](new Response('connection missing', { status: 410 }));

    expect((await publish).ok).toBe(true);
    expect(await harness.subscriberCount('live:app:topic:topic-key')).toBe(0);
  });

  it('cancels a delivery attempt that runs out of time', async () => {
    const signals: Array<AbortSignal> = [];
    const harness = createHarness({
      fetch(_name, request) {
        if (new URL(request.url).pathname === '/deliver') {
          signals.push(request.signal);
          return new Promise<Response>(() => {});
        }
      },
    });
    const topic = harness.stub('live:app:topic:topic-key');
    await registerSubscribers(topic, 1);

    const response = await topic.fetch(
      jsonRequest('/publish', {
        streamId: 'app',
        topic: 'post:12',
        topicKey: 'topic-key',
        data: { body: 'hello' },
        limits: { ...LIMITS, deliveryAttemptTimeoutMs: 10 },
      }),
    );

    expect(response.ok).toBe(true);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
  });

  it('starts the next delivery as soon as one finishes, without waiting for a slow one', async () => {
    let releaseSlow!: (response: Response) => void;
    const started: Array<string> = [];
    const harness = createHarness({
      fetch(name, request) {
        if (new URL(request.url).pathname === '/deliver') {
          started.push(name);
          if (name === 'live:app:connection:connection-0') {
            return new Promise<Response>((resolve) => {
              releaseSlow = resolve;
            });
          }
          return Promise.resolve(Response.json({ delivered: 1, stale: [] }));
        }
      },
    });
    const topic = harness.stub('live:app:topic:topic-key');
    await registerSubscribers(topic, 7);

    const publish = topic.fetch(
      jsonRequest('/publish', {
        streamId: 'app',
        topic: 'post:12',
        topicKey: 'topic-key',
        data: { body: 'hello' },
        limits: LIMITS,
      }),
    );

    // The seventh connection is sent to while the first is still being delivered.
    await vi.waitFor(() => expect(started).toHaveLength(7), { timeout: 500 });
    releaseSlow(Response.json({ delivered: 1, stale: [] }));
    expect((await publish).ok).toBe(true);
  });

  it('propagates delivery 413 without starting another fanout batch', async () => {
    let calls = 0;
    const harness = createHarness({
      fetch(_name, request) {
        if (new URL(request.url).pathname === '/deliver') {
          calls++;
          return Promise.resolve(
            calls === 1
              ? new Response('event too large', { status: 413 })
              : Response.json({ delivered: 1, stale: [] }),
          );
        }
      },
    });
    const topic = harness.stub('live:app:topic:topic-key');
    await registerSubscribers(topic, 7);

    const response = await topic.fetch(
      jsonRequest('/publish', {
        streamId: 'app',
        topic: 'post:12',
        topicKey: 'topic-key',
        data: { body: 'hello' },
        limits: LIMITS,
      }),
    );

    expect(response.status).toBe(413);
    expect(await response.text()).toBe('event too large');
    expect(calls).toBe(6);
  });

  it('checks stale subscribers six connections at a time during alarm pruning', async () => {
    const pending: Array<(response: Response) => void> = [];
    let calls = 0;
    const harness = createHarness({
      fetch(_name, request) {
        if (new URL(request.url).pathname === '/check') {
          calls++;
          return new Promise<Response>((resolve) => {
            pending.push(resolve);
          });
        }
      },
    });
    const topicName = 'live:app:topic:topic-key';
    const topic = harness.stub(topicName);
    await registerSubscribers(topic, 7);

    const prune = harness.alarm(topicName);
    await vi.waitFor(() => expect(calls).toBe(6));
    expect(pending).toHaveLength(6);
    for (const resolve of pending.slice(0, 6)) {
      resolve(Response.json({ stale: [0] }));
    }
    await vi.waitFor(() => expect(calls).toBe(7));
    pending[6](Response.json({ stale: [0] }));

    await prune;
    expect(await harness.subscriberCount(topicName)).toBe(0);
  });

  it('serializes publishes for one topic so slow stale connections cannot reorder events', async () => {
    let slowCalls = 0;
    let resolveSlowFirst: ((response: Response) => void) | undefined;
    let markSlowFirstStarted: (() => void) | undefined;
    const slowFirstStarted = new Promise<void>((resolve) => {
      markSlowFirstStarted = resolve;
    });
    const harness = createHarness({
      fetch(name, request) {
        if (
          name === 'live:app:connection:slow-connection-0001' &&
          new URL(request.url).pathname === '/deliver'
        ) {
          slowCalls++;
          if (slowCalls === 1) {
            return new Promise<Response>((resolve) => {
              markSlowFirstStarted!();
              resolveSlowFirst = resolve;
            });
          }
          return Promise.resolve(new Response('connection missing', { status: 410 }));
        }
      },
    });
    const topicKey = await topicDigest('app', 'post:12');
    const topic = harness.stub(`live:app:topic:${topicKey}`);
    await register(topic, {
      topicKey,
      connectionId: 'slow-connection-0001',
      subscriptionId: 'slow-card',
    });

    const { reader } = await connectAndSubscribe(harness, 'connection-order-001', [
      { kind: 'subscribe', id: 'post-card', topic: 'post:12' },
    ]);

    const firstPublish = harness.publish('app', 'post:12', { seq: 1 });
    await slowFirstStarted;
    const secondPublish = harness.publish('app', 'post:12', { seq: 2 });
    await Promise.resolve();
    await Promise.resolve();
    resolveSlowFirst!(new Response('connection missing', { status: 410 }));

    expect(parseData(await readFrame(reader))).toMatchObject({ data: { seq: 1 } });
    expect(parseData(await readFrame(reader))).toMatchObject({ data: { seq: 2 } });
    await Promise.all([firstPublish, secondPublish]);
    await reader.cancel();
  });

  it('rejects oversized live events instead of reporting successful publish', async () => {
    const harness = createHarness();
    const { reader } = await connectAndSubscribe(harness, 'connection-large-001', [
      { kind: 'subscribe', id: 'post-card', topic: 'post:12' },
    ]);

    const publishResponse = await harness.publish(
      'app',
      'post:12',
      { body: 'x'.repeat(200) },
      { ...LIMITS, maxEncodedEventSize: 80 },
    );
    const body = await publishResponse.json();

    expect(publishResponse.status).toBe(413);
    expect(body).toMatchObject({
      accepted: false,
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });
    await reader.cancel();
  });

  it('keeps replacement successful when old topic unregister fails', async () => {
    const oldTopicKey = await topicDigest('app', 'post:12');
    const harness = createHarness({
      fetch(name, request) {
        if (
          name === `live:app:topic:${oldTopicKey}` &&
          new URL(request.url).pathname === '/unregister'
        ) {
          return Promise.reject(new Error('temporary unregister failure'));
        }
      },
    });
    const { connection, message, reader } = await connectAndSubscribe(
      harness,
      'connection-replace-1',
      [{ kind: 'subscribe', id: 'post-card', topic: 'post:12' }],
    );

    const replaceResponse = await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'subscribe', id: 'post-card', topic: 'post:13' }],
      }),
    );
    await expect(replaceResponse.json()).resolves.toMatchObject({
      accepted: true,
      results: [{ ok: true, kind: 'subscribe', id: 'post-card', topic: 'post:13' }],
    });

    await harness.publish('app', 'post:13', { title: 'Replacement' });
    expect(parseData(await readFrame(reader))).toMatchObject({
      subscriptionId: 'post-card',
      topic: 'post:13',
      data: { title: 'Replacement' },
    });
    await reader.cancel();
  });

  it('reconnects when unregistering the previous connection topics fails', async () => {
    const topicKey = await topicDigest('app', 'post:12');
    const harness = createHarness({
      fetch(name, request) {
        if (
          name === `live:app:topic:${topicKey}` &&
          new URL(request.url).pathname === '/unregister'
        ) {
          return Promise.reject(new Error('topic unavailable'));
        }
      },
    });
    const {
      connection,
      message,
      reader: firstReader,
    } = await connectAndSubscribe(harness, 'connection-reconnect-1', [
      { kind: 'subscribe', id: 'post-card', topic: 'post:12' },
    ]);

    const second = await connection.fetch(jsonRequest('/connect', message));
    const reader = second.body!.getReader();
    expect(second.status).toBe(200);
    await readConnected(reader);

    await firstReader.cancel().catch(() => {});
    await reader.cancel();
  });

  it('acknowledges an unsubscribe when unregistering its topic row fails', async () => {
    const topicKey = await topicDigest('app', 'post:12');
    const harness = createHarness({
      fetch(name, request) {
        if (
          name === `live:app:topic:${topicKey}` &&
          new URL(request.url).pathname === '/unregister'
        ) {
          return Promise.reject(new Error('topic unavailable'));
        }
      },
    });
    const { connection, message, reader } = await connectAndSubscribe(
      harness,
      'connection-unsubscribe-1',
      [
        { kind: 'subscribe', id: 'post-card', topic: 'post:12' },
        { kind: 'subscribe', id: 'comments', topic: 'comment:2323' },
      ],
    );

    const response = await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [
          { kind: 'unsubscribe', id: 'post-card' },
          { kind: 'unsubscribe', id: 'comments' },
        ],
      }),
    );

    expect(await response.json()).toEqual({
      accepted: true,
      connectionId: 'connection-unsubscribe-1',
      results: [
        { ok: true, kind: 'unsubscribe', id: 'post-card' },
        { ok: true, kind: 'unsubscribe', id: 'comments' },
      ],
    });
    // The stale topic row is pruned on the next publish instead of delivering.
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}`)).toBe(1);
    await harness.publish('app', 'post:12', { title: 'Ignored' });
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}`)).toBe(0);
    await reader.cancel();
  });

  it.each([
    ['another topic', 'post:13'],
    ['the same topic', 'post:12'],
  ])(
    'stops delivering an unsubscribed row whose unregister failed after the id subscribes to %s',
    async (_case, nextTopic) => {
      const oldTopicKey = await topicDigest('app', 'post:12');
      let failUnregister = true;
      const harness = createHarness({
        fetch(name, request) {
          if (
            failUnregister &&
            name === `live:app:topic:${oldTopicKey}` &&
            new URL(request.url).pathname === '/unregister'
          ) {
            return Promise.reject(new Error('topic unavailable'));
          }
        },
      });
      const { connection, message, reader } = await connectAndSubscribe(
        harness,
        'connection-resubscribe-1',
        [{ kind: 'subscribe', id: 'post-card', topic: 'post:12' }],
      );
      await connection.fetch(
        jsonRequest('/control', {
          ...message,
          operations: [{ kind: 'unsubscribe', id: 'post-card' }],
        }),
      );
      failUnregister = false;
      await connection.fetch(
        jsonRequest('/control', {
          ...message,
          operations: [{ kind: 'subscribe', id: 'post-card', topic: nextTopic }],
        }),
      );

      await harness.publish('app', 'post:12', { title: 'one' });
      await harness.publish('app', nextTopic, { title: 'two' });

      const frames = [parseData(await readFrame(reader))];
      if (nextTopic === 'post:12') {
        frames.push(parseData(await readFrame(reader)));
      }
      expect(frames).toEqual(
        nextTopic === 'post:12'
          ? [
              {
                subscriptionId: 'post-card',
                topic: 'post:12',
                cursor: CURSOR,
                data: { title: 'one' },
              },
              {
                subscriptionId: 'post-card',
                topic: 'post:12',
                cursor: CURSOR,
                data: { title: 'two' },
              },
            ]
          : [
              {
                subscriptionId: 'post-card',
                topic: 'post:13',
                cursor: CURSOR,
                data: { title: 'two' },
              },
            ],
      );
      expect(await harness.subscriberCount(`live:app:topic:${oldTopicKey}`)).toBe(
        nextTopic === 'post:12' ? 1 : 0,
      );
      await reader.cancel();
    },
  );

  it('delivers multiple topics over one connection and unsubscribes individually', async () => {
    const harness = createHarness();
    const { connection, message, reader } = await connectAndSubscribe(
      harness,
      'connection-0000000001',
      [
        { kind: 'subscribe', id: 'post-card', topic: 'post:12' },
        { kind: 'subscribe', id: 'comments', topic: 'comment:2323' },
      ],
    );

    const postPublish = harness.publish('app', 'post:12', { title: 'Updated' });

    expect(parseData(await readFrame(reader))).toMatchObject({
      subscriptionId: 'post-card',
      topic: 'post:12',
      data: { title: 'Updated' },
    });
    await postPublish;

    const commentPublish = harness.publish('app', 'comment:2323', { count: 4 });
    expect(parseData(await readFrame(reader))).toMatchObject({
      subscriptionId: 'comments',
      topic: 'comment:2323',
      data: { count: 4 },
    });
    await commentPublish;

    await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'unsubscribe', id: 'post-card' }],
      }),
    );

    await harness.publish('app', 'post:12', { title: 'Ignored' });
    const nextCommentPublish = harness.publish('app', 'comment:2323', { count: 5 });

    expect(parseData(await readFrame(reader))).toMatchObject({
      subscriptionId: 'comments',
      topic: 'comment:2323',
      data: { count: 5 },
    });
    await nextCommentPublish;

    await reader.cancel();
  });

  it('removes previous generation topic rows when a connection reconnects', async () => {
    const harness = createHarness();
    const limits = { ...LIMITS, maxSubscriptionsPerTopic: 1 };
    const {
      connection,
      message,
      reader: firstReader,
    } = await connectAndSubscribe(
      harness,
      'connection-0000000002',
      [{ kind: 'subscribe', id: 'old-card', topic: 'post:12' }],
      limits,
    );

    const second = await connection.fetch(jsonRequest('/connect', message));
    const secondReader = second.body!.getReader();
    await readFrame(secondReader);

    const controlResponse = await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'subscribe', id: 'new-card', topic: 'post:12' }],
      }),
    );

    await expect(controlResponse.json()).resolves.toMatchObject({
      accepted: true,
      results: [{ ok: true, id: 'new-card', topic: 'post:12' }],
    });

    await firstReader.cancel().catch(() => {});
    await secondReader.cancel();
  });

  it('refuses a control request for a stream that has since reconnected', async () => {
    const harness = createHarness();
    const connectionId = 'connection-generations';
    const connection = harness.stub(`live:app:connection:${connectionId}`);
    const message = { streamId: 'app', connectionId, owner: 'user:1', limits: LIMITS };
    const first = (await connection.fetch(jsonRequest('/connect', message))).body!.getReader();
    const { generation } = (await readConnected(first)) as { generation: number };
    const second = (await connection.fetch(jsonRequest('/connect', message))).body!.getReader();
    expect(await readConnected(second)).toMatchObject({ generation: generation + 1 });
    const control = (topic: string, sentFor: number) =>
      connection.fetch(
        jsonRequest('/control', {
          ...message,
          operations: [{ kind: 'subscribe', id: 'card', topic }],
          generation: sentFor,
        }),
      );

    const stale = await control('post:12', generation);
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({
      accepted: false,
      error: { code: 'CONNECTION_CLOSED' },
    });
    expect(
      await harness.subscriberCount(`live:app:topic:${await topicDigest('app', 'post:12')}`),
    ).toBe(0);
    await expect((await control('post:13', generation + 1)).json()).resolves.toMatchObject({
      accepted: true,
      results: [{ ok: true, id: 'card', topic: 'post:13' }],
    });

    await first.cancel().catch(() => {});
    await second.cancel();
  });

  it('keeps a subscribe still placing its row from replacing what the reconnected stream holds', async () => {
    const slowTopic = `live:app:topic:${await topicDigest('app', 'post:slow')}`;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: (() => void) | undefined;
    const reached = new Promise<void>((resolve) => {
      held = resolve;
    });
    const harness = createHarness({
      fetch(name, request) {
        if (held && name === slowTopic && new URL(request.url).pathname === '/register') {
          const arrived = held;
          held = undefined;
          return harness
            .stub(name)
            .fetch(request)
            .then(async (response) => {
              arrived();
              await hold;
              return response;
            });
        }
        return undefined;
      },
    });
    const connectionId = 'connection-in-flight';
    const connection = harness.stub(`live:app:connection:${connectionId}`);
    const message = { streamId: 'app', connectionId, owner: 'user:1', limits: LIMITS };
    const control = (topic: string, id = 'card') =>
      connection.fetch(
        jsonRequest('/control', {
          ...message,
          operations: [{ kind: 'subscribe', id, topic }],
        }),
      );
    const first = (await connection.fetch(jsonRequest('/connect', message))).body!.getReader();
    await readConnected(first);

    const original = control('post:slow');
    await reached;
    // The stream reconnects while the first subscribe waits for its topic.
    const second = (await connection.fetch(jsonRequest('/connect', message))).body!.getReader();
    await readConnected(second);
    // So the replacement's revision differs from the first subscribe's.
    expect((await control('post:other', 'other')).ok).toBe(true);
    await expect((await control('post:13')).json()).resolves.toMatchObject({
      accepted: true,
      results: [{ ok: true, id: 'card', topic: 'post:13' }],
    });
    release();
    const stale = await original;

    const publish = harness.publish('app', 'post:13', { n: 1 });
    expect(parseData(await withTimeout(readFrame(second)))).toMatchObject({
      subscriptionId: 'card',
      topic: 'post:13',
      data: { n: 1 },
    });
    await publish;
    expect(stale.status).toBe(409);
    await first.cancel().catch(() => {});
    await second.cancel();
  });

  it('counts a subscription carried over from the previous stream against the limit once it subscribes again', async () => {
    const harness = createHarness();
    const limits = { ...LIMITS, maxSubscriptionsPerConnection: 2 };
    const {
      connection,
      message,
      reader: firstReader,
    } = await connectAndSubscribe(
      harness,
      'connection-limit-0001',
      [
        { kind: 'subscribe', id: 'post-card', topic: 'post:1' },
        { kind: 'subscribe', id: 'comments', topic: 'comment:1' },
      ],
      limits,
    );

    // The new stream keeps both ids, inactive, until the client subscribes them again.
    const second = await connection.fetch(jsonRequest('/connect', message));
    const secondReader = second.body!.getReader();
    await readConnected(secondReader);

    const response = await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [
          { kind: 'subscribe', id: 'profile', topic: 'user:1' },
          { kind: 'subscribe', id: 'post-card', topic: 'post:1' },
          { kind: 'subscribe', id: 'comments', topic: 'comment:1' },
        ],
      }),
    );

    await expect(response.json()).resolves.toMatchObject({
      accepted: true,
      results: [
        { ok: true, id: 'profile' },
        { ok: true, id: 'post-card' },
        { ok: false, id: 'comments', error: { code: 'SUBSCRIPTION_LIMIT' } },
      ],
    });

    await firstReader.cancel().catch(() => {});
    await secondReader.cancel();
  });

  it('holds a slot for a subscribe still registering when another control request arrives', async () => {
    const { harness, holdNextRegister, release } = await createHarnessHoldingRegister('comment:1');
    const limits = { ...LIMITS, maxSubscriptionsPerConnection: 2 };
    const { connection, message, reader } = await connectAndSubscribe(
      harness,
      'connection-limit-0002',
      [{ kind: 'subscribe', id: 'post-card', topic: 'post:1' }],
      limits,
    );

    const reached = holdNextRegister();
    const first = connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'subscribe', id: 'comments', topic: 'comment:1' }],
      }),
    );
    await reached;
    const second = await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'subscribe', id: 'profile', topic: 'user:1' }],
      }),
    );
    release();

    await expect(second.json()).resolves.toMatchObject({
      results: [{ ok: false, id: 'profile', error: { code: 'SUBSCRIPTION_LIMIT' } }],
    });
    await expect((await first).json()).resolves.toMatchObject({
      results: [{ ok: true, id: 'comments' }],
    });

    await reader.cancel();
  });

  it('holds the slot of a subscription being replaced when it is unsubscribed meanwhile', async () => {
    const { harness, holdNextRegister, release } = await createHarnessHoldingRegister('post:1');
    const limits = { ...LIMITS, maxSubscriptionsPerConnection: 2 };
    const { connection, message, reader } = await connectAndSubscribe(
      harness,
      'connection-limit-0003',
      [
        { kind: 'subscribe', id: 'post-card', topic: 'post:1' },
        { kind: 'subscribe', id: 'comments', topic: 'comment:1' },
      ],
      limits,
    );

    const reached = holdNextRegister();
    const replace = connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'subscribe', id: 'post-card', topic: 'post:1' }],
      }),
    );
    await reached;
    await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'unsubscribe', id: 'post-card' }],
      }),
    );
    const added = await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'subscribe', id: 'profile', topic: 'user:1' }],
      }),
    );
    release();

    await expect(added.json()).resolves.toMatchObject({
      results: [{ ok: false, id: 'profile', error: { code: 'SUBSCRIPTION_LIMIT' } }],
    });
    await expect((await replace).json()).resolves.toMatchObject({
      results: [{ ok: true, id: 'post-card' }],
    });

    await reader.cancel();
  });

  it('reconnects while the previous connection has an unread write', async () => {
    const harness = createHarness();
    const connectionId = 'connection-stalled-0001';
    const connection = harness.stub(`live:app:connection:${connectionId}`);
    const message = { streamId: 'app', connectionId, owner: 'user:1', limits: LIMITS };
    const first = await connection.fetch(jsonRequest('/connect', message));
    const second = await connection.fetch(jsonRequest('/connect', message));
    const reader = second.body!.getReader();
    try {
      await readConnected(reader);
      await expect(first.text()).rejects.toThrow();
    } finally {
      await reader.cancel();
    }
  });

  it('disconnects an overflowing queue without waiting for the reader', async () => {
    const harness = createHarness();
    const connectionId = 'connection-overflow-0001';
    const connection = harness.stub(`live:app:connection:${connectionId}`);
    const limits = { ...LIMITS, maxQueuedEventsPerConnection: 1 };
    const message = { streamId: 'app', connectionId, owner: 'user:1', limits };
    const response = await connection.fetch(jsonRequest('/connect', message));
    await connection.fetch(
      jsonRequest('/control', {
        ...message,
        operations: [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      }),
    );
    await harness.publish('app', 'post:12', 'first');
    await harness.publish('app', 'post:12', 'overflow');
    await expect(response.text()).rejects.toThrow();
    expect(
      (await connection.fetch(jsonRequest('/control', { ...message, operations: [] }))).status,
    ).toBe(404);
    const topicName = `live:app:topic:${await topicDigest('app', 'post:12')}`;
    expect(await harness.subscriberCount(topicName)).toBe(0);
  });

  it.each([500, 503, 599])(
    'refuses only the topic whose check answers %i, as an error the client retries',
    async (status) => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => consoleError.mockRestore());
      const harness = createHarness();
      const stream = defineLiveStream({
        id: `subscribe-unavailable-${crypto.randomUUID()}`,
        allowAnonymousControl: true,
        onSubscribe: ({ topic }) =>
          topic === 'post:12' ? new Response('secret detail', { status }) : undefined,
      });
      const url = 'https://void.live/live';
      const connectionId = 'connection-subscribe-unavailable';
      const opened = await stream.connect(
        liveContext(harness.env, `${url}?connectionId=${connectionId}`),
      );
      const response = await stream.control(
        liveContext(harness.env, url, {
          connectionId,
          operations: [
            { kind: 'subscribe', id: 'card', topic: 'post:12' },
            { kind: 'subscribe', id: 'other', topic: 'post:13' },
          ],
        }),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        accepted: true,
        results: [
          {
            ok: false,
            id: 'card',
            error: {
              code: 'INTERNAL_ERROR',
              message: `live: checking this topic failed with status ${status}.`,
            },
          },
          { ok: true, id: 'other' },
        ],
      });
      expect(consoleError.mock.calls).toEqual([
        [
          'live: failed topic checks in this request: 1. First, "post:12":',
          `live: checking this topic failed with status ${status}.`,
        ],
      ]);
      await opened.body!.cancel();
    },
  );

  it.each([
    [401, 'FORBIDDEN'],
    [403, 'FORBIDDEN'],
    [404, 'BAD_REQUEST'],
    [429, 'BAD_REQUEST'],
    [499, 'BAD_REQUEST'],
  ])('refuses a topic for good when its check answers %i', async (status, code) => {
    const harness = createHarness();
    const stream = defineLiveStream({
      id: `subscribe-refused-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      onSubscribe: () => new Response('Ask an editor', { status }),
    });
    const response = await stream.control(
      liveContext(harness.env, 'https://void.live/live', {
        connectionId: 'connection-subscribe-refused',
        operations: [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      }),
    );

    expect(await response.json()).toMatchObject({
      accepted: true,
      results: [{ ok: false, error: { code, message: 'Ask an editor' } }],
    });
  });

  it.each([
    ['an HTTPException', () => new HTTPException(403, { message: 'Ask an editor' }), 'FORBIDDEN'],
    ['a 401, as from requireAuth()', () => new HTTPException(401), 'FORBIDDEN'],
    ['a Response', () => new Response('Ask an editor', { status: 403 }), 'FORBIDDEN'],
    ['a 404', () => new HTTPException(404), 'BAD_REQUEST'],
    ['a 503', () => new HTTPException(503), 'INTERNAL_ERROR'],
    // Its 429 says that a service is out of room for now, not that the reader may not read.
    [
      'a usage limit',
      () => new UsageLimit({ resource: 'ai', reason: 'rate_limit', message: 'Busy' }),
      'INTERNAL_ERROR',
    ],
  ])('answers a check that throws %s as if it returned it', async (_name, thrown, code) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const stream = defineLiveStream({
      id: `subscribe-throws-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      onSubscribe() {
        // oxlint-disable-next-line typescript/only-throw-error -- Apps throw a Response to answer.
        throw thrown();
      },
    });
    const response = await stream.control(
      liveContext(createHarness().env, 'https://void.live/live', {
        connectionId: 'connection-subscribe-throws',
        operations: [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      }),
    );

    expect(await response.json()).toMatchObject({
      accepted: true,
      results: [{ ok: false, error: { code } }],
    });
    expect(consoleError).toHaveBeenCalledTimes(code === 'INTERNAL_ERROR' ? 1 : 0);
  });

  it('runs the checks of one request at the same time, and logs their failures once', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const harness = createHarness();
    const topics = Array.from({ length: 100 }, (_, index) => `post:${index}`);
    const error = new Error('timed out');
    let started = 0;
    let allStarted!: () => void;
    const together = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    const stream = defineLiveStream({
      id: `subscribe-together-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      async onSubscribe({ topic }) {
        started += 1;
        if (started === topics.length) {
          allStarted();
        }
        await together;
        if (topic !== 'post:7') {
          throw error;
        }
      },
    });
    const url = 'https://void.live/live';
    const connectionId = 'connection-subscribe-together';
    const opened = await stream.connect(
      liveContext(harness.env, `${url}?connectionId=${connectionId}`),
    );
    const response = await stream.control(
      liveContext(harness.env, url, {
        connectionId,
        operations: topics.map((topic) => ({ kind: 'subscribe', id: topic, topic })),
      }),
    );

    const { results } = await response.json<{ results: Array<LiveControlOperationResult> }>();
    expect(results.map(({ id }) => id)).toEqual(topics);
    expect(results.filter(({ ok }) => ok).map(({ id }) => id)).toEqual(['post:7']);
    expect(consoleError.mock.calls).toEqual([
      ['live: failed topic checks in this request: 99. First, "post:0":', error],
    ]);
    await opened.body!.cancel();
  });

  it('hides internal error text when a subscribe hook throws', async () => {
    const harness = createHarness();
    const error = new Error('secret detail');
    const stream = defineLiveStream({
      id: `subscribe-error-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      onSubscribe() {
        throw error;
      },
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await stream.control(
        liveContext(harness.env, 'https://void.live/live', {
          connectionId: 'connection-subscribe-error',
          operations: [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
        }),
      );
      const text = await response.text();

      expect(response.status).toBe(200);
      expect(JSON.parse(text)).toMatchObject({
        accepted: true,
        results: [
          { ok: false, error: { code: 'INTERNAL_ERROR', message: 'live: internal error.' } },
        ],
      });
      expect(text).not.toContain('secret detail');
      expect(consoleError).toHaveBeenCalledWith(expect.any(String), error);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('asks identifyConnection for the owner when connect() gets owner: undefined', async () => {
    const harness = createHarness();
    const identifyConnection = vi.fn(() => 'team:1');
    const stream = defineLiveStream({ id: `owner-${crypto.randomUUID()}`, identifyConnection });
    const response = await stream.connect(
      liveContext(harness.env, 'https://void.live/live?connectionId=connection-owner-1'),
      { owner: undefined },
    );

    expect(response.status).toBe(200);
    expect(identifyConnection).toHaveBeenCalledTimes(1);
    await response.body!.cancel();
  });

  it('uses the signed-in user when connect() gets user: undefined', async () => {
    const harness = createHarness();
    const stream = defineLiveStream({ id: `user-${crypto.randomUUID()}` });
    const ctx = {
      ...liveContext(harness.env, 'https://void.live/live?connectionId=connection-user-1'),
      get: (key: string) => (key === 'user' ? { id: 'u1' } : undefined),
    } as unknown as CloudContext;
    const response = await stream.connect(ctx, { user: undefined });

    expect(response.status).toBe(200);
    await response.body!.cancel();
  });

  it('hides internal error text when a connect hook throws', async () => {
    const harness = createHarness();
    const stream = defineLiveStream({
      id: `connect-error-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      onConnect() {
        throw new Error('secret detail');
      },
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await stream.connect(
        liveContext(harness.env, 'https://void.live/live?connectionId=connection-connect-error'),
      );
      const text = await response.text();

      expect(response.status).toBe(500);
      expect(JSON.parse(text)).toEqual({
        accepted: false,
        error: { code: 'INTERNAL_ERROR', message: 'live: internal error.' },
      });
      expect(text).not.toContain('secret detail');
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('sends the real hook error message in dev only', async () => {
    const harness = createHarness();
    const stream = defineLiveStream({
      id: `dev-error-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
      onSubscribe() {
        throw new Error('hook detail');
      },
    });
    const control = () =>
      stream.control(
        liveContext(harness.env, 'https://void.live/live', {
          connectionId: 'connection-dev-error',
          operations: [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
        }),
      );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      __setLiveDev(true);
      const devResponse = await control();
      await expect(devResponse.json()).resolves.toMatchObject({
        results: [{ error: { code: 'INTERNAL_ERROR', message: 'hook detail' } }],
      });

      __setLiveDev(false);
      const prodResponse = await control();
      await expect(prodResponse.json()).resolves.toMatchObject({
        results: [{ error: { code: 'INTERNAL_ERROR', message: 'live: internal error.' } }],
      });
    } finally {
      __setLiveDev(false);
      consoleError.mockRestore();
    }
  });

  it('keeps specific messages for invalid control requests', async () => {
    const harness = createHarness();
    const stream = defineLiveStream({
      id: `control-json-${crypto.randomUUID()}`,
      allowAnonymousControl: true,
    });
    const ctx = {
      env: harness.env,
      req: {
        raw: new Request('https://void.live/live', { method: 'POST', body: 'not json' }),
      },
      get() {
        return undefined;
      },
    } as unknown as CloudContext;

    const response = await stream.control(ctx);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      accepted: false,
      error: { code: 'BAD_REQUEST', message: 'live: control request body must be JSON.' },
    });
  });
  it('frees the connection slot of an app connection whose object restarted without closing', async () => {
    const harness = createHarness();
    const connect = (connectionId: string) =>
      harness.stub(`live:app:connection:${connectionId}`).fetch(
        jsonRequest('/connect', {
          streamId: 'app',
          connectionId,
          owner: 'app:inbox',
          limits: LIMITS,
          appCall: { caller: 'inbox', lifetimeMs: 60_000, maxSubscriptions: 10, maxConnections: 1 },
        }),
      );
    const lost = await connect('connection-lost');
    await readConnected(lost.body!.getReader());
    const refused = await connect('connection-next');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({
      accepted: false,
      error: {
        code: 'SUBSCRIPTION_LIMIT',
        message:
          'live: app "inbox" already holds 1 open connections to this stream, the most one calling app may hold.',
      },
    });

    // The object loses its memory, so its stream never runs the cleanup that gives the slot back.
    harness.restart('live:app:connection:connection-lost');
    // The refusal above checked the connections, and that answer stands for five seconds.
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    expect((await connect('connection-next')).status).toBe(409);
    vi.setSystemTime(Date.now() + 5000);
    const next = await connect('connection-next');
    expect(next.status).toBe(200);
    await readConnected(next.body!.getReader());
  });

  it('gives a connection slot back when its stream closes on time, without asking around', async () => {
    const checks: Array<string> = [];
    const harness = createHarness({ fetch: countChecks(checks) });
    const terms = { ...APP_CALL_TERMS, lifetimeMs: 50, maxConnections: 1 };
    const first = await openAppConnection(harness, 'connection-timed', terms);
    // The stream ends after its lifetime.
    while (!(await first.reader.read()).done) {
      // Nothing else is sent on it.
    }
    await flushMicrotasks();
    await openAppConnection(harness, 'connection-next', terms);
    expect(checks).toEqual([]);
  });

  it('gives back the slot of an app connection whose caller left before reading it, on time', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const checks: Array<string> = [];
    const harness = createHarness({ fetch: countChecks(checks) });
    const terms = { ...APP_CALL_TERMS, maxConnections: 1 };
    const left = await harness
      .stub('live:app:connection:connection-left')
      .fetch(jsonRequest('/connect', appCallMessage('connection-left', terms)));
    expect(left.status).toBe(200);
    await vi.advanceTimersByTimeAsync(terms.lifetimeMs);
    // The close gives up on the unread events one task later.
    await vi.advanceTimersByTimeAsync(1);
    await openAppConnection(harness, 'connection-next', terms);
    expect(checks).toEqual([]);
  });

  it('keeps an app connection whose caller starts reading late', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const harness = createHarness();
    const connection = harness.stub('live:app:connection:connection-late');
    const response = await connection.fetch(
      jsonRequest('/connect', appCallMessage('connection-late', APP_CALL_TERMS)),
    );
    // Middleware may hold the response this long after `next()`.
    await vi.advanceTimersByTimeAsync(APP_CALL_TERMS.lifetimeMs - 1000);
    const reader = response.body!.getReader();
    let text = '';
    while (!text.includes('event: ready')) {
      text += new TextDecoder().decode((await reader.read()).value);
    }
    const check = await connection.fetch(jsonRequest('/check', { subscriptions: [] }));
    expect(check.status).toBe(200);
  });

  it("asks a calling app's connections once for a burst of connects at its limit", async () => {
    const checks: Array<string> = [];
    const harness = createHarness({ fetch: countChecks(checks) });
    const terms = { ...APP_CALL_TERMS, maxConnections: 1 };
    await openAppConnection(harness, 'connection-held', terms);
    const connect = (connectionId: string) =>
      harness
        .stub(`live:app:connection:${connectionId}`)
        .fetch(jsonRequest('/connect', appCallMessage(connectionId, terms)));
    const burst = await Promise.all([1, 2, 3, 4, 5].map((n) => connect(`connection-burst-${n}`)));
    expect(burst.map((response) => response.status)).toEqual([409, 409, 409, 409, 409]);
    // One more right after finds the answer still fresh.
    expect((await connect('connection-late')).status).toBe(409);
    expect(checks).toEqual(['live:app:connection:connection-held']);
  });

  it('keeps the slot of a connection that reconnects while its old stream is being checked', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered!: () => void;
    const checked = new Promise<void>((resolve) => {
      answered = resolve;
    });
    let hold = true;
    const lost = 'live:app:connection:connection-lost';
    const harness = createHarness({
      fetch(name, request) {
        if (!hold || name !== lost || new URL(request.url).pathname !== '/check') {
          return undefined;
        }
        hold = false;
        return (async () => {
          const response = await harness.stub(name).fetch(request);
          expect(response.status).toBe(410);
          answered();
          await held;
          return response;
        })();
      },
    });
    const terms = { ...APP_CALL_TERMS, maxConnections: 2 };
    const connect = (connectionId: string) =>
      harness
        .stub(`live:app:connection:${connectionId}`)
        .fetch(jsonRequest('/connect', appCallMessage(connectionId, terms)));
    await openAppConnection(harness, 'connection-lost', terms);
    await openAppConnection(harness, 'connection-open', terms);
    // The object loses its memory and stream, so a check on the old stream answers that it's gone.
    harness.restart(lost);
    const third = connect('connection-third');
    await checked;
    // The same connection comes back before that answer arrives, and takes over its slot.
    await openAppConnection(harness, 'connection-lost', terms);
    release();
    expect((await third).status).toBe(409);
    // The slot is still in storage too, for when the counting object restarts.
    harness.restart('live:app:caller:inbox');
    expect((await connect('connection-third')).status).toBe(409);
  });

  it("asks a calling app's connections once for a burst of subscribes at its limit", async () => {
    const checks: Array<string> = [];
    const harness = createHarness({ fetch: countChecks(checks) });
    const terms = { ...APP_CALL_TERMS, maxSubscriptions: 1 };
    const held = await openAppConnection(harness, 'connection-held', terms);
    expect((await held.control([subscribe('post:1')]))[0].ok).toBe(true);
    const others = await Promise.all(
      [1, 2, 3, 4, 5].map((n) => openAppConnection(harness, `connection-burst-${n}`, terms)),
    );
    const results = await Promise.all(others.map((other) => other.control([subscribe('post:2')])));
    expect(results.map(([result]) => result.ok)).toEqual([false, false, false, false, false]);
    expect(checks).toEqual(['live:app:connection:connection-held']);
  });
});

function createHarness(options?: {
  fetch?: (name: string, request: Request) => Promise<Response> | undefined;
}) {
  const LiveDurableObject = createLiveDurableObject();
  const instances = new Map<
    string,
    { fetch(request: Request): Promise<Response>; alarm?(): Promise<void> }
  >();
  const states = new Map<string, DurableObjectState>();
  const env = {} as { VOID_LIVE: DurableObjectNamespace };
  const namespace = {
    idFromName(name: string) {
      return name as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const name = id as unknown as string;
      return {
        fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = input instanceof Request ? input : new Request(input, init);
          const response = options?.fetch?.(name, request);
          if (response) {
            return response;
          }
          let instance = instances.get(name);
          if (!instance) {
            // A restarted object gets its storage back, not its memory.
            const state = states.get(name) ?? createState();
            states.set(name, state);
            instance = new LiveDurableObject(state, env);
            instances.set(name, instance);
          }
          return instance.fetch(request);
        },
      } as DurableObjectStub;
    },
  } as DurableObjectNamespace;
  env.VOID_LIVE = namespace;

  return {
    env,
    partState(name: string, part: number): unknown {
      const root = instances.get(name) as unknown as {
        topicRole: { partStates: Map<number, unknown> };
      };
      return structuredClone(root.topicRole.partStates.get(part));
    },
    async alarm(name: string): Promise<void> {
      await instances.get(name)?.alarm?.();
    },
    /** Drops the object's memory, as when Cloudflare evicts it. Its storage stays. */
    restart(name: string): void {
      instances.delete(name);
    },
    storage(name: string): DurableObjectStorage {
      return states.get(name)!.storage;
    },
    async subscriberCount(name: string): Promise<number> {
      const rows = await states.get(name)?.storage.list({ prefix: 'sub:' });
      return rows?.size ?? 0;
    },
    stub(name: string): DurableObjectStub {
      return namespace.get(namespace.idFromName(name));
    },
    async publish(streamId: string, topic: string, data: unknown, limits: LiveLimits = LIMITS) {
      const topicKey = await topicDigest(streamId, topic);
      const topicStub = namespace.get(namespace.idFromName(`live:${streamId}:topic:${topicKey}`));
      return topicStub.fetch(
        jsonRequest('/publish', {
          streamId,
          topic,
          topicKey,
          data,
          limits,
        }),
      );
    },
  };
}

/** A harness that can hold one registration answer from a topic until the test releases it. */
async function createHarnessHoldingRegister(topic: string) {
  const topicName = `live:app:topic:${await topicDigest('app', topic)}`;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived: (() => void) | undefined;
  const harness = createHarness({
    fetch(name, request) {
      if (arrived && name === topicName && new URL(request.url).pathname === '/register') {
        const notify = arrived;
        arrived = undefined;
        return harness
          .stub(name)
          .fetch(request)
          .then(async (response) => {
            notify();
            await hold;
            return response;
          });
      }
      return undefined;
    },
  });
  return {
    harness,
    release,
    /** Holds the topic's next registration answer until `release()`. Resolves once it arrives. */
    holdNextRegister(): Promise<void> {
      return new Promise((resolve) => {
        arrived = resolve;
      });
    },
  };
}

function register(
  topic: { fetch(request: Request): Promise<Response> },
  overrides: Record<string, unknown>,
): Promise<Response> {
  return topic.fetch(
    jsonRequest('/register', {
      streamId: 'app',
      topic: 'post:12',
      topicKey: 'topic-key',
      subscriptionId: 'card',
      generation: 1,
      revision: 1,
      lastSeenAt: Date.now(),
      limits: LIMITS,
      ...overrides,
    }),
  );
}

async function registerSubscribers(topic: DurableObjectStub, count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    const response = await register(topic, { connectionId: `connection-${index}` });
    expect(response.ok).toBe(true);
  }
}

async function connectAndSubscribe(
  harness: ReturnType<typeof createHarness>,
  connectionId: string,
  operations: Array<Record<string, unknown>>,
  limits: LiveLimits = LIMITS,
) {
  const connection = harness.stub(`live:app:connection:${connectionId}`);
  const message = { streamId: 'app', connectionId, owner: 'user:1', limits };
  const response = await connection.fetch(jsonRequest('/connect', message));
  const reader = response.body!.getReader();
  await readConnected(reader);
  await connection.fetch(jsonRequest('/control', { ...message, operations }));
  return { connection, message, reader };
}

function liveContext(env: unknown, url: string, body?: unknown): CloudContext {
  return {
    env,
    req: {
      raw: new Request(url, {
        method: body === undefined ? 'GET' : 'POST',
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    },
    get() {
      return undefined;
    },
  } as unknown as CloudContext;
}

function createState(): DurableObjectState {
  const values = new Map<string, unknown>();
  return {
    storage: {
      get(key: string) {
        return Promise.resolve(values.get(key));
      },
      put(key: string, value: unknown) {
        values.set(key, value);
        return Promise.resolve();
      },
      delete(keyOrKeys: string | Array<string>) {
        for (const key of Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys]) {
          values.delete(key);
        }
        return Promise.resolve();
      },
      list(options?: { prefix?: string }) {
        const result = new Map<string, unknown>();
        for (const [key, value] of values) {
          if (!options?.prefix || key.startsWith(options.prefix)) {
            result.set(key, value);
          }
        }
        return Promise.resolve(result);
      },
      setAlarm() {
        return Promise.resolve();
      },
    },
  } as unknown as DurableObjectState;
}

function jsonRequest(path: string, body: unknown): Request {
  return new Request(`https://void.live${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** Bytes read past the last frame, kept for the next read. */
const unreadFrames = new WeakMap<ReadableStreamDefaultReader<Uint8Array>, string>();

async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let frame = unreadFrames.get(reader) ?? '';
  while (!frame.includes('\n\n')) {
    const result = await reader.read();
    if (result.done) {
      throw new Error('stream ended before frame');
    }
    frame += decoder.decode(result.value, { stream: true });
  }
  const end = frame.indexOf('\n\n');
  unreadFrames.set(reader, frame.slice(end + 2));
  return frame.slice(0, end);
}

/** Reads the frames every stream starts with and returns the `ready` event's data. */
async function readConnected(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  expect(await readFrame(reader)).toBe(': connected');
  const ready = await readFrame(reader);
  expect(ready).toMatch(/^event: ready\n/);
  return parseData(ready);
}

function parseData(frame: string): unknown {
  const data = frame
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => line.slice('data: '.length))
    .join('\n');
  return JSON.parse(data);
}

async function topicDigest(streamId: string, topic: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${streamId}\u0000${topic}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const binary = String.fromCharCode(...new Uint8Array(digest));
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const PARTS_LIMITS: LiveLimits = { ...LIMITS, maxSubscriptionsPerTopic: 16_384 };

describe('live topic parts, revoke and resume', () => {
  const stream = defineLiveStream({ id: 'app', allowAnonymousControl: true });

  it('splits a topic past 256 subscribers into parts and delivers to all of them in order', async () => {
    const harness = createHarness();
    const connections = await openConnections(harness, 300);
    const topicKey = await topicDigest('app', 'post:12');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}`)).toBe(256);
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(44);

    expect((await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS)).ok).toBe(true);
    expect((await harness.publish('app', 'post:12', { n: 2 }, PARTS_LIMITS)).ok).toBe(true);
    for (const connection of [
      connections[0],
      connections[255],
      connections[256],
      connections[299],
    ]) {
      expect(parseData(await readFrame(connection.reader))).toMatchObject({ data: { n: 1 } });
      expect(parseData(await readFrame(connection.reader))).toMatchObject({ data: { n: 2 } });
    }
  });

  it('refuses past maxSubscriptionsPerTopic and gives a freed slot to the lowest part', async () => {
    const harness = createHarness();
    const limits = { ...LIMITS, maxSubscriptionsPerTopic: 260 };
    const connections = await openConnections(harness, 260, limits);
    const extra = await openConnection(harness, 'connection-extra', 'user:1', limits);
    expect((await extra.control([subscribe('post:12')]))[0]).toMatchObject({
      ok: false,
      error: { code: 'TOPIC_FULL' },
    });

    await connections[0].control([{ kind: 'unsubscribe', id: 'card' }]);
    expect((await extra.control([subscribe('post:12')]))[0].ok).toBe(true);
    const topicKey = await topicDigest('app', 'post:12');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}`)).toBe(256);
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(4);
  });

  it('revokes an owner in every tab and refuses subscribes authorized before the revoke', async () => {
    const harness = createHarness();
    const tab1 = await openConnection(harness, 'connection-tab-1', 'user:1');
    const tab2 = await openConnection(harness, 'connection-tab-2', 'user:1');
    const other = await openConnection(harness, 'connection-other', 'user:2');
    for (const connection of [tab1, tab2, other]) {
      expect((await connection.control([subscribe('doc:42')]))[0].ok).toBe(true);
    }

    await stream.withEnv(harness.env).revoke('doc:42', 'user:1');
    for (const tab of [tab1, tab2]) {
      const frame = await readFrame(tab.reader);
      expect(frame).toContain('event: revoked');
      expect(parseData(frame)).toEqual({
        subscriptionId: 'card',
        topic: 'doc:42',
        code: 'REVOKED',
      });
    }
    await harness.publish('app', 'doc:42', { n: 1 }, PARTS_LIMITS);
    expect(parseData(await readFrame(other.reader))).toMatchObject({ data: { n: 1 } });

    expect((await tab1.control([subscribe('doc:42')], Date.now() - 60_000))[0]).toMatchObject({
      ok: false,
      error: { code: 'REVOKED' },
    });
    // A subscribe checked after the revoke goes through, through the Worker's control(). One
    // checked in the same millisecond is refused, so step past it.
    await new Promise((resolve) => {
      setTimeout(resolve, 2);
    });
    const response = await stream.control(
      liveContext(harness.env, 'https://void.live/live', {
        connectionId: 'connection-tab-1',
        operations: [subscribe('doc:42')],
      }),
      { owner: 'user:1' },
    );
    expect(
      (await response.json<{ results: Array<LiveControlOperationResult> }>()).results[0].ok,
    ).toBe(true);
    await harness.publish('app', 'doc:42', { n: 2 }, PARTS_LIMITS);
    expect(parseData(await readFrame(tab1.reader))).toMatchObject({ data: { n: 2 } });
  });

  it('revokes subscriptions held in a topic part', async () => {
    const harness = createHarness();
    await openConnections(harness, 256, PARTS_LIMITS, 'user:2');
    const revoked = await openConnection(harness, 'connection-in-part', 'user:1');
    expect((await revoked.control([subscribe('post:12')]))[0].ok).toBe(true);
    const topicKey = await topicDigest('app', 'post:12');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(1);

    await stream.withEnv(harness.env).revoke('post:12', 'user:1');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(0);
    expect(await readFrame(revoked.reader)).toContain('event: revoked');
  });

  it('answers REVOKED to a subscribe the revoke reached while it was registering', async () => {
    const topicName = `live:app:topic:${await topicDigest('app', 'doc:7')}`;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: (() => void) | undefined;
    const reached = new Promise<void>((resolve) => {
      held = resolve;
    });
    const harness = createHarness({
      fetch(name, request) {
        if (held && name === topicName && new URL(request.url).pathname === '/register') {
          const arrived = held;
          held = undefined;
          return harness
            .stub(name)
            .fetch(request)
            .then(async (response) => {
              arrived();
              await hold;
              return response;
            });
        }
        return undefined;
      },
    });
    const tab = await openConnection(harness, 'connection-racing', 'user:1');

    const result = tab.control([subscribe('doc:7')], Date.now() - 5);
    await reached;
    await stream.withEnv(harness.env).revoke('doc:7', 'user:1');
    release();

    expect((await result)[0]).toMatchObject({ ok: false, error: { code: 'REVOKED' } });
    expect(await harness.subscriberCount(topicName)).toBe(0);
  });

  it('reports missed when the topic published while a subscribe was being placed', async () => {
    const topicKey = await topicDigest('app', 'post:12');
    let publishFirst = false;
    const harness = createHarness({
      fetch(name, request) {
        if (
          publishFirst &&
          name === `live:app:topic:${topicKey}:part:1` &&
          new URL(request.url).pathname === '/register'
        ) {
          publishFirst = false;
          return harness
            .publish('app', 'post:12', { n: 1 }, PARTS_LIMITS)
            .then(() => harness.stub(name).fetch(request));
        }
        return undefined;
      },
    });
    const connections = await openConnections(harness, 256, PARTS_LIMITS, 'user:2');
    const [last] = await connections[255].control([subscribe('post:12')]);
    const cursor = last.ok ? last.cursor : undefined;
    const late = await openConnection(harness, 'connection-late', 'user:1');

    publishFirst = true;
    expect((await late.control([subscribe('post:12', { resume: cursor })]))[0]).toMatchObject({
      ok: true,
      missed: true,
    });
  });

  it('checks the root connections only for the subscribe that opens part 1', async () => {
    let checks = 0;
    const harness = createHarness({
      fetch(_name, request) {
        if (new URL(request.url).pathname === '/check') {
          checks++;
        }
        return undefined;
      },
    });
    await openConnections(harness, 260);
    // Subscriber 257 finds no stale rows among the root's 256 and opens part 1. The rest go
    // straight there.
    expect(checks).toBe(256);
  });

  it('keeps a topic under 256 live subscribers in the root when some rows are stale', async () => {
    const harness = createHarness();
    await openConnections(harness, 256);
    for (let index = 0; index < 10; index++) {
      harness.restart(`live:app:connection:connection-${index}`);
    }
    const late = await openConnection(harness, 'connection-late-root');
    expect((await late.control([subscribe('post:12')]))[0].ok).toBe(true);

    const topicKey = await topicDigest('app', 'post:12');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}`)).toBe(247);
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(0);
  });

  it('takes a place freed in a part the root marked full', async () => {
    const harness = createHarness();
    const limits = { ...PARTS_LIMITS, maxSubscriptionsPerTopic: 300 };
    const connections = await openConnections(harness, 300, limits);

    // The unsubscribe goes straight to part 1, so the root still thinks it's full.
    await connections[280].control([{ kind: 'unsubscribe', id: 'card' }]);
    const late = await openConnection(harness, 'connection-late-full', 'user:1', limits);
    expect((await late.control([subscribe('post:12')]))[0].ok).toBe(true);
  });

  it('replaces its own row in a full part after its connection object restarted', async () => {
    const harness = createHarness();
    const limits = { ...PARTS_LIMITS, maxSubscriptionsPerTopic: 300 };
    await openConnections(harness, 300, limits);

    harness.restart('live:app:connection:connection-299');
    const reconnected = await openConnection(harness, 'connection-299', 'user:1', limits);
    expect((await reconnected.control([subscribe('post:12')]))[0].ok).toBe(true);
    const topicKey = await topicDigest('app', 'post:12');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(44);
  });

  it('keeps bounded part state when a subscriber repeatedly reconnects between publishes', async () => {
    const harness = createHarness();
    const connections = await openConnections(harness, 257);
    const root = `live:app:topic:${await topicDigest('app', 'post:12')}`;
    const before = harness.partState(root, 1);

    for (let i = 0; i < 20; i++) {
      expect((await connections[256].control([subscribe('post:12')]))[0].ok).toBe(true);
    }

    expect(harness.partState(root, 1)).toEqual(before);
    await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS);
    expect(parseData(await readFrame(connections[256].reader))).toMatchObject({ data: { n: 1 } });
  });

  it('sizes events by the ids the topic holds after a spike past 256', async () => {
    const harness = createHarness();
    const small = { ...PARTS_LIMITS, maxEncodedEventSize: 1024 };
    const connections = await openConnections(harness, 257, small);
    expect((await harness.publish('app', 'post:12', { n: 1 }, small)).status).toBe(200);

    await connections[256].control([{ kind: 'unsubscribe', id: 'card' }]);
    expect((await harness.publish('app', 'post:12', { n: 2 }, small)).status).toBe(200);
    for (const connection of connections.slice(0, 256)) {
      await connection.control([{ kind: 'unsubscribe', id: 'card' }]);
    }
    expect((await harness.publish('app', 'post:12', { n: 3 }, small)).status).toBe(200);
  });

  it('asks its parts for their longest id after a restart instead of assuming the worst', async () => {
    const harness = createHarness();
    const small = { ...PARTS_LIMITS, maxEncodedEventSize: 1024 };
    const connections = await openConnections(harness, 257, small);
    const topicKey = await topicDigest('app', 'post:12');
    harness.restart(`live:app:topic:${topicKey}`);

    expect((await harness.publish('app', 'post:12', { n: 1 }, small)).status).toBe(200);
    expect(parseData(await readFrame(connections[256].reader))).toMatchObject({ data: { n: 1 } });
  });

  it('counts an id placed in a part while the part answer is still being read', async () => {
    const topicKey = await topicDigest('app', 'post:12');
    const partName = `live:app:topic:${topicKey}:part:1`;
    let hold = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let answered!: () => void;
    const answer = new Promise<void>((resolve) => {
      answered = resolve;
    });
    const harness = createHarness({
      fetch(name, request) {
        if (!hold || name !== partName || new URL(request.url).pathname !== '/register') {
          return undefined;
        }
        hold = false;
        return harness
          .stub(name)
          .fetch(request)
          .then(async (response) => {
            const body = await response.text();
            answered();
            // The part has stored the row. Its answer's body arrives later.
            return new Response(
              new ReadableStream({
                async start(controller) {
                  await released;
                  controller.enqueue(new TextEncoder().encode(body));
                  controller.close();
                },
              }),
              { status: response.status, headers: response.headers },
            );
          });
      },
    });
    const small = { ...PARTS_LIMITS, maxEncodedEventSize: 1024 };
    const connections = await openConnections(harness, 257, small);
    const long = await openConnection(harness, 'connection-long-id', 'user:3', small);

    hold = true;
    const placing = long.control([subscribe('post:12', { id: 'x'.repeat(250) })]);
    await answer;
    await flushMicrotasks();
    // Fits a short id, not the 250-character one now stored in part 1.
    const nearLimit = await harness.publish('app', 'post:12', 'y'.repeat(832), small);
    release();
    expect((await placing)[0].ok).toBe(true);

    expect(nearLimit.status).toBe(413);
    await harness.publish('app', 'post:12', { n: 2 }, small);
    // Refused before delivering to anyone: the root's subscribers never saw it.
    expect(parseData(await readFrame(connections[0].reader))).toMatchObject({ data: { n: 2 } });
  });

  it('takes a part report over a stale long id when a subscriber is placed during the ask', async () => {
    const topicKey = await topicDigest('app', 'post:12');
    const partName = `live:app:topic:${topicKey}:part:1`;
    let hold = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked!: () => void;
    const ask = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const harness = createHarness({
      fetch(name, request) {
        if (!hold || name !== partName || new URL(request.url).pathname !== '/summary') {
          return undefined;
        }
        hold = false;
        asked();
        return released.then(() => harness.stub(name).fetch(request));
      },
    });
    const small = { ...PARTS_LIMITS, maxEncodedEventSize: 1024 };
    await openConnections(harness, 256, small);
    const long = await openConnection(harness, 'connection-long-id', 'user:3', small);
    expect((await long.control([subscribe('post:12', { id: 'x'.repeat(250) })]))[0].ok).toBe(true);
    await harness.publish('app', 'post:12', { n: 1 }, small);
    await long.control([{ kind: 'unsubscribe', id: 'x'.repeat(250) }]);

    hold = true;
    const publishing = harness.publish('app', 'post:12', 'y'.repeat(832), small);
    await ask;
    const late = await openConnection(harness, 'connection-late-short', 'user:4', small);
    expect((await late.control([subscribe('post:12')]))[0].ok).toBe(true);
    release();

    expect((await publishing).status).toBe(200);
    expect(parseData(await readFrame(late.reader))).toMatchObject({ data: 'y'.repeat(832) });
  });

  it('publishes a near-limit event once a long-id subscriber leaves a part', async () => {
    const harness = createHarness();
    const small = { ...PARTS_LIMITS, maxEncodedEventSize: 1024 };
    await openConnections(harness, 256, small);
    const long = await openConnection(harness, 'connection-long-id', 'user:3', small);
    expect((await long.control([subscribe('post:12', { id: 'x'.repeat(250) })]))[0].ok).toBe(true);
    expect((await harness.publish('app', 'post:12', 'y'.repeat(832), small)).status).toBe(413);

    await long.control([{ kind: 'unsubscribe', id: 'x'.repeat(250) }]);
    expect((await harness.publish('app', 'post:12', 'y'.repeat(832), small)).status).toBe(200);
  });

  it('accepts any publish to a topic with no subscribers, as before parts', async () => {
    const harness = createHarness();
    const response = await harness.publish('app', 'post:empty', 'y'.repeat(200), {
      ...PARTS_LIMITS,
      maxEncodedEventSize: 100,
    });
    expect(response.status).toBe(200);
  });

  it('refuses an event too large for any subscriber before delivering it to others', async () => {
    const harness = createHarness();
    const connections = await openConnections(harness, 256);
    const long = await openConnection(harness, 'connection-long-id', 'user:3');
    const id = 'x'.repeat(200);
    expect((await long.control([subscribe('post:12', { id })]))[0].ok).toBe(true);

    const data = 'y'.repeat(100);
    const fits = JSON.stringify({
      subscriptionId: 'card',
      topic: 'post:12',
      cursor: 'abcdef01:1',
      data,
    }).length;
    const response = await harness.publish('app', 'post:12', data, {
      ...PARTS_LIMITS,
      maxEncodedEventSize: fits + 10,
    });
    expect(response.status).toBe(413);

    await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS);
    expect(parseData(await readFrame(connections[0].reader))).toMatchObject({ data: { n: 1 } });
  });

  it('keeps a resubscribed subscription live when a publish lands while it replaces the old one', async () => {
    const topicKey = await topicDigest('app', 'post:12');
    let publishDuringUnregister = false;
    const harness = createHarness({
      fetch(name, request) {
        if (
          publishDuringUnregister &&
          name === `live:app:topic:${topicKey}` &&
          new URL(request.url).pathname === '/unregister'
        ) {
          publishDuringUnregister = false;
          return harness
            .publish('app', 'post:12', { n: 1 }, PARTS_LIMITS)
            .then(() => harness.stub(name).fetch(request));
        }
        return undefined;
      },
    });
    const connection = await openConnection(harness, 'connection-resubscribe');
    expect((await connection.control([subscribe('post:12')]))[0].ok).toBe(true);

    publishDuringUnregister = true;
    expect((await connection.control([subscribe('post:12')]))[0].ok).toBe(true);
    expect(parseData(await withTimeout(readFrame(connection.reader)))).toMatchObject({
      data: { n: 1 },
    });

    await harness.publish('app', 'post:12', { n: 2 }, PARTS_LIMITS);
    expect(parseData(await withTimeout(readFrame(connection.reader)))).toMatchObject({
      data: { n: 2 },
    });
  });

  it('answers REVOKED to a resubscribe the revoke reached while it replaced the old one', async () => {
    const topicKey = await topicDigest('app', 'doc:9');
    let revokeDuringUnregister = false;
    const harness = createHarness({
      fetch(name, request) {
        if (
          revokeDuringUnregister &&
          name === `live:app:topic:${topicKey}` &&
          new URL(request.url).pathname === '/unregister'
        ) {
          revokeDuringUnregister = false;
          return stream
            .withEnv(harness.env)
            .revoke('doc:9', 'user:1')
            .then(() => harness.stub(name).fetch(request));
        }
        return undefined;
      },
    });
    const connection = await openConnection(harness, 'connection-revoke-resubscribe');
    expect((await connection.control([subscribe('doc:9')]))[0].ok).toBe(true);

    revokeDuringUnregister = true;
    expect((await connection.control([subscribe('doc:9')], Date.now() - 5))[0]).toMatchObject({
      ok: false,
      error: { code: 'REVOKED' },
    });
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}`)).toBe(0);
  });

  it('looks for stale rows only among the subscribers in the root when a large topic is full', async () => {
    let checks = 0;
    const harness = createHarness({
      fetch(_name, request) {
        if (new URL(request.url).pathname === '/check') {
          checks++;
        }
        return undefined;
      },
    });
    const limits = { ...LIMITS, maxSubscriptionsPerTopic: 768 };
    await openConnections(harness, 768, limits);
    const extra = await openConnection(harness, 'connection-refused', 'user:1', limits);
    checks = 0;

    expect((await extra.control([subscribe('post:12')]))[0]).toMatchObject({
      error: { code: 'TOPIC_FULL' },
    });
    // Like a topic without parts, the root checks its own 256 connections on each refusal, never
    // the parts' 512.
    expect(checks).toBeLessThanOrEqual(256);
  });

  it('reuses a slot freed in a part once a publish reports it', async () => {
    const harness = createHarness();
    const connections = await openConnections(harness, 512);
    await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS);
    const topicKey = await topicDigest('app', 'post:12');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(256);

    await connections[300].control([{ kind: 'unsubscribe', id: 'card' }]);
    await harness.publish('app', 'post:12', { n: 2 }, PARTS_LIMITS);
    const late = await openConnection(harness, 'connection-late-part');
    expect((await late.control([subscribe('post:12')]))[0].ok).toBe(true);

    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(256);
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:2`)).toBe(0);
  });

  it('replaces a subscription in place when the topic is full, in the root and in a part', async () => {
    const harness = createHarness();
    const limits = { ...PARTS_LIMITS, maxSubscriptionsPerTopic: 260 };
    const connections = await openConnections(harness, 260, limits);
    const extra = await openConnection(harness, 'connection-extra', 'user:1', limits);
    expect((await extra.control([subscribe('post:12')]))[0]).toMatchObject({
      error: { code: 'TOPIC_FULL' },
    });

    // The first subscriber is in the root, the last in part 1. Neither needs another place.
    for (const connection of [connections[0], connections[259]]) {
      expect((await connection.control([subscribe('post:12')]))[0].ok).toBe(true);
    }
    const topicKey = await topicDigest('app', 'post:12');
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}`)).toBe(256);
    expect(await harness.subscriberCount(`live:app:topic:${topicKey}:part:1`)).toBe(4);
  });

  it('lists the subscribers of a small topic once per publish', async () => {
    const harness = createHarness();
    await openConnections(harness, 1);
    const topicKey = await topicDigest('app', 'post:12');
    const list = vi.spyOn(harness.storage(`live:app:topic:${topicKey}`), 'list');

    await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS);

    expect(list).toHaveBeenCalledTimes(1);
  });

  it('tells a resumed subscription whether the topic published since its cursor', async () => {
    const harness = createHarness();
    const connection = await openConnection(harness, 'connection-resume');
    const [first] = await connection.control([subscribe('post:12')]);
    const start = first.ok ? first.cursor : undefined;
    expect(start).toEqual(CURSOR);

    await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS);
    const event = parseData(await readFrame(connection.reader)) as { cursor: string };
    expect(event.cursor).not.toBe(start);

    expect((await connection.control([subscribe('post:12', { resume: start })]))[0]).toMatchObject({
      ok: true,
      missed: true,
    });
    expect(
      (await connection.control([subscribe('post:12', { resume: event.cursor })]))[0],
    ).toMatchObject({ ok: true, missed: false });
  });

  it('delivers to rows stored before rows recorded their owner', async () => {
    const harness = createHarness();
    const connection = await openConnection(harness, 'connection-upgrade');
    await connection.control([subscribe('post:12')]);
    const storage = harness.storage(`live:app:topic:${await topicDigest('app', 'post:12')}`);
    for (const [key, row] of await storage.list<Record<string, unknown>>({ prefix: 'sub:' })) {
      const { owner: _owner, ...stored } = row;
      await storage.put(key, stored);
    }

    await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS);
    expect(parseData(await readFrame(connection.reader))).toMatchObject({ data: { n: 1 } });
  });
});

describe('subscribing with since', () => {
  const SINCE = Date.UTC(2026, 0, 1);
  /** The first instance starts long before `SINCE`. */
  const LONG_BEFORE = -3_600_000;

  /** One topic at `SINCE` plus an offset, through `control()` as a browser's request reaches it. */
  async function openTopic() {
    vi.useFakeTimers({ toFake: ['Date'], now: SINCE + LONG_BEFORE });
    onTestFinished(() => void vi.useRealTimers());
    const harness = createHarness();
    const streamId = `since-${crypto.randomUUID()}`;
    const stream = defineLiveStream({ id: streamId, allowAnonymousControl: true });
    const connectionId = 'connection-since-1';
    const url = 'https://void.live/live';
    const connected = await stream.connect(
      liveContext(harness.env, `${url}?connectionId=${connectionId}`),
    );
    const reader = connected.body!.getReader();
    onTestFinished(() => reader.cancel());
    await readConnected(reader);
    return {
      harness,
      root: `live:${streamId}:topic:${await topicDigest(streamId, 'post:12')}`,
      at: (offset: number) => vi.setSystemTime(SINCE + offset),
      publish: () => stream.withEnv(harness.env).publish('post:12', { title: 'New' }),
      async subscribe(extra: Record<string, unknown> = {}, id = 'card') {
        const response = await stream.control(
          liveContext(harness.env, url, {
            connectionId,
            operations: [{ ...subscribe('post:12', extra), id }],
          }),
        );
        return (await response.json<{ results: Array<LiveControlOperationResult> }>()).results[0];
      },
    };
  }

  it.each([
    { name: 'exactly at since', publishedAt: 0, missed: true },
    { name: 'after since', publishedAt: 2000, missed: true },
    { name: 'one second before since', publishedAt: -1000, missed: true },
    { name: 'one second and a millisecond before since', publishedAt: -1001, missed: false },
  ])('answers missed: $missed to a publish $name', async ({ publishedAt, missed }) => {
    const topic = await openTopic();
    topic.at(publishedAt);
    await topic.publish();
    topic.at(5000);
    expect(await topic.subscribe({ since: SINCE })).toMatchObject({ ok: true, missed });
  });

  // The 10 seconds count from one second before `since`.
  it.each([
    { name: 'before since', startedAt: LONG_BEFORE, missed: false },
    { name: '9.999 seconds after it', startedAt: 8999, missed: false },
    { name: '10 seconds after it', startedAt: 9000, missed: true },
  ])('answers missed: $missed when a quiet topic started $name', async ({ startedAt, missed }) => {
    const topic = await openTopic();
    topic.at(startedAt);
    await topic.subscribe({}, 'starts-the-topic');
    // A page from a cache can be minutes old.
    topic.at(5 * 60_000);
    expect(await topic.subscribe({ since: SINCE })).toMatchObject({ ok: true, missed });
  });

  it('forgets a publish when the topic restarts within 10 seconds, as the guide says', async () => {
    const topic = await openTopic();
    topic.at(1000);
    await topic.publish();
    topic.harness.restart(topic.root);
    topic.at(2000);
    expect(await topic.subscribe({ since: SINCE })).toMatchObject({ ok: true, missed: false });
  });

  it('answers missed: false to a since in the future', async () => {
    const topic = await openTopic();
    await topic.publish();
    expect(await topic.subscribe({ since: SINCE })).toMatchObject({ ok: true, missed: false });
  });

  it('answers resume when a request has both, and leaves missed out when it has neither', async () => {
    const topic = await openTopic();
    topic.at(0);
    await topic.publish();
    const plain = await topic.subscribe();
    expect(plain).not.toHaveProperty('missed');
    const cursor = plain.ok ? plain.cursor : undefined;
    expect(await topic.subscribe({ since: SINCE, resume: cursor })).toMatchObject({
      missed: false,
    });
    topic.at(60_000);
    expect(await topic.subscribe({ since: SINCE + 60_000, resume: 'another:0' })).toMatchObject({
      missed: true,
    });
  });

  it('writes nothing for a publish to a topic without subscribers', async () => {
    const topic = await openTopic();
    await topic.publish();
    const storage = topic.harness.storage(topic.root);
    expect(await storage.list()).toEqual(new Map());
    const writes = [vi.spyOn(storage, 'put'), vi.spyOn(storage, 'setAlarm')];
    await topic.publish();
    expect(writes.map((write) => write.mock.calls)).toEqual([[], []]);
    expect(await topic.subscribe({ since: SINCE + LONG_BEFORE })).toMatchObject({ missed: true });
  });

  it('answers from the root for a subscriber in a part, which never sees since', async () => {
    const placed: Array<Record<string, unknown>> = [];
    const harness = createHarness({
      fetch(name, request) {
        if (name.endsWith(':part:1') && new URL(request.url).pathname === '/register') {
          void request
            .clone()
            .json<Record<string, unknown>>()
            .then((body) => placed.push(body));
        }
        return undefined;
      },
    });
    await openConnections(harness, 256);
    const late = await openConnection(harness, 'connection-late');
    const readAt = Date.now() + 5000;
    expect((await late.control([subscribe('post:12', { since: readAt })]))[0]).toMatchObject({
      ok: true,
      missed: false,
    });
    await harness.publish('app', 'post:12', { n: 1 }, PARTS_LIMITS);
    expect((await late.control([subscribe('post:12', { since: Date.now() })]))[0]).toMatchObject({
      ok: true,
      missed: true,
    });
    expect(placed).toHaveLength(2);
    expect(placed.filter((body) => 'since' in body)).toEqual([]);
    const part = `live:app:topic:${await topicDigest('app', 'post:12')}:part:1`;
    const rows = await harness.storage(part).list<object>({ prefix: 'sub:' });
    expect([...rows.values()].filter((row) => 'since' in row)).toEqual([]);
  });

  it.each([-1, null, '1000', true, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses since: %s with BAD_REQUEST',
    async (since) => {
      const operations = [subscribe('post:12', { since })];
      const fetch = vi.fn();
      const response = await forwardLiveStream(
        new Request('https://void.live/live', { method: 'POST' }),
        {
          authorize: () => {},
          fetch,
          body: { connectionId: 'connection-since-1', operations },
        },
      );
      expect(await response.json()).toMatchObject({
        accepted: true,
        results: [{ ok: false, id: 'card', error: { code: 'BAD_REQUEST' } }],
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

/** Fails instead of hanging when a frame never arrives. */
function withTimeout<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`no frame within ${ms} ms`)), ms);
    }),
  ]);
}

function subscribe(topic: string, extra: Record<string, unknown> = {}) {
  return { kind: 'subscribe' as const, id: 'card', topic, ...extra };
}

async function openConnection(
  harness: ReturnType<typeof createHarness>,
  connectionId: string,
  owner = 'user:1',
  limits: LiveLimits = PARTS_LIMITS,
) {
  const connection = harness.stub(`live:app:connection:${connectionId}`);
  const message = { streamId: 'app', connectionId, owner, limits };
  const response = await connection.fetch(jsonRequest('/connect', message));
  const reader = response.body!.getReader();
  await readConnected(reader);
  return {
    reader,
    async control(
      operations: Array<Record<string, unknown>>,
      authorizedAt = Date.now(),
    ): Promise<Array<LiveControlOperationResult>> {
      const result = await connection.fetch(
        jsonRequest('/control', { ...message, operations, authorizedAt }),
      );
      return (await result.json<{ results: Array<LiveControlOperationResult> }>()).results;
    },
  };
}

const APP_CALL_TERMS = {
  caller: 'inbox',
  lifetimeMs: 60_000,
  maxSubscriptions: 10,
  maxConnections: 10,
};

function appCallMessage(connectionId: string, appCall: typeof APP_CALL_TERMS) {
  return { streamId: 'app', connectionId, owner: 'app:inbox', limits: LIMITS, appCall };
}

/** A connection from another app, as a relay opens it. */
async function openAppConnection(
  harness: ReturnType<typeof createHarness>,
  connectionId: string,
  appCall: typeof APP_CALL_TERMS,
) {
  const connection = harness.stub(`live:app:connection:${connectionId}`);
  const message = appCallMessage(connectionId, appCall);
  const response = await connection.fetch(jsonRequest('/connect', message));
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  await readConnected(reader);
  return {
    reader,
    async control(operations: Array<Record<string, unknown>>) {
      const result = await connection.fetch(
        jsonRequest('/control', { ...message, operations, authorizedAt: Date.now() }),
      );
      return (await result.json<{ results: Array<LiveControlOperationResult> }>()).results;
    },
  };
}

/** Records the connection each stale check goes to, and lets it through. */
function countChecks(checks: Array<string>) {
  return (name: string, request: Request) => {
    if (new URL(request.url).pathname === '/check') {
      checks.push(name);
    }
    return undefined;
  };
}

async function openConnections(
  harness: ReturnType<typeof createHarness>,
  count: number,
  limits: LiveLimits = PARTS_LIMITS,
  owner = 'user:1',
) {
  const connections = [];
  for (let index = 0; index < count; index++) {
    const connection = await openConnection(harness, `connection-${index}`, owner, limits);
    expect((await connection.control([subscribe('post:12')]))[0].ok).toBe(true);
    connections.push(connection);
  }
  return connections;
}

async function flushMicrotasks(count = 10): Promise<void> {
  for (let index = 0; index < count; index++) {
    await Promise.resolve();
  }
}

/** Checks that all throw or return the same value, as with a permission lookup they share. */
function throwsShared(value: unknown): () => never {
  return () => {
    throw value;
  };
}

function returnsShared(value: unknown): () => unknown {
  return () => value;
}

/** Each check throws its own exception, with the one response they share. */
function wrapsShared(res: Response): () => never {
  return () => {
    throw new HTTPException(403, { res });
  };
}

describe('forwardLiveStream', () => {
  it('forwards only approved operations with their generation and restores every result in order', async () => {
    const operations = [
      { kind: 'subscribe', id: 'a', topic: 'public', resume: 'cursor', since: 1000 },
      { kind: 'subscribe', id: 'b', topic: 'other' },
      { kind: 'subscribe', id: 'c', topic: '' },
      { kind: 'unsubscribe', id: 'd' },
    ];
    const request = new Request('https://host/live?ignored=1', {
      method: 'POST',
      headers: { cookie: 'private' },
      body: JSON.stringify({ connectionId: 'test-client-connection', generation: 2, operations }),
    });
    const fetch = vi.fn(async (req: Request) => {
      expect(req.headers.has('cookie')).toBe(false);
      expect(req.url).toBe('https://host/live');
      expect(await req.json()).toEqual({
        connectionId: 'test-client-connection',
        generation: 2,
        operations: [operations[0], operations[3]],
      });
      return Response.json({
        accepted: true,
        connectionId: 'test-client-connection',
        results: [
          { kind: 'subscribe', id: 'a', ok: true, missed: true, cursor: 'now' },
          { kind: 'unsubscribe', id: 'd', ok: true },
        ],
      });
    });
    const response = await forwardLiveStream(request, {
      fetch,
      authorize: (topic) =>
        topic !== 'public' ? new Response('Denied', { status: 403 }) : undefined,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(await response.json()).toMatchObject({
      accepted: true,
      results: [
        { id: 'a', ok: true, missed: true, cursor: 'now' },
        { id: 'b', ok: false, error: { code: 'FORBIDDEN' } },
        { id: 'c', ok: false, error: { code: 'INVALID_TOPIC' } },
        { id: 'd', ok: true },
      ],
    });
  });
  it('keeps a check that fails to its own topic and forwards the others', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const response = await forwardLiveStream(
      jsonRequest('/live', {
        connectionId: 'test-client-connection',
        operations: ['down', 'throws', 'public'].map((topic) => ({
          kind: 'subscribe',
          id: topic,
          topic,
        })),
      }),
      {
        authorize(topic) {
          if (topic === 'throws') {
            throw new Error('secret detail');
          }
          return topic === 'down' ? new Response('secret detail', { status: 502 }) : undefined;
        },
        fetch: async (upstream) => {
          const { connectionId, operations } = await upstream.json<{
            connectionId: string;
            operations: Array<{ id: string }>;
          }>();
          const results = operations.map(({ id }) => ({ ok: true, kind: 'subscribe', id }));
          return Response.json({ accepted: true, connectionId, results });
        },
      },
    );
    const error = (message: string) => ({ code: 'INTERNAL_ERROR', message });
    expect(await response.json()).toEqual({
      accepted: true,
      connectionId: 'test-client-connection',
      results: [
        {
          ok: false,
          kind: 'subscribe',
          id: 'down',
          error: error('live: checking this topic failed with status 502.'),
        },
        { ok: false, kind: 'subscribe', id: 'throws', error: error('live: internal error.') },
        { ok: true, kind: 'subscribe', id: 'public' },
      ],
    });
  });

  const denied = () => new Response('Ask an editor', { status: 403 });
  it.each<[string, () => unknown, code: string]>([
    ['throws a shared 403', throwsShared(new HTTPException(403, { res: denied() })), 'FORBIDDEN'],
    [
      'throws a shared 503',
      throwsShared(new HTTPException(503, { res: denied() })),
      'INTERNAL_ERROR',
    ],
    ['throws a shared Response', throwsShared(denied()), 'FORBIDDEN'],
    ['returns a shared Response', returnsShared(denied()), 'FORBIDDEN'],
    ['wraps a shared Response', wrapsShared(denied()), 'FORBIDDEN'],
    [
      'throws an error whose getResponse() returns an object',
      throwsShared(Object.assign(new Error('denied'), { status: 403, getResponse: () => ({}) })),
      'INTERNAL_ERROR',
    ],
    [
      'throws an error whose getResponse() throws',
      throwsShared(
        Object.assign(new Error('denied'), {
          status: 403,
          getResponse() {
            throw new Error('no response');
          },
        }),
      ),
      'INTERNAL_ERROR',
    ],
    ['throws an object without a prototype', throwsShared(Object.create(null)), 'INTERNAL_ERROR'],
    ['throws undefined', throwsShared(undefined), 'INTERNAL_ERROR'],
    ['returns an HTTPException', returnsShared(new HTTPException(403)), 'INTERNAL_ERROR'],
    ['returns false', returnsShared(false), 'INTERNAL_ERROR'],
    ['returns null', returnsShared(null), 'INTERNAL_ERROR'],
  ])(
    'forwards only the healthy topic when the check of two others %s',
    async (_name, check, code) => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => consoleError.mockRestore());
      // Dev sends the message of a thrown error, which not every thrown value has.
      __setLiveDev(true);
      onTestFinished(() => __setLiveDev(false));
      const forwarded: Array<string> = [];
      const response = await forwardLiveStream(
        jsonRequest('/live', {
          connectionId: 'test-client-connection',
          operations: ['a', 'b', 'open'].map((topic) => ({ kind: 'subscribe', id: topic, topic })),
        }),
        {
          authorize: (topic) => (topic === 'open' ? undefined : (check() as Response)),
          fetch: async (upstream) => {
            const { connectionId, operations } = await upstream.json<{
              connectionId: string;
              operations: Array<{ id: string }>;
            }>();
            forwarded.push(...operations.map(({ id }) => id));
            const results = operations.map(({ id }) => ({ ok: true, kind: 'subscribe', id }));
            return Response.json({ accepted: true, connectionId, results });
          },
        },
      );
      expect(forwarded).toEqual(['open']);
      const message = code === 'FORBIDDEN' ? 'Ask an editor' : expect.any(String);
      expect(await response.json()).toMatchObject({
        accepted: true,
        results: [
          { id: 'a', ok: false, error: { code, message } },
          { id: 'b', ok: false, error: { code, message } },
          { id: 'open', ok: true },
        ],
      });
      expect(consoleError).toHaveBeenCalledTimes(code === 'INTERNAL_ERROR' ? 1 : 0);
    },
  );

  it.each([
    ['a 403 and then a 503', [403, 503]],
    ['a 503 and then a 403', [503, 403]],
    ['a 503, a 401 and a 404', [503, 401, 404]],
  ])('keeps the status of each HTTPException when %s share a response', async (_name, statuses) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const res = new Response('Ask an editor');
    const response = await forwardLiveStream(
      jsonRequest('/live', {
        connectionId: 'test-client-connection',
        operations: statuses.map((status) => ({
          kind: 'subscribe',
          id: String(status),
          topic: String(status),
        })),
      }),
      {
        authorize(topic) {
          throw new HTTPException(Number(topic) as 403, { res });
        },
        fetch: vi.fn(),
      },
    );
    const errors: Record<number, unknown> = {
      401: { code: 'FORBIDDEN', message: 'Ask an editor' },
      403: { code: 'FORBIDDEN', message: 'Ask an editor' },
      404: { code: 'BAD_REQUEST', message: 'Ask an editor' },
      503: {
        code: 'INTERNAL_ERROR',
        message: 'live: checking this topic failed with status 503.',
      },
    };
    expect(await response.json()).toMatchObject({
      results: statuses.map((status) => ({ id: String(status), error: errors[status] })),
    });
  });

  it.each([
    [401, 'FORBIDDEN'],
    [403, 'FORBIDDEN'],
    [404, 'BAD_REQUEST'],
  ] as const)(
    'refuses a topic after an HTTPException with %i whose response was already read',
    async (status, code) => {
      const authorize = async () => {
        const res = new Response('Ask an editor');
        await res.text();
        throw new HTTPException(status, { res });
      };
      const response = await forwardLiveStream(
        jsonRequest('/live', {
          connectionId: 'test-client-connection',
          operations: [{ kind: 'subscribe', id: 'a', topic: 'a' }],
        }),
        { authorize, fetch: vi.fn() },
      );
      expect(await response.json()).toMatchObject({ results: [{ id: 'a', error: { code } }] });
    },
  );

  it('refuses a topic in each request that throws the same HTTPException', async () => {
    const denied = new HTTPException(403, { res: new Response('Ask an editor') });
    for (const id of ['first', 'second']) {
      const response = await forwardLiveStream(
        jsonRequest('/live', {
          connectionId: 'test-client-connection',
          operations: [{ kind: 'subscribe', id, topic: id }],
        }),
        {
          authorize() {
            throw denied;
          },
          fetch: vi.fn(),
        },
      );
      expect(await response.json()).toMatchObject({
        results: [{ id, error: { code: 'FORBIDDEN' } }],
      });
    }
  });

  it('refuses a topic whose check throws an HTTPException that another check returned', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const exception = new HTTPException(403, { message: 'Ask an editor' });
    const response = await forwardLiveStream(
      jsonRequest('/live', {
        connectionId: 'test-client-connection',
        operations: ['returns', 'throws'].map((topic) => ({ kind: 'subscribe', id: topic, topic })),
      }),
      {
        authorize(topic) {
          if (topic === 'returns') {
            return exception as unknown as Response;
          }
          throw exception;
        },
        fetch: vi.fn(),
      },
    );
    expect(await response.json()).toMatchObject({
      results: [
        { id: 'returns', error: { code: 'INTERNAL_ERROR' } },
        { id: 'throws', error: { code: 'FORBIDDEN', message: 'Ask an editor' } },
      ],
    });
  });

  // In Node, canceling a clone waits for its original, which nobody reads.
  it('answers when a check returns a clone of a failed response', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const original = new Response('service detail', { status: 503 });
    const response = await forwardLiveStream(
      jsonRequest('/live', {
        connectionId: 'test-client-connection',
        operations: [{ kind: 'subscribe', id: 'a', topic: 'down' }],
      }),
      { authorize: () => original.clone(), fetch: vi.fn() },
    );
    expect(await response.json()).toMatchObject({
      results: [{ ok: false, error: { code: 'INTERNAL_ERROR' } }],
    });
  });

  it('keeps only the connection ID when opening and stops malformed or oversized requests locally', async () => {
    const fetch = vi.fn(async (req: Request) => new Response(req.url));
    const options = { authorize: vi.fn(), fetch, maxOperationsPerControlRequest: 1 };
    const opened = await forwardLiveStream(
      new Request('https://host/app?graph=x&connectionId=test-client-connection'),
      options,
    );
    expect(await opened.text()).toBe('https://host/app?connectionId=test-client-connection');
    expect((await forwardLiveStream(new Request('https://host/app'), options)).status).toBe(400);
    expect(
      (
        await forwardLiveStream(
          jsonRequest('/live', { connectionId: 'test-client-connection', operations: [{}, {}] }),
          options,
        )
      ).status,
    ).toBe(413);
    expect(options.authorize).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });
});

it.each([401, 403, 413])(
  'preserves middleware refusals from a remote stream (%i)',
  async (status) => {
    const request = jsonRequest('/live', {
      connectionId: 'test-connection-id',
      operations: [{ kind: 'subscribe', id: 'a', topic: 'public' }],
    });
    const response = await forwardLiveStream(request, {
      authorize: () => {},
      fetch: async () => new Response('Private detail', { status }),
    });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({
      accepted: false,
      error: { code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'FORBIDDEN' },
    });
  },
);
