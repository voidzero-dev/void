import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { connectLiveStream, LiveSubscriptionError } from '../../src/runtime/live/client.ts';
import type {
  ConnectLiveStreamOptions,
  LiveConnectionStatus,
  LiveSubscriptionStatus,
} from '../../src/runtime/live/client.ts';
import { MockEventSource } from '../helpers/mock-event-source.ts';

const originalLocation = (globalThis as { location?: unknown }).location;

describe('connectLiveStream', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('location', { href: 'https://void.test/page' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    (globalThis as { location?: unknown }).location = originalLocation;
  });

  it('opens one EventSource and sends subscribe after open', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        accepted: true,
        connectionId: 'connection',
        results: [{ ok: true, kind: 'subscribe', id: 'post-card', topic: 'post:12' }],
      }),
    );
    const live = openLive(fetchMock, { withCredentials: true });

    const pending = live.subscribe({ id: 'post-card', topic: 'post:12' });
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    const source = MockEventSource.instances[0];
    expect(source.url).toContain('/live?connectionId=');
    expect(source.options?.withCredentials).toBe(true);

    openStream(source);
    await pending;

    expect(fetchMock).toHaveBeenCalledWith('/live', {
      method: 'POST',
      headers: expect.any(Headers),
      credentials: 'include',
      body: expect.stringContaining('"topic":"post:12"'),
      signal: expect.any(AbortSignal),
    });
  });

  it('rejects a subscribe waiting for the initial open when closed', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const live = openLive(fetchMock);

    const pending = live.subscribe({ id: 'post-card', topic: 'post:12' });
    await Promise.resolve();
    const source = MockEventSource.instances[0];

    live.close();

    await expect(pending).rejects.toThrow('live: stream is closed.');
    expect(source.closed).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('routes message envelopes by subscription id and unsubscribes individually', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const handler = vi.fn();
    const live = openLive(fetchMock);
    const unsubscribe = live.subscribe({ id: 'comments', topic: 'comment:2323', onEvent: handler });
    const source = await emitOpen();
    await unsubscribe;

    source.emit(
      'message',
      JSON.stringify({ subscriptionId: 'comments', topic: 'comment:2323', data: { ok: true } }),
    );
    expect(handler).toHaveBeenCalledWith({
      subscriptionId: 'comments',
      topic: 'comment:2323',
      data: { ok: true },
    });

    await (
      await unsubscribe
    )();
    expect(fetchMock).toHaveBeenLastCalledWith('/live', {
      method: 'POST',
      headers: expect.any(Headers),
      credentials: 'same-origin',
      body: expect.stringContaining('"kind":"unsubscribe"'),
      signal: expect.any(AbortSignal),
    });
  });

  it('routes events that arrive before the subscribe control ack resolves', async () => {
    const handler = vi.fn();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      MockEventSource.instances[0].emit(
        'message',
        JSON.stringify({
          subscriptionId: 'comments',
          topic: 'comment:2323',
          data: { early: true },
        }),
      );
      return ackAll(init);
    });
    const live = openLive(fetchMock);

    const unsubscribe = live.subscribe({ id: 'comments', topic: 'comment:2323', onEvent: handler });
    await emitOpen();
    await unsubscribe;

    expect(handler).toHaveBeenCalledWith({
      subscriptionId: 'comments',
      topic: 'comment:2323',
      data: { early: true },
    });
  });

  it('routes replacement events to the replacement handler before the control ack resolves', async () => {
    const oldHandler = vi.fn();
    const newHandler = vi.fn();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations[0]?.topic === 'post:13') {
        MockEventSource.instances[0].emit(
          'message',
          JSON.stringify({ subscriptionId: 'card', topic: 'post:13', data: { early: true } }),
        );
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock);

    const first = live.subscribe({ id: 'card', topic: 'post:12', onEvent: oldHandler });
    await emitOpen();
    await first;

    const second = live.subscribe({ id: 'card', topic: 'post:13', onEvent: newHandler });
    await second;

    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).toHaveBeenCalledWith({
      subscriptionId: 'card',
      topic: 'post:13',
      data: { early: true },
    });
  });

  it('keeps per-operation subscribe failures isolated in one control batch', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      Response.json({
        accepted: true,
        connectionId: controlBody(init).connectionId,
        results: [
          { ok: true, kind: 'subscribe', id: 'post-card', topic: 'post:12' },
          {
            ok: false,
            kind: 'subscribe',
            id: 'private-card',
            error: { code: 'FORBIDDEN', message: 'Forbidden' },
          },
        ],
      }),
    );
    const postHandler = vi.fn();
    const privateHandler = vi.fn();
    const live = openLive(fetchMock);

    const post = live.subscribe({ id: 'post-card', topic: 'post:12', onEvent: postHandler });
    const privatePost = live.subscribe({
      id: 'private-card',
      topic: 'post:private',
      onEvent: privateHandler,
    });
    const source = await emitOpen();

    await expect(post).resolves.toEqual(expect.any(Function));
    await expect(privatePost).rejects.toThrow('Forbidden');

    source.emit(
      'message',
      JSON.stringify({ subscriptionId: 'post-card', topic: 'post:12', data: { ok: true } }),
    );
    source.emit(
      'message',
      JSON.stringify({ subscriptionId: 'private-card', topic: 'post:private', data: {} }),
    );

    expect(postHandler).toHaveBeenCalledTimes(1);
    expect(privateHandler).not.toHaveBeenCalled();
  });

  it('unsubscribes the previous subscription when its replacement is refused', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = controlBody(init);
      const operation = body.operations[0];
      if (operation.topic !== 'post:blocked') {
        return ackAll(init);
      }
      return Response.json({
        accepted: true,
        connectionId: body.connectionId,
        results: [
          {
            ok: false,
            kind: 'subscribe',
            id: operation.id,
            error: { code: 'FORBIDDEN', message: 'Forbidden' },
          },
        ],
      });
    });
    const oldHandler = vi.fn();
    const newHandler = vi.fn();
    const live = openLive(fetchMock);

    const first = live.subscribe({ id: 'card', topic: 'post:12', onEvent: oldHandler });
    const source = await emitOpen();
    await first;

    await expect(
      live.subscribe({ id: 'card', topic: 'post:blocked', onEvent: newHandler }),
    ).rejects.toThrow('Forbidden');

    source.emit(
      'message',
      JSON.stringify({ subscriptionId: 'card', topic: 'post:12', data: { ok: true } }),
    );

    // Replacing removed the old one, and the server's copy of it is unsubscribed.
    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).not.toHaveBeenCalled();
    await flushMicrotasks(20);
    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations)).toEqual([
      [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      [{ kind: 'subscribe', id: 'card', topic: 'post:blocked' }],
      [{ kind: 'unsubscribe', id: 'card' }],
    ]);
    expect(source.closed).toBe(true);
  });

  it('does not let stale unsubscribe functions remove replacement subscriptions', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const oldHandler = vi.fn();
    const newHandler = vi.fn();
    const live = openLive(fetchMock);

    const firstUnsubscribe = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onEvent: oldHandler,
    });
    const source = await emitOpen();
    const unsubscribeOld = await firstUnsubscribe;
    await flushMicrotasks();

    const secondUnsubscribe = live.subscribe({
      id: 'card',
      topic: 'post:13',
      onEvent: newHandler,
    });
    const unsubscribeNew = await secondUnsubscribe;
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await unsubscribeOld();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    source.emit(
      'message',
      JSON.stringify({ subscriptionId: 'card', topic: 'post:13', data: { ok: true } }),
    );
    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).toHaveBeenCalledTimes(1);

    await unsubscribeNew();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not let stale unsubscribe functions race in-flight replacements', async () => {
    let resolveReplacement: ((value: Response | PromiseLike<Response>) => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations[0]?.topic === 'post:13') {
        return await new Promise<Response>((resolve) => {
          resolveReplacement = resolve;
        });
      }
      return ackAll(init);
    });
    const oldHandler = vi.fn();
    const newHandler = vi.fn();
    const live = openLive(fetchMock);

    const firstUnsubscribe = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onEvent: oldHandler,
    });
    const source = await emitOpen();
    const unsubscribeOld = await firstUnsubscribe;

    const secondUnsubscribe = live.subscribe({
      id: 'card',
      topic: 'post:13',
      onEvent: newHandler,
    });
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await unsubscribeOld();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveReplacement!(
      Response.json({
        accepted: true,
        connectionId: 'connection',
        results: [{ ok: true, kind: 'subscribe', id: 'card', topic: 'post:13' }],
      }),
    );
    const unsubscribeNew = await secondUnsubscribe;

    source.emit(
      'message',
      JSON.stringify({ subscriptionId: 'card', topic: 'post:13', data: { ok: true } }),
    );
    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).toHaveBeenCalledTimes(1);

    await unsubscribeNew();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('serializes control requests while a previous flush is in flight', async () => {
    let resolveReplacement: ((value: Response | PromiseLike<Response>) => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations[0]?.topic === 'post:13') {
        return await new Promise<Response>((resolve) => {
          resolveReplacement = resolve;
        });
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock);

    const first = live.subscribe({ id: 'card', topic: 'post:12' });
    await emitOpen();
    await first;
    await flushMicrotasks();

    const replacement = live.subscribe({ id: 'card', topic: 'post:13' });
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const newest = live.subscribe({ id: 'card', topic: 'post:14' });
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveReplacement!(
      Response.json({
        accepted: true,
        connectionId: 'connection',
        results: [{ ok: true, kind: 'subscribe', id: 'card', topic: 'post:13' }],
      }),
    );
    await replacement;
    await newest;

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[1][1]?.body)).toContain('"topic":"post:13"');
    expect(String(fetchMock.mock.calls[2][1]?.body)).toContain('"topic":"post:14"');
  });

  it('keeps a subscription whose unsubscribe failed and restores it over a new stream', async () => {
    vi.useFakeTimers();
    let failUnsubscribe = true;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (failUnsubscribe && controlBody(init).operations[0]?.kind === 'unsubscribe') {
        failUnsubscribe = false;
        throw new TypeError('Failed to fetch');
      }
      return ackAll(init);
    });
    const handler = vi.fn();
    const live = openLive(fetchMock, { retryDelay: 25 });
    const { signal } = new AbortController();
    const subscribe = live.subscribe({ id: 'card', topic: 'post:12', onEvent: handler, signal });
    const source = await emitOpen();
    const unsubscribe = await subscribe;

    await expect(unsubscribe()).rejects.toThrow('Failed to fetch');
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    // The server's view is unknown, so the client starts over on a new stream and restores it.
    expect(source.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(40);
    const reopened = MockEventSource.instances[1];
    openStream(reopened);
    await flushMicrotasks(20);
    reopened.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'post:12', data: 1 }));
    expect(handler.mock.calls).toEqual([[{ subscriptionId: 'card', topic: 'post:12', data: 1 }]]);

    await unsubscribe();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);

    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations)).toEqual([
      [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      [{ kind: 'unsubscribe', id: 'card' }],
      [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      [{ kind: 'unsubscribe', id: 'card' }],
    ]);
    expect(reopened.closed).toBe(true);
    reopened.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'post:12', data: 2 }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('sends one unsubscribe for concurrent calls, which all settle on its response', async () => {
    let resolveUnsubscribe: (() => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations[0]?.kind === 'unsubscribe') {
        return new Promise<Response>((resolve) => {
          resolveUnsubscribe = () => resolve(ackAll(init));
        });
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock);
    const subscribe = live.subscribe({ id: 'card', topic: 'post:12' });
    const source = await emitOpen();
    const unsubscribe = await subscribe;

    const settled: Array<string> = [];
    const first = unsubscribe().then(() => settled.push('first'));
    const second = unsubscribe().then(() => settled.push('second'));
    await flushMicrotasks(20);
    expect(settled).toEqual([]);
    expect(source.closed).toBe(false);

    resolveUnsubscribe!();
    await Promise.all([first, second]);
    await unsubscribe();

    expect(settled).toEqual(['first', 'second']);
    expect(source.closed).toBe(true);

    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations)).toEqual([
      [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      [{ kind: 'unsubscribe', id: 'card' }],
    ]);
  });

  it('keeps a replacement subscribed while the previous unsubscribe is in flight', async () => {
    let resolveUnsubscribe: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations[0]?.kind === 'unsubscribe') {
        return new Promise<Response>((resolve) => {
          resolveUnsubscribe = () => resolve(ackAll(init));
        });
      }
      return ackAll(init);
    });
    const handler = vi.fn();
    const live = openLive(fetchMock);
    const first = live.subscribe({ id: 'card', topic: 'post:12' });
    const source = await emitOpen();
    const unsubscribeOld = await first;

    const unsubscribing = unsubscribeOld();
    await flushMicrotasks();
    const replacement = live.subscribe({ id: 'card', topic: 'post:13', onEvent: handler });
    resolveUnsubscribe!(new Response());
    await unsubscribing;
    await replacement;

    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations)).toEqual([
      [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      [{ kind: 'unsubscribe', id: 'card' }],
      [{ kind: 'subscribe', id: 'card', topic: 'post:13' }],
    ]);
    expect(source.closed).toBe(false);
    source.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'post:13', data: 1 }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('finishes an unsubscribe when the stream drops while it is out', async () => {
    vi.useFakeTimers();
    let failUnsubscribe: ((error: Error) => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations[0]?.kind === 'unsubscribe') {
        return new Promise<Response>((_resolve, reject) => {
          failUnsubscribe = reject;
        });
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock, { retryDelay: 25 });
    const card = live.subscribe({ id: 'card', topic: 'post:12' });
    const firstSource = await emitOpen();
    const unsubscribe = await card;

    const unsubscribing = unsubscribe();
    await flushMicrotasks();
    // The server forgets a connection's subscriptions with its stream.
    firstSource.emit('error', new Event('error'));
    await expect(unsubscribing).resolves.toBeUndefined();
    failUnsubscribe!(new Error('live: connection is not open.'));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(MockEventSource.instances).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reconnects and resubscribes active subscriptions with lastEventId', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const live = openLive(fetchMock, { retryDelay: 25 });
    const unsubscribe = live.subscribe({ id: 'post-card', topic: 'post:12', lastEventId: 'v1' });
    const firstSource = await emitOpen();
    await unsubscribe;

    firstSource.emit(
      'message',
      JSON.stringify({ subscriptionId: 'post-card', topic: 'post:12', eventId: 'v2', data: {} }),
    );
    firstSource.emit('error', new Event('error'));
    expect(firstSource.closed).toBe(true);

    await vi.advanceTimersByTimeAsync(30);
    const secondSource = MockEventSource.instances[1];
    openStream(secondSource);
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchMock).toHaveBeenLastCalledWith('/live', {
      method: 'POST',
      headers: expect.any(Headers),
      credentials: 'same-origin',
      body: expect.stringContaining('"lastEventId":"v2"'),
      signal: expect.any(AbortSignal),
    });
  });

  it('sends a subscribe made during a reconnect with the restore', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const live = openLive(fetchMock, { retryDelay: 25 });
    const first = live.subscribe({ id: 'post-card', topic: 'post:12', lastEventId: 'v1' });
    const firstSource = await emitOpen();
    await first;
    await flushMicrotasks();

    firstSource.emit(
      'message',
      JSON.stringify({ subscriptionId: 'post-card', topic: 'post:12', eventId: 'v2', data: {} }),
    );
    firstSource.emit('error', new Event('error'));

    const second = live.subscribe({ id: 'comments', topic: 'comment:2323' });
    await vi.advanceTimersByTimeAsync(30);
    expect(MockEventSource.instances).toHaveLength(2);
    openStream(MockEventSource.instances[1]);
    await second;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(controlBody(fetchMock.mock.calls[1][1]).operations).toEqual([
      { kind: 'subscribe', id: 'post-card', topic: 'post:12', lastEventId: 'v2' },
      { kind: 'subscribe', id: 'comments', topic: 'comment:2323' },
    ]);
  });
});

describe('connectLiveStream status, retries and hidden tabs', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal('location', { href: 'https://void.test/page' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    (globalThis as { location?: unknown }).location = originalLocation;
  });

  it('reports each stream transition once across subscriptions and reconnects', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const statuses: Array<LiveConnectionStatus> = [];
    const live = openLive(async (_url: string, init?: RequestInit) => ackAll(init), {
      onStatus: (status) => statuses.push(status),
    });
    expect(statuses).toEqual([]);
    const pending = live.subscribe({ id: 'card', topic: 'post:12' });
    const source = await emitOpen();
    const remove = await pending;
    const removeOther = await live.subscribe({ id: 'other', topic: 'post:13' });
    const retryAt = Date.now() + 500;
    source.emit('error', new Event('error'));
    expect(statuses.at(-1)).toEqual({ state: 'retrying', retryAt });
    await vi.advanceTimersByTimeAsync(500);
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(20);
    await remove();
    expect(statuses.at(-1)).toEqual({ state: 'open' });
    await removeOther();
    live.close();
    expect(statuses).toEqual([
      { state: 'connecting' },
      { state: 'open' },
      { state: 'retrying', retryAt },
      { state: 'connecting' },
      { state: 'open' },
      { state: 'closed' },
    ]);
  });

  it('keeps subscribing if the connection status callback throws', async () => {
    const onError = vi.fn();
    const error = new Error('callback failed');
    const live = openLive(async (_url: string, init?: RequestInit) => ackAll(init), {
      onError,
      onStatus: ({ state }) => {
        if (state === 'open') {
          throw error;
        }
      },
    });
    const pending = live.subscribe({ id: 'card', topic: 'post:12' });
    await emitOpen();
    const unsubscribe = await pending;
    expect(onError).toHaveBeenCalledExactlyOnceWith(error);
    await unsubscribe();
  });

  it('can close from the connecting callback without leaving listeners behind', async () => {
    const page = new FakeDocument();
    vi.stubGlobal('document', page);
    const live = openLive(vi.fn(), {
      onStatus: ({ state }) => {
        if (state === 'connecting') {
          live.close();
        }
      },
    });
    const pending = live.subscribe({ id: 'card', topic: 'post:12' });
    expect(MockEventSource.instances).toHaveLength(0);
    await expect(pending).rejects.toThrow('closed');
    expect(page.listeners.size).toBe(0);
  });

  it('reports connecting, then live, and resolves when the server accepts', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock);

    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onStatus: (status) => statuses.push(status),
    });
    expect(statuses).toEqual([{ state: 'connecting' }]);
    await emitOpen();
    await pending;

    expect(statuses).toEqual([{ state: 'connecting' }, { state: 'live', missed: false }]);
  });

  it('rejects with LiveSubscriptionError when the server refuses', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      refuseAll(init, 'FORBIDDEN', 'Forbidden'),
    );
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock);

    const pending = live.subscribe({
      id: 'card',
      topic: 'post:private',
      onStatus: (status) => statuses.push(status),
    });
    await emitOpen();

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(LiveSubscriptionError);
    expect(error).toMatchObject({ code: 'FORBIDDEN', retryable: false, message: 'Forbidden' });
    expect(statuses.at(-1)).toEqual({ state: 'refused', error });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a full topic with backoff and resolves once it is accepted', async () => {
    vi.useFakeTimers();
    let full = 2;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      full-- > 0 ? refuseAll(init, 'TOPIC_FULL', 'Topic is full') : ackAll(init),
    );
    const statuses: Array<LiveSubscriptionStatus> = [];
    const onStatus = vi.fn();
    const live = openLive(fetchMock, { retryDelay: 1000, onStatus });
    let settled = false;

    const pending = live
      .subscribe({ id: 'card', topic: 'post:12', onStatus: (status) => statuses.push(status) })
      .finally(() => {
        settled = true;
      });
    await emitOpen();
    await flushMicrotasks(20);

    const retrying = statuses.at(-1);
    expect(retrying).toMatchObject({
      state: 'retrying',
      error: { code: 'TOPIC_FULL', retryable: true },
    });
    const firstDelay = (retrying as { retryAt: number }).retryAt - Date.now();
    expect(firstDelay).toBeGreaterThanOrEqual(0);
    expect(firstDelay).toBeLessThanOrEqual(1000);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(firstDelay);
    const second = statuses.at(-1) as { state: string; retryAt: number };
    expect(second.state).toBe('retrying');
    // The limit doubles.
    expect(second.retryAt - Date.now()).toBeLessThanOrEqual(2000);

    await vi.advanceTimersByTimeAsync(2400);
    await pending;
    expect(statuses.at(-1)).toEqual({ state: 'live', missed: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onStatus.mock.calls).toEqual([[{ state: 'connecting' }], [{ state: 'open' }]]);
  });

  it('still backs off when retryDelay is 0', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      refuseAll(init, 'INTERNAL_ERROR', 'Boom'),
    );
    const live = openLive(fetchMock, { retryDelay: 0 });

    void live.subscribe({ id: 'card', topic: 'post:12' }).catch(() => {});
    await emitOpen();
    await vi.advanceTimersByTimeAsync(1000);

    // Delays double from 1 ms, so a second of failures makes about ten requests, not thousands.
    expect(fetchMock.mock.calls.length).toBeLessThan(15);
    live.close();
  });

  it('treats a failed control request as a lost connection and reconnects', async () => {
    vi.useFakeTimers();
    let fail = true;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (fail) {
        fail = false;
        throw new TypeError('Failed to fetch');
      }
      return ackAll(init);
    });
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock, { retryDelay: 100 });

    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onStatus: (status) => statuses.push(status),
    });
    await emitOpen();
    await flushMicrotasks(20);
    expect(statuses.at(-1)).toMatchObject({
      state: 'retrying',
      error: { code: 'CONNECTION_CLOSED', message: 'Failed to fetch' },
    });

    expect(MockEventSource.instances[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(400);
    openStream(MockEventSource.instances[1]);
    await pending;
    expect(statuses.at(-1)).toEqual({ state: 'live', missed: false });
  });

  it('stops retrying and rejects with the abort reason when the signal aborts', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      controlBody(init).operations[0].kind === 'subscribe'
        ? refuseAll(init, 'TOPIC_FULL', 'Topic is full')
        : ackAll(init),
    );
    const controller = new AbortController();
    const live = openLive(fetchMock, { retryDelay: 100 });

    const pending = live.subscribe({ id: 'card', topic: 'post:12', signal: controller.signal });
    const source = await emitOpen();
    await flushMicrotasks(20);
    controller.abort(new Error('unmounted'));

    await expect(pending).rejects.toThrow('unmounted');
    await vi.advanceTimersByTimeAsync(60_000);
    const kinds = fetchMock.mock.calls.map(([, init]) => controlBody(init).operations[0].kind);
    // The server never held it, so there is nothing to unsubscribe.
    expect(kinds).toEqual(['subscribe']);
    expect(source.closed).toBe(true);
  });

  it('releases shared abort listeners on replacement, unsubscribe, refusal and close', async () => {
    const { signal } = new AbortController();
    const live = openLive(
      async (_url: string, init?: RequestInit) =>
        controlBody(init).operations[0].topic === 'private'
          ? refuseAll(init, 'FORBIDDEN', 'Forbidden')
          : ackAll(init),
      { keepOpen: true },
    );
    const subscribe = (topic: string) => live.subscribe({ id: 'card', topic, signal });
    const first = subscribe('post:12');
    await emitOpen();
    await first;
    const unsubscribe = await subscribe('post:13');
    expect(getEventListeners(signal, 'abort')).toHaveLength(1);
    await unsubscribe();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    await expect(subscribe('private')).rejects.toThrow('Forbidden');
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    await subscribe('post:14');
    live.close();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
  });

  it('rejects with a null abort reason while connecting', async () => {
    const controller = new AbortController();
    const live = openLive(vi.fn());
    const pending = live.subscribe({ id: 'card', topic: 'post:12', signal: controller.signal });
    controller.abort(null);
    await expect(pending).rejects.toBeNull();
  });

  it('rejects at once for a signal that has already aborted', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const live = openLive(fetchMock);

    await expect(
      live.subscribe({ id: 'card', topic: 'post:12', signal: AbortSignal.abort('gone') }),
    ).rejects.toBe('gone');
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it('reports a revoked subscription as refused and drops its events', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const onEvent = vi.fn();
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock);
    const pending = live.subscribe({
      id: 'card',
      topic: 'team:1',
      onEvent,
      onStatus: (status) => statuses.push(status),
    });
    const source = await emitOpen();
    await pending;

    source.emit(
      'revoked',
      JSON.stringify({ subscriptionId: 'card', topic: 'team:1', code: 'REVOKED' }),
    );
    source.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'team:1', data: 1 }));

    expect(statuses.at(-1)).toMatchObject({
      state: 'refused',
      error: { code: 'REVOKED', retryable: false },
    });
    expect(onEvent).not.toHaveBeenCalled();
    await flushMicrotasks();
    expect(source.closed).toBe(true);
  });

  it('resumes from the last cursor after a reconnect and reports missed events', async () => {
    vi.useFakeTimers();
    let missed = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const response = ackAll(init, { cursor: 'abc:1', missed });
      return response;
    });
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock, { retryDelay: 25 });
    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onStatus: (status) => statuses.push(status),
    });
    const first = await emitOpen();
    await pending;
    first.emit(
      'message',
      JSON.stringify({ subscriptionId: 'card', topic: 'post:12', cursor: 'abc:4', data: 1 }),
    );

    missed = true;
    first.emit('error', new Event('error'));
    expect(statuses.at(-1)).toMatchObject({
      state: 'retrying',
      error: { code: 'CONNECTION_CLOSED' },
    });
    await vi.advanceTimersByTimeAsync(30);
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(20);

    expect(controlBody(fetchMock.mock.calls.at(-1)?.[1]).operations).toEqual([
      { kind: 'subscribe', id: 'card', topic: 'post:12', resume: 'abc:4' },
    ]);
    expect(statuses.at(-1)).toEqual({ state: 'live', missed: true });
  });

  it('sends since until it has been live, also after a refusal and a dropped stream, then resume', async () => {
    vi.useFakeTimers();
    const answers = [
      (init?: RequestInit) => refuseAll(init, 'TOPIC_FULL', 'Topic is full'),
      () => new Promise<Response>(() => {}),
      (init?: RequestInit) => ackAll(init, { cursor: 'abc:1', missed: true }),
      (init?: RequestInit) => ackAll(init, { cursor: 'abc:1', missed: false }),
    ];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => answers.shift()!(init));
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock, { retryDelay: 25 });
    onTestFinished(() => live.close());
    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      since: 1000,
      onStatus: (status) => statuses.push(status),
    });
    await emitOpen();
    await vi.advanceTimersByTimeAsync(30);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The stream drops while the retry is out, so nobody knows whether the server placed it.
    MockEventSource.instances[0].emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(60);
    openStream(MockEventSource.instances[1]);
    await pending;
    expect(statuses.at(-1)).toEqual({ state: 'live', missed: true });

    MockEventSource.instances[1].emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(60);
    openStream(MockEventSource.instances[2]);
    await flushMicrotasks(20);
    expect(statuses.at(-1)).toEqual({ state: 'live', missed: false });

    const sent = fetchMock.mock.calls.map(([, init]) => controlBody(init).operations);
    const first = [{ kind: 'subscribe', id: 'card', topic: 'post:12', since: 1000 }];
    const resumed = [{ kind: 'subscribe', id: 'card', topic: 'post:12', resume: 'abc:1' }];
    expect(sent).toEqual([first, first, first, resumed]);
  });

  it('reports missed when an older server leaves out the answer to since, and only then', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      ackAll(init, { cursor: 'abc:1' }),
    );
    const statuses: Record<string, Array<LiveSubscriptionStatus>> = { since: [], plain: [] };
    const live = openLive(fetchMock);
    onTestFinished(() => live.close());
    const pending = Promise.all(
      Object.entries(statuses).map(([id, log]) =>
        live.subscribe({
          id,
          topic: 'post:12',
          since: id === 'since' ? 0 : undefined,
          onStatus: (status) => log.push(status),
        }),
      ),
    );
    await emitOpen();
    await pending;
    expect(statuses.since.at(-1)).toEqual({ state: 'live', missed: true });
    expect(statuses.plain.at(-1)).toEqual({ state: 'live', missed: false });
    expect(controlBody(fetchMock.mock.calls[0]?.[1]).operations).toEqual([
      { kind: 'subscribe', id: 'since', topic: 'post:12', since: 0 },
      { kind: 'subscribe', id: 'plain', topic: 'post:12' },
    ]);
  });

  it('sends the since of each subscription that reuses an id, or none', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      ackAll(init, { cursor: 'abc:1', missed: false }),
    );
    const live = openLive(fetchMock);
    onTestFinished(() => live.close());
    const first = live.subscribe({ id: 'card', topic: 'post:12', since: 1000 });
    await emitOpen();
    await first;
    await live.subscribe({ id: 'card', topic: 'post:12', since: 2000 });
    await live.subscribe({ id: 'card', topic: 'post:12' });
    expect(fetchMock.mock.calls.flatMap(([, init]) => controlBody(init).operations)).toEqual([
      { kind: 'subscribe', id: 'card', topic: 'post:12', since: 1000 },
      { kind: 'subscribe', id: 'card', topic: 'post:12', since: 2000 },
      { kind: 'subscribe', id: 'card', topic: 'post:12' },
    ]);
  });

  it('reports missed when the notice arrives before the subscribe answer', async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      await answered;
      return ackAll(init, { cursor: 'abc:1' });
    });
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock);
    const pending = live.subscribe({
      id: 'card',
      topic: 'inbox:presence',
      onStatus: (status) => statuses.push(status),
    });
    const source = await emitOpen();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // The stream and the answer are separate responses, so either can come first.
    source.emit('missed', JSON.stringify({ subscriptionId: 'card', topic: 'inbox:presence' }));
    answer();
    await pending;
    await flushMicrotasks();
    expect(statuses).toEqual([{ state: 'connecting' }, { state: 'live', missed: true }]);
  });

  it('keeps a newer cursor from an event that arrived before the subscribe answer', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      MockEventSource.instances
        .at(-1)
        ?.emit(
          'message',
          JSON.stringify({ subscriptionId: 'card', topic: 'post:12', cursor: 'abc:5', data: 1 }),
        );
      return ackAll(init, { cursor: 'abc:4', missed: false });
    });
    const live = openLive(fetchMock, { retryDelay: 25 });
    const pending = live.subscribe({ id: 'card', topic: 'post:12' });
    const first = await emitOpen();
    await pending;

    first.emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(30);
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(20);

    expect(controlBody(fetchMock.mock.calls.at(-1)?.[1]).operations[0]).toMatchObject({
      resume: 'abc:5',
    });
  });

  it('does not resubscribe a subscription whose unsubscribe finished during a reconnect', async () => {
    vi.useFakeTimers();
    let releaseUnsubscribe: (() => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations.some((op) => op.kind === 'unsubscribe')) {
        await new Promise<void>((resolve) => {
          releaseUnsubscribe = resolve;
        });
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock, { retryDelay: 25, keepOpen: true });
    const pending = live.subscribe({ id: 'card', topic: 'post:12' });
    const first = await emitOpen();
    const unsubscribe = await pending;

    const unsubscribed = unsubscribe();
    await flushMicrotasks(20);
    first.emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(30);
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(20);
    releaseUnsubscribe?.();
    await unsubscribed;
    await flushMicrotasks(20);

    const subscribes = fetchMock.mock.calls.flatMap(([, init]) =>
      controlBody(init).operations.filter((op) => op.kind === 'subscribe'),
    );
    expect(subscribes).toHaveLength(1);
  });

  it('backs off between failed reconnects and starts over once the restore succeeds', async () => {
    vi.useFakeTimers();
    // Halfway through each random delay, so every delay is half its limit.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock, { retryDelay: 1000 });
    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onStatus: (status) => statuses.push(status),
    });
    const first = await emitOpen();
    await pending;

    first.emit('error', new Event('error'));
    const delays: Array<number> = [];
    for (let attempt = 0; attempt < 6; attempt++) {
      const retrying = statuses.at(-1) as Extract<LiveSubscriptionStatus, { state: 'retrying' }>;
      expect(retrying.state).toBe('retrying');
      const delay = retrying.retryAt - Date.now();
      delays.push(delay);
      await vi.advanceTimersByTimeAsync(delay);
      // Every reopen fails.
      MockEventSource.instances.at(-1)?.emit('error', new Event('error'));
    }
    const expected = [1000, 2000, 4000, 8000, 16_000, 30_000];
    expect(delays).toEqual(expected.map((limit) => limit / 2));
    expect(MockEventSource.instances).toHaveLength(7);

    const retrying = statuses.at(-1) as Extract<LiveSubscriptionStatus, { state: 'retrying' }>;
    await vi.advanceTimersByTimeAsync(retrying.retryAt - Date.now());
    openStream(MockEventSource.instances.at(-1)!);
    await flushMicrotasks(20);
    expect(statuses.at(-1)).toMatchObject({ state: 'live' });
    MockEventSource.instances.at(-1)?.emit('error', new Event('error'));
    const after = statuses.at(-1) as Extract<LiveSubscriptionStatus, { state: 'retrying' }>;
    expect(after.retryAt - Date.now()).toBeLessThanOrEqual(1200);
  });

  // A proxy or the app's own middleware answers before the stream route runs. A tab keeps trying,
  // so it recovers once its person signs in again.
  it.each([
    [401, 'Sign in first'],
    [403, 'Forbidden by policy'],
    [502, 'Bad gateway'],
  ])(
    'retries a control request answered with a plain-text %i, and says what answered',
    async (status, body) => {
      vi.useFakeTimers();
      const fetchMock = vi.fn(async () => new Response(body, { status }));
      const statuses: Array<LiveSubscriptionStatus> = [];
      const live = openLive(fetchMock);
      void live
        .subscribe({ id: 'card', topic: 'post:1', onStatus: (next) => statuses.push(next) })
        .catch(() => {});
      await emitOpen();
      await flushMicrotasks(20);
      expect(statuses.at(-1)).toMatchObject({
        state: 'retrying',
        error: {
          code: 'INTERNAL_ERROR',
          message: `live: the control request answered ${status}: ${body}`,
        },
      });
      live.close();
    },
  );

  it('resizes a control batch after a proxy returns 413 without reopening the stream', async () => {
    vi.useFakeTimers();
    const sizes: Array<number> = [];
    const live = openLive(async (_url: string, init?: RequestInit) => {
      const count = controlBody(init).operations.length;
      sizes.push(count);
      return count > 1 ? new Response(null, { status: 413 }) : ackAll(init);
    });
    const subscribed = ['a', 'b'].map((id) => live.subscribe({ id, topic: 'post:' + id }));
    await emitOpen();
    await Promise.all(subscribed);
    expect(sizes).toEqual([2, 1, 1]);
    expect(MockEventSource.instances).toHaveLength(1);
    live.close();
  });

  it('restores more subscriptions than one control request may carry', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations.length > 100) {
        return Response.json(
          {
            accepted: false,
            error: { code: 'BAD_REQUEST', message: 'live: too many operations' },
          },
          { status: 400 },
        );
      }
      return ackAll(init);
    });
    const statuses = new Map<string, LiveSubscriptionStatus>();
    const live = openLive(fetchMock, { retryDelay: 25 });
    const subscribed = Array.from({ length: 150 }, (_, index) =>
      live.subscribe({
        id: `card-${index}`,
        topic: `post:${index}`,
        onStatus: (status) => statuses.set(`card-${index}`, status),
      }),
    );
    const first = await emitOpen();
    await Promise.all(subscribed);

    first.emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(30);
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(40);

    const sizes = fetchMock.mock.calls.map(([, init]) => controlBody(init).operations.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    expect([...statuses.values()].every((status) => status.state === 'live')).toBe(true);
  });

  it('batches control requests at the limit the stream sends', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      controlBody(init).operations.length > 10
        ? Response.json(
            {
              accepted: false,
              error: { code: 'BAD_REQUEST', message: 'live: too many operations' },
            },
            { status: 400 },
          )
        : ackAll(init),
    );
    const live = openLive(fetchMock);
    const subscribed = Array.from({ length: 25 }, (_, index) =>
      live.subscribe({ id: `card-${index}`, topic: `post:${index}` }),
    );
    await Promise.resolve();
    openStream(MockEventSource.instances[0], 10);
    await Promise.all(subscribed);

    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations.length)).toEqual([
      10, 10, 5,
    ]);
  });

  it('falls back to 100 operations per request when the server never sends ready', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const live = openLive(fetchMock);
    const subscribed = Array.from({ length: 150 }, (_, index) =>
      live.subscribe({ id: `card-${index}`, topic: `post:${index}` }),
    );
    await Promise.resolve();
    // A server from before the ready event sends only a comment, which EventSource hides.
    MockEventSource.instances[0].emit('open', new Event('open'));
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(subscribed);

    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations.length)).toEqual([
      100, 50,
    ]);
  });

  it('sends a request again within a lower limit that arrives while it is out', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        // The limit arrives behind a buffering proxy, after the fallback sent its request.
        MockEventSource.instances[0].emit(
          'ready',
          JSON.stringify({ maxOperationsPerControlRequest: 10 }),
        );
      }
      return controlBody(init).operations.length > 10
        ? Response.json(
            {
              accepted: false,
              error: { code: 'BAD_REQUEST', message: 'live: too many operations' },
            },
            { status: 400 },
          )
        : ackAll(init);
    });
    const live = openLive(fetchMock);
    const subscribed = Array.from({ length: 20 }, (_, index) =>
      live.subscribe({ id: `card-${index}`, topic: `post:${index}` }),
    );
    await Promise.resolve();
    MockEventSource.instances[0].emit('open', new Event('open'));
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(subscribed);

    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations.length)).toEqual([
      20, 10, 10,
    ]);
    expect(MockEventSource.instances).toHaveLength(1);
  });

  it('retries every refused subscription on one timer, in one request', async () => {
    vi.useFakeTimers();
    let full = true;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      full ? refuseAll(init, 'TOPIC_FULL', 'Topic is full') : ackAll(init),
    );
    const statuses = new Map<string, LiveSubscriptionStatus>();
    const live = openLive(fetchMock, { retryDelay: 1000 });
    const first = live.subscribe({
      id: 'a',
      topic: 'post:1',
      onStatus: (status) => statuses.set('a', status),
    });
    await emitOpen();
    await flushMicrotasks(20);
    const second = live.subscribe({
      id: 'b',
      topic: 'post:2',
      onStatus: (status) => statuses.set('b', status),
    });
    await flushMicrotasks(20);

    const a = statuses.get('a') as Extract<LiveSubscriptionStatus, { state: 'retrying' }>;
    expect(a).toMatchObject({ state: 'retrying', error: { code: 'TOPIC_FULL' } });
    expect(statuses.get('b')).toEqual(a);

    full = false;
    await vi.advanceTimersByTimeAsync(a.retryAt - Date.now());
    await Promise.all([first, second]);
    expect(controlBody(fetchMock.mock.calls.at(-1)?.[1]).operations.map((op) => op.id)).toEqual([
      'a',
      'b',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  // A permission lookup times out after 31 seconds, longer than any retry waits.
  it('takes turns between topics that never failed and retries, and between retries', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.99);
    onTestFinished(() => random.mockRestore());
    const requests: Array<{ at: number; first: string; size: number }> = [];
    const start = Date.now();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { operations } = controlBody(init);
      requests.push({ at: Date.now() - start, first: operations[0].id, size: operations.length });
      if (operations.every(({ id }) => !id.startsWith('down'))) {
        return ackAll(init);
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 31_000);
      });
      return refuseAll(init, 'INTERNAL_ERROR', 'Unavailable');
    });
    const statuses: Array<string> = [];
    const live = openLive(fetchMock, { retryDelay: 1000 });
    onTestFinished(() => live.close());
    for (let index = 0; index < 300; index++) {
      live.subscribe({ id: `down:${index}`, topic: `down:${index}` }).catch(() => {});
    }
    const subscribed = live.subscribe({
      id: 'healthy',
      topic: 'healthy',
      onStatus: ({ state }) => statuses.push(state),
    });
    await emitOpen();
    await vi.advanceTimersByTimeAsync(124_000);
    expect(statuses).toEqual(['connecting', 'live']);
    await subscribed;

    // One that arrives between retries goes in the next request, without them.
    const late = live.subscribe({ id: 'late', topic: 'late' });
    await vi.advanceTimersByTimeAsync(93_000);
    await late;
    expect(requests).toEqual([
      { at: 0, first: 'down:0', size: 100 },
      { at: 31_000, first: 'down:100', size: 100 },
      { at: 62_000, first: 'down:200', size: 100 },
      // The third request left out the first retries, so they have their turn before 'healthy'.
      { at: 93_000, first: 'down:0', size: 100 },
      { at: 124_000, first: 'healthy', size: 1 },
      { at: 124_000, first: 'down:100', size: 100 },
      { at: 155_000, first: 'late', size: 1 },
      { at: 155_000, first: 'down:200', size: 100 },
      { at: 186_000, first: 'down:0', size: 100 },
      { at: 217_000, first: 'down:100', size: 100 },
    ]);
  });

  describe('while another subscription changes during every request', () => {
    /** Sends `size` operations a request. The answer waits for `respond`, after a change. */
    async function openBusy(
      size: number,
      respond: (operation: ControlBody['operations'][number], request: number) => string | null,
      change: (live: ReturnType<typeof openLive>, request: number) => void,
      before: (live: ReturnType<typeof openLive>) => void,
    ) {
      vi.useFakeTimers();
      const requests: Array<Array<string>> = [];
      const live = openLive(
        async (_url: string, init?: RequestInit) => {
          const { connectionId, operations } = controlBody(init);
          const request = requests.push(operations.map(({ topic, id }) => topic ?? `-${id}`));
          change(live, request);
          // Longer than any retry waits, so every retry is due before the next request.
          await vi.advanceTimersByTimeAsync(31_000);
          return Response.json({
            accepted: true,
            connectionId,
            results: operations.map((operation) => {
              const code = respond(operation, request);
              const { kind, id } = operation;
              return code
                ? { ok: false, kind, id, error: { code, message: code } }
                : { ok: true, kind, id };
            }),
          });
        },
        { retryDelay: 1000 },
      );
      onTestFinished(() => live.close());
      before(live);
      await Promise.resolve();
      openStream(MockEventSource.instances[0], size);
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(12));
      return requests;
    }

    const subscribe = (live: ReturnType<typeof openLive>, id: string, topic: string) => {
      live.subscribe({ id, topic }).catch(() => {});
    };
    const firstWith = (requests: Array<Array<string>>, topic: string) =>
      requests.findIndex((topics) => topics.includes(topic)) + 1;

    it('pauses a deferred retry if the tab becomes hidden before its turn', async () => {
      const page = new FakeDocument();
      vi.stubGlobal('document', page);
      const requests = await openBusy(
        100,
        ({ topic }, request) => (topic === 'feed' && request === 1 ? 'TOPIC_FULL' : null),
        (live, request) => {
          if (request === 3) {
            page.setVisibility('hidden');
          } else if (request === 4) {
            page.setVisibility('visible');
          }
          subscribe(live, 'panel', `panel:${request}`);
        },
        (live) => {
          subscribe(live, 'feed', 'feed');
          subscribe(live, 'panel', 'panel:0');
        },
      );
      expect(requests[3]).toEqual(['panel:3']);
      expect(requests.slice(4, 6).flat()).toContain('feed');
    });

    it('leaves a retry that is due out of one request only', async () => {
      const requests = await openBusy(
        100,
        ({ topic }, request) => (topic === 'feed' && request === 1 ? 'TOPIC_FULL' : null),
        (live, request) => subscribe(live, 'panel', `panel:${request}`),
        (live) => {
          subscribe(live, 'feed', 'feed');
          subscribe(live, 'panel', 'panel:0');
        },
      );
      const retried = requests.findIndex((topics, index) => index > 0 && topics.includes('feed'));
      expect(retried).toBeGreaterThan(0);
      // The answer to the first request starts the timer, the third leaves it out, the fourth has it.
      expect(retried + 1).toBeLessThanOrEqual(4);
      // The panel shares the retry's request, since it would wait for that request anyway.
      expect(requests[retried]).toContain(`panel:${retried}`);
    });

    it('gives every one of many retries a turn, and every change in the next request but one', async () => {
      const down = Array.from({ length: 6 }, (_, index) => `down:${index}`);
      const requests = await openBusy(
        2,
        ({ topic }) => (topic?.startsWith('down') ? 'INTERNAL_ERROR' : null),
        (live, request) => subscribe(live, `panel:${request}`, `panel:${request}`),
        (live) => {
          for (const topic of down) {
            subscribe(live, topic, topic);
          }
        },
      );
      const tries = down.map((topic) => requests.filter((topics) => topics.includes(topic)).length);
      expect(Math.min(...tries)).toBeGreaterThan(1);
      // The changes wait behind the first subscribes, two in each request.
      expect(firstWith(requests, 'panel:1')).toBeLessThanOrEqual(6);
      expect(firstWith(requests, 'panel:5')).toBeLessThanOrEqual(10);
    });

    it('gives a retry its turn when a request holds one operation', async () => {
      const requests = await openBusy(
        1,
        ({ topic }) => (topic === 'feed' ? 'TOPIC_FULL' : null),
        (live, request) => subscribe(live, 'panel', `panel:${request}`),
        (live) => {
          subscribe(live, 'feed', 'feed');
          subscribe(live, 'panel', 'panel:0');
        },
      );
      expect(requests.filter(([topic]) => topic === 'feed').length).toBeGreaterThan(3);
      expect(requests.filter(([topic]) => topic.startsWith('panel')).length).toBeGreaterThan(3);
    });

    it('subscribes to a new topic when others before it change in every request', async () => {
      const requests = await openBusy(
        1,
        () => null,
        (live, request) => {
          subscribe(live, 'a', `a:${request}`);
          subscribe(live, 'b', `b:${request}`);
        },
        (live) => {
          for (const id of ['a', 'b', 'c']) {
            subscribe(live, id, `${id}:0`);
          }
        },
      );
      expect(firstWith(requests, 'c:0')).toBeGreaterThan(0);
      expect(requests.filter(([topic]) => topic.startsWith('b')).length).toBeGreaterThan(3);
    });
  });

  // Each topic holds one subscription, and both replacements wait for room the other holds.
  it('releases replaced subscriptions so two can swap full topics', async () => {
    vi.useFakeTimers();
    const server = new Map<string, string>();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = controlBody(init);
      const results = body.operations.map((op) => {
        if (op.kind === 'unsubscribe') {
          server.delete(op.id);
          return { ok: true, kind: op.kind, id: op.id };
        }
        const full = [...server].some(([id, topic]) => topic === op.topic && id !== op.id);
        if (full) {
          return {
            ok: false,
            kind: op.kind,
            id: op.id,
            error: { code: 'TOPIC_FULL', message: '' },
          };
        }
        server.set(op.id, op.topic!);
        return { ok: true, kind: op.kind, id: op.id, topic: op.topic };
      });
      return Response.json({ accepted: true, connectionId: body.connectionId, results });
    });
    const live = openLive(fetchMock, { retryDelay: 25 });
    const one = live.subscribe({ id: 'one', topic: 'x' });
    const two = live.subscribe({ id: 'two', topic: 'y' });
    await emitOpen();
    await Promise.all([one, two]);

    const swapped = Promise.all([
      live.subscribe({ id: 'one', topic: 'y' }),
      live.subscribe({ id: 'two', topic: 'x' }),
    ]);
    await vi.advanceTimersByTimeAsync(100);
    await swapped;
    expect(Object.fromEntries(server)).toEqual({ one: 'y', two: 'x' });
  });

  it('keeps a replaced subscription on the same topic while its replacement retries', async () => {
    vi.useFakeTimers();
    let refuse = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      refuse ? refuseAll(init, 'INTERNAL_ERROR', 'try again') : ackAll(init),
    );
    const live = openLive(fetchMock, { retryDelay: 25 });
    const first = live.subscribe({ id: 'card', topic: 'post:12' });
    await emitOpen();
    await first;

    refuse = true;
    const statuses: Array<string> = [];
    const replacement = live.subscribe({
      id: 'card',
      topic: 'post:12',
      lastEventId: 'e1',
      onStatus: (status) => statuses.push(status.state),
    });
    await flushMicrotasks(20);
    expect(statuses.at(-1)).toBe('retrying');
    refuse = false;
    await vi.advanceTimersByTimeAsync(100);
    await replacement;

    const kinds = fetchMock.mock.calls.flatMap(([, init]) =>
      controlBody(init).operations.map((op) => op.kind),
    );
    expect(kinds).toEqual(['subscribe', 'subscribe', 'subscribe']);
  });

  it('ignores an older handle when the next replacement is already live and a third retries', async () => {
    vi.useFakeTimers();
    let full = true;
    const live = openLive(
      async (_url: string, init?: RequestInit) =>
        full && controlBody(init).operations[0].topic === 'post:14'
          ? refuseAll(init, 'TOPIC_FULL', 'Topic is full')
          : ackAll(init),
      { retryDelay: 25 },
    );
    const first = live.subscribe({ id: 'card', topic: 'post:12' });
    await emitOpen();
    const unsubscribeFirst = await first;
    await live.subscribe({ id: 'card', topic: 'post:13' });

    const onStatus = vi.fn();
    const result = live
      .subscribe({ id: 'card', topic: 'post:14', onStatus })
      .catch((error: unknown) => error);
    await flushMicrotasks(20);
    expect(onStatus).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'retrying' }));
    await unsubscribeFirst();
    full = false;
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toEqual(expect.any(Function));
    live.close();
  });

  it('removes a retrying replacement through the handle it replaces', async () => {
    vi.useFakeTimers();
    let full = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      full && controlBody(init).operations[0].kind === 'subscribe'
        ? refuseAll(init, 'TOPIC_FULL', 'Topic is full')
        : ackAll(init),
    );
    const live = openLive(fetchMock, { retryDelay: 25 });
    const first = live.subscribe({ id: 'card', topic: 'post:12' });
    const source = await emitOpen();
    const unsubscribe = await first;

    full = true;
    const replacement = live.subscribe({ id: 'card', topic: 'post:13' });
    // A call during the first request does nothing. A later call can still cancel the retry.
    await unsubscribe();
    await flushMicrotasks(20);
    await unsubscribe();
    await flushMicrotasks(20);
    expect(source.closed).toBe(true);
    await expect(replacement).rejects.toThrow('unsubscribed before it was placed');
    const before = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetchMock.mock.calls.length).toBe(before);
    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations)).toEqual([
      [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      [{ kind: 'subscribe', id: 'card', topic: 'post:13' }],
      [{ kind: 'unsubscribe', id: 'card' }],
    ]);
  });

  it('does not retry a subscription after it is unsubscribed', async () => {
    vi.useFakeTimers();
    let full = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      full && controlBody(init).operations[0].kind === 'subscribe'
        ? refuseAll(init, 'TOPIC_FULL', 'Topic is full')
        : ackAll(init),
    );
    const live = openLive(fetchMock, { retryDelay: 25, keepOpen: true });
    const pending = live.subscribe({ id: 'card', topic: 'post:12' });
    const first = await emitOpen();
    const unsubscribe = await pending;

    full = true;
    first.emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(30);
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(20);
    const before = fetchMock.mock.calls.length;

    await unsubscribe();
    full = false;
    await vi.advanceTimersByTimeAsync(60_000);

    // The server didn't hold it, so unsubscribing sends nothing, and no retry runs.
    expect(fetchMock.mock.calls.length).toBe(before);
  });

  it('settles the first promise when a paused subscription is replaced', async () => {
    vi.useFakeTimers();
    const page = new FakeDocument();
    vi.stubGlobal('document', page);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const live = openLive(fetchMock, { keepOpen: true });
    const other = live.subscribe({ id: 'other', topic: 'post:1' });
    await emitOpen();
    await other;
    page.setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(60_000);

    const first = live.subscribe({ id: 'card', topic: 'post:12' });
    const second = live.subscribe({ id: 'card', topic: 'post:13' });
    await expect(first).rejects.toThrow('live: subscription was replaced.');
    live.close();
    await expect(second).rejects.toThrow('live: stream is closed.');
  });

  it('does not restore a replaced subscription the server no longer holds', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      controlBody(init).operations[0].topic === 'post:private'
        ? refuseAll(init, 'FORBIDDEN', 'Forbidden')
        : ackAll(init),
    );
    const live = openLive(fetchMock, { retryDelay: 25, keepOpen: true });
    const onEvent = vi.fn();
    const pending = live.subscribe({ id: 'card', topic: 'post:12', onEvent });
    const first = await emitOpen();
    await pending;
    first.emit('error', new Event('error'));

    const replacement = live.subscribe({ id: 'card', topic: 'post:private' });
    await vi.advanceTimersByTimeAsync(40);
    openStream(MockEventSource.instances[1]);
    await expect(replacement).rejects.toThrow('Forbidden');
    await vi.advanceTimersByTimeAsync(60_000);

    const restored = fetchMock.mock.calls.flatMap(([, init]) =>
      controlBody(init).operations.filter((op) => op.topic === 'post:12'),
    );
    expect(restored).toHaveLength(1);
    MockEventSource.instances
      .at(-1)
      ?.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'post:12', data: 1 }));
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('rejects a replaced subscription that is aborted before its answer', async () => {
    let answer: (() => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (controlBody(init).operations[0].topic === 'post:12') {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock);
    const controller = new AbortController();
    const first = live.subscribe({ id: 'card', topic: 'post:12', signal: controller.signal });
    await emitOpen();
    const second = live.subscribe({ id: 'card', topic: 'post:13' });

    controller.abort(new Error('gone'));
    await expect(first).rejects.toThrow('gone');
    answer?.();
    await expect(second).resolves.toEqual(expect.any(Function));
  });

  it('restores every subscription with one reconnect when a control request fails', async () => {
    vi.useFakeTimers();
    let fail = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (fail) {
        fail = false;
        return Response.json(
          { accepted: false, error: { code: 'INTERNAL_ERROR', message: 'Boom' } },
          { status: 500 },
        );
      }
      return ackAll(init);
    });
    const statuses = new Map<string, Array<LiveSubscriptionStatus>>();
    const track = (id: string) => (status: LiveSubscriptionStatus) => {
      statuses.set(id, [...(statuses.get(id) ?? []), status]);
    };
    const live = openLive(fetchMock, { retryDelay: 1000 });
    const held = live.subscribe({ id: 'held', topic: 'post:0', onStatus: track('held') });
    await emitOpen();
    await held;

    fail = true;
    const ids = Array.from({ length: 20 }, (_, index) => `card-${index}`);
    const subscribed = ids.map((id) => live.subscribe({ id, topic: id, onStatus: track(id) }));
    await flushMicrotasks(20);
    const retryAts = new Set(
      ids.map((id) => {
        const status = statuses.get(id)?.at(-1);
        return status?.state === 'retrying' ? status.retryAt : undefined;
      }),
    );
    expect(retryAts.has(undefined)).toBe(false);
    // One retry for the connection, reported to every subscription that waits for it.
    expect(retryAts.size).toBe(1);
    const reconnect = statuses.get('held')?.at(-1);
    expect(reconnect).toMatchObject({ state: 'retrying', retryAt: [...retryAts][0] });

    await vi.advanceTimersByTimeAsync(60_000);
    openStream(MockEventSource.instances[1]);
    await Promise.all(subscribed);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // The new stream holds nothing yet, so one request restores all of them.
    const retried = controlBody(fetchMock.mock.calls[2][1]).operations.map((op) => op.id);
    expect(new Set(retried)).toEqual(new Set(['held', ...ids]));
    expect(statuses.get('held')?.at(-1)).toEqual({ state: 'live', missed: true });
  });

  it('keeps backing off when the stream reopens but restoring fails', async () => {
    vi.useFakeTimers();
    // Near the top of each random delay, so a doubled limit shows in the delay.
    vi.spyOn(Math, 'random').mockReturnValue(0.9);
    let failRestore = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (failRestore) {
        failRestore = false;
        throw new TypeError('Failed to fetch');
      }
      return ackAll(init);
    });
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock, { retryDelay: 1000 });
    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onStatus: (status) => statuses.push(status),
    });
    const first = await emitOpen();
    await pending;

    first.emit('error', new Event('error'));
    const reconnect = statuses.at(-1) as { retryAt: number };
    failRestore = true;
    await vi.advanceTimersByTimeAsync(reconnect.retryAt - Date.now());
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(20);

    const retrying = statuses.at(-1) as Extract<LiveSubscriptionStatus, { state: 'retrying' }>;
    expect(retrying).toMatchObject({ state: 'retrying', error: { message: 'Failed to fetch' } });
    // The second failure in a row: the delay doubled instead of starting over at open.
    expect(retrying.retryAt - Date.now()).toBe(1800);
    await vi.advanceTimersByTimeAsync(retrying.retryAt - Date.now());
    openStream(MockEventSource.instances[2]);
    await flushMicrotasks(20);
    expect(statuses.at(-1)).toEqual({ state: 'live', missed: true });
  });

  it('settles a replaced subscription by its answer and reports only the replacement', async () => {
    let answer: (() => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { topic } = controlBody(init).operations[0];
      if (topic === 'post:12') {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      }
      return topic === 'post:private' ? refuseAll(init, 'FORBIDDEN', 'Forbidden') : ackAll(init);
    });
    const live = openLive(fetchMock);
    const first: Array<LiveSubscriptionStatus> = [];
    const second: Array<LiveSubscriptionStatus> = [];
    const onEvent = vi.fn();
    const { signal } = new AbortController();
    const original = live.subscribe({
      signal,
      id: 'card',
      topic: 'post:12',
      onEvent,
      onStatus: (status) => first.push(status),
    });
    const source = await emitOpen();
    const replacement = live.subscribe({
      id: 'card',
      topic: 'post:private',
      onStatus: (status) => second.push(status),
    });

    answer?.();
    await expect(original).resolves.toEqual(expect.any(Function));
    await expect(replacement).rejects.toThrow('Forbidden');
    await flushMicrotasks(20);

    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    // Replacing removed the original: it doesn't report, and the server's copy is unsubscribed.
    expect(first).toEqual([{ state: 'connecting' }]);
    expect(second.at(-1)).toMatchObject({ state: 'refused' });
    expect(controlBody(fetchMock.mock.calls.at(-1)?.[1]).operations).toEqual([
      { kind: 'unsubscribe', id: 'card' },
    ]);
    source.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'post:12', data: 1 }));
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('restores a subscription whose answer arrives after its connection dropped', async () => {
    vi.useFakeTimers();
    let answer: (() => void) | undefined;
    let first = true;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (first) {
        first = false;
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      }
      return ackAll(init);
    });
    const statuses: Array<LiveSubscriptionStatus> = [];
    const onEvent = vi.fn();
    const live = openLive(fetchMock, { retryDelay: 25 });
    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onEvent,
      onStatus: (status) => statuses.push(status),
    });
    const dropped = await emitOpen();
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // The connection drops and reopens while the subscribe is out, then the old answer lands.
    dropped.emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(30);
    const replacement = MockEventSource.instances[1];
    openStream(replacement);
    answer?.();
    await pending;
    await flushMicrotasks(20);

    // The replacement connection subscribes again.
    const subscribes = fetchMock.mock.calls.flatMap(([, init]) =>
      controlBody(init).operations.filter((op) => op.kind === 'subscribe'),
    );
    expect(subscribes).toHaveLength(2);
    expect(statuses.at(-1)).toMatchObject({ state: 'live' });
    replacement.emit(
      'message',
      JSON.stringify({ subscriptionId: 'card', topic: 'post:12', data: { n: 1 } }),
    );
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it('restores on a new stream without waiting for an answer the dropped stream still owes', async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      if (signals.length === 1) {
        // The answer never comes, and the signal is ignored, like a stalled proxy.
        return await new Promise<Response>(() => {});
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock, { retryDelay: 25 });
    const onEvent = vi.fn();
    const original = live.subscribe({ id: 'card', topic: 'post:12' }).catch((e: unknown) => e);
    const dropped = await emitOpen();
    await flushMicrotasks();
    // Replaced while its request is out, so only that request could have settled it.
    const replacement = live.subscribe({ id: 'card', topic: 'post:13', onEvent });

    dropped.emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(30);
    const reopened = MockEventSource.instances[1];
    openStream(reopened);
    await flushMicrotasks(20);

    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init).operations)).toEqual([
      [{ kind: 'subscribe', id: 'card', topic: 'post:12' }],
      [{ kind: 'subscribe', id: 'card', topic: 'post:13' }],
    ]);
    await expect(replacement).resolves.toEqual(expect.any(Function));
    expect(await original).toMatchObject({ code: 'CONNECTION_CLOSED' });
    // The dropped stream's request is cancelled; the new one's isn't.
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false]);
    reopened.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'post:13', data: 1 }));
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it('waits for a request sent without a generation before restoring on the next stream', async () => {
    vi.useFakeTimers();
    let answer: (() => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (!answer) {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      }
      return ackAll(init);
    });
    const live = openLive(fetchMock, { retryDelay: 25 });
    const original = live.subscribe({ id: 'card', topic: 'post:12' }).catch((e: unknown) => e);
    await Promise.resolve();
    // No `ready` within a second, as from a server that predates it, so it has no generation.
    MockEventSource.instances[0].emit('open', new Event('open'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const replacement = live.subscribe({ id: 'card', topic: 'post:13' });

    // The server can't tell the first request is for the dropped stream, so the next waits for it.
    MockEventSource.instances[0].emit('error', new Event('error'));
    await vi.advanceTimersByTimeAsync(30);
    openStream(MockEventSource.instances[1]);
    await flushMicrotasks(20);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    answer?.();
    await expect(replacement).resolves.toEqual(expect.any(Function));
    expect(await original).toMatchObject({ code: 'CONNECTION_CLOSED' });
    expect(fetchMock.mock.calls.map(([, init]) => controlBody(init))).toEqual([
      expect.not.objectContaining({ generation: expect.anything() }),
      expect.objectContaining({ generation: 2 }),
    ]);
    expect(fetchMock.mock.calls[0][1]?.signal).toBeUndefined();
  });

  it('restores a subscription when the connection drops while its request loads headers', async () => {
    vi.useFakeTimers();
    let headersLoaded: (() => void) | undefined;
    let calls = 0;
    const headers = () => {
      calls += 1;
      if (calls > 1) {
        return {};
      }
      return new Promise<HeadersInit>((resolve) => {
        headersLoaded = () => resolve({});
      });
    };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
    const statuses: Array<LiveSubscriptionStatus> = [];
    const live = openLive(fetchMock, { retryDelay: 25, headers });
    const pending = live.subscribe({
      id: 'card',
      topic: 'post:12',
      onStatus: (status) => statuses.push(status),
    });
    const dropped = await emitOpen();
    await flushMicrotasks();
    expect(headersLoaded).toBeDefined();

    dropped.emit('error', new Event('error'));
    headersLoaded?.();
    await flushMicrotasks(20);
    // Answered for the dropped connection: it waits for the reconnect instead of reporting live.
    expect(statuses.at(-1)).toMatchObject({ state: 'retrying' });

    await vi.advanceTimersByTimeAsync(30);
    openStream(MockEventSource.instances[1]);
    await pending;
    await flushMicrotasks(20);
    const subscribes = fetchMock.mock.calls.flatMap(([, init]) =>
      controlBody(init).operations.filter((op) => op.kind === 'subscribe'),
    );
    expect(subscribes).toHaveLength(2);
    expect(statuses.at(-1)).toMatchObject({ state: 'live' });
  });

  it('does not bring back a replaced subscription after a reconnect', async () => {
    vi.useFakeTimers();
    let answer: (() => void) | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const { topic } = controlBody(init).operations[0];
      if (topic === 'post:13' && !answer) {
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return ackAll(init);
      }
      return topic === 'post:13' ? refuseAll(init, 'FORBIDDEN', 'Forbidden') : ackAll(init);
    });
    const live = openLive(fetchMock, { retryDelay: 25 });
    const onEvent = vi.fn();
    const first = live.subscribe({ id: 'card', topic: 'post:12', onEvent });
    const dropped = await emitOpen();
    await first;

    // The replacement is out when the connection drops, and its answer lands late.
    const replacement = live.subscribe({ id: 'card', topic: 'post:13' }).catch((e: unknown) => e);
    await flushMicrotasks();
    dropped.emit('error', new Event('error'));
    answer?.();
    await flushMicrotasks(20);
    await vi.advanceTimersByTimeAsync(30);
    const reopened = MockEventSource.instances[1];
    openStream(reopened);
    await flushMicrotasks(20);

    // The restore sends the replacement, which is refused. The server never held the first one
    // on this connection, so it isn't brought back.
    expect(await replacement).toMatchObject({ code: 'FORBIDDEN' });
    const topics = fetchMock.mock.calls.flatMap(([, init]) =>
      controlBody(init).operations.map((op) => op.topic),
    );
    expect(topics).toEqual(['post:12', 'post:13', 'post:13']);
    reopened.emit('message', JSON.stringify({ subscriptionId: 'card', topic: 'post:12', data: 1 }));
    expect(onEvent).not.toHaveBeenCalled();
  });

  describe('hidden tabs', () => {
    let page: FakeDocument;

    beforeEach(() => {
      vi.useFakeTimers();
      page = new FakeDocument();
      vi.stubGlobal('document', page);
    });

    it('releases the connection after a minute hidden and resumes when visible', async () => {
      let missed = false;
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        ackAll(init, { cursor: 'abc:1', missed }),
      );
      const statuses: Array<LiveSubscriptionStatus> = [];
      const states: Array<LiveConnectionStatus['state']> = [];
      const live = openLive(fetchMock, { onStatus: ({ state }) => states.push(state) });
      const pending = live.subscribe({
        id: 'card',
        topic: 'post:12',
        onStatus: (status) => statuses.push(status),
      });
      const first = await emitOpen();
      await pending;

      page.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(59_999);
      expect(first.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(first.closed).toBe(true);
      expect(statuses.at(-1)).toEqual({ state: 'paused' });

      missed = true;
      page.setVisibility('visible');
      expect(statuses.at(-1)).toEqual({ state: 'connecting' });
      await flushMicrotasks();
      expect(MockEventSource.instances).toHaveLength(2);
      openStream(MockEventSource.instances[1]);
      await flushMicrotasks(20);

      expect(controlBody(fetchMock.mock.calls.at(-1)?.[1]).operations).toEqual([
        { kind: 'subscribe', id: 'card', topic: 'post:12', resume: 'abc:1' },
      ]);
      expect(statuses.at(-1)).toEqual({ state: 'live', missed: true });
      expect(states).toEqual(['connecting', 'open', 'paused', 'connecting', 'open']);
    });

    it('waits for the tab to be visible before reconnecting a dropped stream', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
      const statuses: Array<LiveSubscriptionStatus> = [];
      const live = openLive(fetchMock, { retryDelay: 1000 });
      const pending = live.subscribe({
        id: 'card',
        topic: 'post:12',
        onStatus: (status) => statuses.push(status),
      });
      const first = await emitOpen();
      await pending;

      first.emit('error', new Event('error'));
      expect(statuses.at(-1)).toMatchObject({ state: 'retrying' });
      page.setVisibility('hidden');
      expect(statuses.at(-1)).toEqual({ state: 'paused' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(MockEventSource.instances).toHaveLength(1);

      page.setVisibility('visible');
      expect(statuses.at(-1)).toEqual({ state: 'connecting' });
      expect(MockEventSource.instances).toHaveLength(2);
      openStream(MockEventSource.instances[1]);
      await flushMicrotasks(20);
      expect(statuses.at(-1)).toMatchObject({ state: 'live' });
    });

    it('keeps the connection when the tab is visible again within the grace period', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
      const live = openLive(fetchMock);
      const pending = live.subscribe({ id: 'card', topic: 'post:12' });
      const source = await emitOpen();
      await pending;

      page.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(30_000);
      page.setVisibility('visible');
      await vi.advanceTimersByTimeAsync(60_000);

      expect(source.closed).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('pauses retries while hidden and retries when visible', async () => {
      let full = true;
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        full ? refuseAll(init, 'TOPIC_FULL', 'Topic is full') : ackAll(init),
      );
      const live = openLive(fetchMock, { retryDelay: 100 });
      const pending = live.subscribe({ id: 'card', topic: 'post:12' });
      await emitOpen();
      await flushMicrotasks(20);

      page.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      full = false;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      page.setVisibility('visible');
      await pending;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('sends since once visible when the tab was hidden before the subscription was live', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        ackAll(init, { cursor: 'abc:1', missed: true }),
      );
      const statuses: Array<LiveSubscriptionStatus> = [];
      const live = openLive(fetchMock);
      const pending = live.subscribe({
        id: 'card',
        topic: 'post:12',
        since: 1000,
        onStatus: (status) => statuses.push(status),
      });
      page.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(statuses.at(-1)).toEqual({ state: 'paused' });
      expect(fetchMock).not.toHaveBeenCalled();

      page.setVisibility('visible');
      await flushMicrotasks();
      openStream(MockEventSource.instances.at(-1)!);
      await pending;
      expect(controlBody(fetchMock.mock.calls[0]?.[1]).operations).toEqual([
        { kind: 'subscribe', id: 'card', topic: 'post:12', since: 1000 },
      ]);
      expect(statuses.at(-1)).toEqual({ state: 'live', missed: true });
    });

    it('starts a subscription made while released as paused', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
      const statuses: Array<LiveSubscriptionStatus> = [];
      const live = openLive(fetchMock, { keepOpen: true });
      const first = live.subscribe({ id: 'a', topic: 'post:1' });
      await emitOpen();
      await first;
      page.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(60_000);

      const pending = live.subscribe({
        id: 'b',
        topic: 'post:2',
        onStatus: (status) => statuses.push(status),
      });
      expect(statuses).toEqual([{ state: 'paused' }]);

      page.setVisibility('visible');
      await flushMicrotasks();
      openStream(MockEventSource.instances[1]);
      await pending;
      expect(statuses.at(-1)).toEqual({ state: 'live', missed: false });
    });

    it('keeps the connection while hidden with releaseHiddenAfter: false', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
      const live = openLive(fetchMock, { releaseHiddenAfter: false });
      const pending = live.subscribe({ id: 'card', topic: 'post:12' });
      const source = await emitOpen();
      await pending;

      page.setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(source.closed).toBe(false);
      // It still listens, to reconnect at once when the tab is visible again.
      expect(page.listeners.size).toBe(1);
    });

    it('stops listening for visibility changes when closed', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
      const live = openLive(fetchMock);
      void live.subscribe({ id: 'card', topic: 'post:12' }).catch(() => {});
      expect(page.listeners.size).toBe(1);
      live.close();
      expect(page.listeners.size).toBe(0);
    });

    it('listens for visibility only while the stream is needed and reads it again on reuse', async () => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => ackAll(init));
      const live = openLive(fetchMock);
      expect(page.listeners.size).toBe(0);

      const first = live.subscribe({ id: 'card', topic: 'post:12' });
      await emitOpen();
      const unsubscribe = await first;
      expect(page.listeners.size).toBe(1);
      await unsubscribe();
      expect(MockEventSource.instances[0].closed).toBe(true);
      expect(page.listeners.size).toBe(0);

      // Hidden while idle: the client wasn't listening, so it reads the state when it's reused.
      page.visibilityState = 'hidden';
      const statuses: Array<LiveSubscriptionStatus> = [];
      void live.subscribe({
        id: 'card',
        topic: 'post:13',
        onStatus: (status) => statuses.push(status),
      });
      expect(page.listeners.size).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(MockEventSource.instances[1].closed).toBe(true);
      expect(statuses.at(-1)).toEqual({ state: 'paused' });
    });
  });
});

/** The parts of `document` the client uses to follow page visibility. */
class FakeDocument {
  visibilityState: DocumentVisibilityState = 'visible';
  readonly listeners = new Set<() => void>();

  addEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.delete(listener);
  }

  setVisibility(state: DocumentVisibilityState): void {
    this.visibilityState = state;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

function refuseAll(init: RequestInit | undefined, code: string, message: string): Response {
  const body = controlBody(init);
  return Response.json({
    accepted: true,
    connectionId: body.connectionId,
    results: body.operations.map((op) => ({
      ok: false,
      kind: op.kind,
      id: op.id,
      error: { code, message },
    })),
  });
}

type ControlBody = {
  connectionId: string;
  operations: Array<{ kind: string; id: string; topic?: string }>;
};

function controlBody(init: RequestInit | undefined): ControlBody {
  return JSON.parse(String(init?.body)) as ControlBody;
}

/** Answers a control request by accepting every operation in it. */
function ackAll(
  init: RequestInit | undefined,
  extra: { cursor?: string; missed?: boolean } = {},
): Response {
  const body = controlBody(init);
  return Response.json({
    accepted: true,
    connectionId: body.connectionId,
    results: body.operations.map((op) => ({
      ok: true,
      kind: op.kind,
      id: op.id,
      topic: op.topic,
      ...(op.kind === 'subscribe' && extra),
    })),
  });
}

function openLive(fetchMock: unknown, options: ConnectLiveStreamOptions = {}) {
  return connectLiveStream('/live', {
    eventSource: MockEventSource,
    fetch: fetchMock as typeof fetch,
    ...options,
  });
}

/** Lets the client create its EventSource, then opens it. */
async function emitOpen(): Promise<MockEventSource> {
  await Promise.resolve();
  const source = MockEventSource.instances[0];
  openStream(source);
  return source;
}

async function flushMicrotasks(count = 5): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

/** Opens the stream the way the server does: `open`, then `ready` with its limit and generation. */
function openStream(source: MockEventSource, maxOperationsPerControlRequest = 100): void {
  source.emit('open', new Event('open'));
  const generation = MockEventSource.instances.indexOf(source) + 1;
  source.emit('ready', JSON.stringify({ maxOperationsPerControlRequest, generation }));
}
