import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { VoidSocketStatus, WebSocketLike } from '../../src/runtime/ws/index.ts';
import { connect } from '../../src/runtime/ws/index.ts';

declare module 'void/routes' {
  interface WebSocketRouteMap {
    '/chat/[room]': WebSocketRouteMap['/chat/:room'];
    '/files/[...path]': WebSocketRouteMap['/files/:path{.+}'];
    '/chat/:room': {
      params: { room: string };
      client: { type: 'chat.message'; text: string };
      server: { type: 'chat.message'; text: string };
    };
    '/notifications': {
      params: Record<string, never>;
      client: { type: 'notifications.ack'; id: string };
      server: { type: 'notifications.item'; title: string };
    };
    '/files/:path{.+}': {
      params: { path: string };
      client: unknown;
      server: unknown;
    };
  }
}

class MockWebSocket {
  static instances: Array<MockWebSocket> = [];
  static readonly OPEN = 1;

  readyState = 0;
  sent: Array<string> = [];
  readonly listeners = new Map<string, Set<(event: MockSocketEvent) => void>>();

  constructor(
    readonly url: string,
    readonly protocols?: string | Array<string>,
  ) {
    MockWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MockSocketEvent) => void) {
    const handlers = this.listeners.get(type) ?? new Set();
    handlers.add(listener);
    this.listeners.set(type, handlers);
  }

  emit(type: string, event: MockSocketEvent = {}) {
    if (type === 'close') {
      this.readyState = 3;
    }
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close(code?: number, reason?: string) {
    // Like a browser socket, a closed one doesn't close again.
    if (this.readyState === 3) {
      return;
    }
    this.emit('close', { code, reason, wasClean: true });
  }
}

type MockSocketEvent = {
  data?: string;
  code?: number;
  reason?: string;
  wasClean?: boolean;
};

const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
const originalLocation = (globalThis as { location?: unknown }).location;

describe('typed websocket client', () => {
  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    vi.stubGlobal('location', { href: 'https://void.test/app' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    (globalThis as { location?: unknown }).location = originalLocation;
  });

  it.each(['/files/[...path]', '/files/:path{.+}'] as const)(
    'expands catch-all tokens in %s',
    (path) => {
      connect(path, { params: { path: 'docs/start here' } });
      expect(MockWebSocket.instances[0].url).toBe('wss://void.test/files/docs/start%20here');
    },
  );

  it('interpolates bracket parameters in WebSocket URLs', () => {
    connect('/chat/[room]', { params: { room: 'a/b' } });
    expect(MockWebSocket.instances[0].url).toBe('wss://void.test/chat/a%2Fb');
  });

  it('keeps a secure wss baseURL secure', () => {
    connect('/notifications', { baseURL: 'wss://api.example.com' });
    expect(MockWebSocket.instances[0].url).toBe('wss://api.example.com/notifications');
  });

  it('uses ws for an http baseURL', () => {
    connect('/notifications', { baseURL: 'http://localhost:5173' });
    expect(MockWebSocket.instances[0].url).toBe('ws://localhost:5173/notifications');
  });

  it('buffers messages until the socket opens', () => {
    const socket = connect('/chat/:room', { params: { room: 'general' } });
    const ws = MockWebSocket.instances[0];

    socket.send({ type: 'chat.message', text: 'hello' });
    expect(ws.sent).toEqual([]);

    ws.readyState = MockWebSocket.OPEN;
    ws.emit('open');

    expect(ws.sent).toEqual([JSON.stringify({ type: 'chat.message', text: 'hello' })]);
  });

  it('parses incoming messages for subscribers', () => {
    const socket = connect('/notifications');
    const ws = MockWebSocket.instances[0];
    const handler = vi.fn();
    socket.on('message', handler);

    ws.emit('message', { data: JSON.stringify({ type: 'notifications.item', title: 'done' }) });

    expect(handler).toHaveBeenCalledWith({ type: 'notifications.item', title: 'done' });
  });

  describe('createWebSocket', () => {
    const createWebSocket = vi.fn(
      (url: string, protocols?: string | Array<string>) =>
        new MockWebSocket(url, protocols) as unknown as WebSocketLike,
    );

    beforeEach(() => {
      createWebSocket.mockClear();
      vi.stubGlobal(
        'WebSocket',
        vi.fn(() => {
          throw new Error('global WebSocket should not be used');
        }),
      );
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('creates the socket with the resolved URL and protocols', () => {
      const socket = connect('/chat/[room]', {
        params: { room: 'general' },
        baseURL: 'https://api.example.com',
        protocols: ['void.v1'],
        createWebSocket,
      });

      expect(createWebSocket).toHaveBeenCalledExactlyOnceWith(
        'wss://api.example.com/chat/general',
        ['void.v1'],
      );

      const ws = MockWebSocket.instances[0];
      socket.send({ type: 'chat.message', text: 'hello' });
      ws.readyState = MockWebSocket.OPEN;
      ws.emit('open');
      expect(ws.sent).toEqual([JSON.stringify({ type: 'chat.message', text: 'hello' })]);
    });

    it('creates a new socket on every reconnect', () => {
      connect('/notifications', { reconnectDelayMs: 50, createWebSocket });
      MockWebSocket.instances[0].emit('close', { code: 1006, wasClean: false });
      vi.advanceTimersByTime(50);

      expect(createWebSocket).toHaveBeenCalledTimes(2);
      expect(createWebSocket).toHaveBeenNthCalledWith(
        2,
        'wss://void.test/notifications',
        undefined,
      );
      expect(MockWebSocket.instances).toHaveLength(2);
    });

    it('reports a reconnect factory error and delivers buffered messages after recovery', () => {
      const socket = connect('/notifications', { reconnectDelayMs: 50, createWebSocket });
      const onError = vi.fn();
      socket.on('error', onError);
      const error = new Error('Token temporarily unavailable');
      createWebSocket.mockImplementationOnce(() => {
        throw error;
      });
      MockWebSocket.instances[0].emit('close');
      socket.send({ type: 'notifications.ack', id: '1' });

      vi.advanceTimersByTime(50);
      expect(onError).toHaveBeenCalledExactlyOnceWith(error);
      // The second retry waits up to twice the delay.
      vi.advanceTimersByTime(100);
      const replacement = MockWebSocket.instances[1];
      replacement.emit('open');
      expect(replacement.sent).toEqual([JSON.stringify({ type: 'notifications.ack', id: '1' })]);
    });

    it('throws an initial factory error to the caller', () => {
      const error = new Error('Invalid socket configuration');
      createWebSocket.mockImplementationOnce(() => {
        throw error;
      });
      expect(() => connect('/notifications', { createWebSocket })).toThrow(error);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('counts factory errors toward the reconnect limit', () => {
      const socket = connect('/notifications', {
        reconnectDelayMs: 50,
        maxReconnectAttempts: 2,
        createWebSocket,
      });
      const onError = vi.fn();
      socket.on('error', onError);
      const fail = () => {
        throw new Error('Token unavailable');
      };
      createWebSocket.mockImplementationOnce(fail).mockImplementationOnce(fail);
      MockWebSocket.instances[0].emit('close');

      vi.advanceTimersByTime(500);
      expect(onError).toHaveBeenCalledTimes(2);
      expect(createWebSocket).toHaveBeenCalledTimes(3);
    });
  });

  describe('reconnect', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reconnects after the server drops the socket', () => {
      connect('/notifications', { reconnectDelayMs: 50 });
      MockWebSocket.instances[0].emit('close', { code: 1006, wasClean: false });

      vi.advanceTimersByTime(50);

      expect(MockWebSocket.instances).toHaveLength(2);
    });

    it('does not reconnect when closed during the reconnect delay', () => {
      const socket = connect('/notifications', { reconnectDelayMs: 50 });
      MockWebSocket.instances[0].emit('close', { code: 1006, wasClean: false });

      socket.close(1000, 'unmount');
      vi.advanceTimersByTime(1000);

      expect(MockWebSocket.instances).toHaveLength(1);
    });
  });

  describe('online and visibility', () => {
    let network: EventTarget;
    let page: EventTarget & { visibilityState: DocumentVisibilityState };

    beforeEach(() => {
      vi.useFakeTimers();
      network = new EventTarget();
      vi.stubGlobal('addEventListener', network.addEventListener.bind(network));
      vi.stubGlobal('removeEventListener', network.removeEventListener.bind(network));
      page = Object.assign(new EventTarget(), { visibilityState: 'visible' as const });
      vi.stubGlobal('document', page);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    /** How many `online` and `visibilitychange` listeners are attached. */
    const listening = () => [
      getEventListeners(network, 'online').length,
      getEventListeners(page, 'visibilitychange').length,
    ];
    const drop = () =>
      MockWebSocket.instances.at(-1)!.emit('close', { code: 1006, wasClean: false });

    it('listens while it wants a connection', () => {
      connect('/notifications');
      expect(listening()).toEqual([1, 1]);
    });

    it.each([
      ['close() is called', () => connect('/notifications').close()],
      [
        'a close listener calls close()',
        () => {
          const socket = connect('/notifications');
          socket.on('close', () => socket.close());
          MockWebSocket.instances[0].emit('close', { code: 4001, reason: 'revoked' });
        },
      ],
      [
        'it gives up after maxReconnectAttempts',
        () => {
          connect('/notifications', { reconnectDelayMs: 50, maxReconnectAttempts: 1 });
          drop();
          vi.advanceTimersByTime(50);
          drop();
        },
      ],
      [
        'reconnect is false and the socket drops',
        () => {
          connect('/notifications', { reconnect: false });
          drop();
        },
      ],
    ])('stops listening when %s', (_case, run) => {
      run();
      expect(listening()).toEqual([0, 0]);
    });

    it('retries at once on online, and still counts each retry toward maxReconnectAttempts', () => {
      connect('/notifications', { reconnectDelayMs: 60_000, maxReconnectAttempts: 2 });
      for (let attempt = 0; attempt < 2; attempt++) {
        drop();
        network.dispatchEvent(new Event('online'));
        expect(MockWebSocket.instances).toHaveLength(attempt + 2);
      }
      // A third failure in a row gives up, however often online fires.
      drop();
      network.dispatchEvent(new Event('online'));
      vi.advanceTimersByTime(10 * 60_000);
      expect(MockWebSocket.instances).toHaveLength(3);
      expect(listening()).toEqual([0, 0]);
    });

    it('retries at once when the tab becomes visible', () => {
      connect('/notifications', { reconnectDelayMs: 60_000 });
      page.visibilityState = 'hidden';
      page.dispatchEvent(new Event('visibilitychange'));
      drop();
      page.visibilityState = 'visible';
      page.dispatchEvent(new Event('visibilitychange'));
      expect(MockWebSocket.instances).toHaveLength(2);
    });

    const setVisibility = (state: DocumentVisibilityState) => {
      page.visibilityState = state;
      page.dispatchEvent(new Event('visibilitychange'));
    };
    /** Opens the newest socket, as the browser would. */
    const open = () => {
      const socket = MockWebSocket.instances.at(-1)!;
      socket.readyState = 1;
      socket.emit('open');
      return socket;
    };
    const watch = (socket: {
      status: VoidSocketStatus;
      on: (type: 'status', fn: (s: VoidSocketStatus) => void) => unknown;
    }) => {
      const statuses = [socket.status];
      socket.on('status', (status) => statuses.push(status));
      return statuses;
    };

    describe('status', () => {
      it('flushes queued sends before a listener hears the socket open', () => {
        const socket = connect('/notifications');
        socket.send({ type: 'notifications.ack', id: 'queued' });
        socket.on('status', (status) => {
          if (status.state === 'open') {
            socket.send({ type: 'notifications.ack', id: 'on open' });
          }
        });
        const first = open();
        expect(first.sent).toEqual([
          JSON.stringify({ type: 'notifications.ack', id: 'queued' }),
          JSON.stringify({ type: 'notifications.ack', id: 'on open' }),
        ]);
      });

      it('opens no socket when a status listener closes it on connecting', () => {
        const socket = connect('/notifications', { reconnectDelayMs: 50 });
        const statuses = watch(socket);
        socket.on('status', (status) => {
          if (status.state === 'connecting') {
            socket.close();
          }
        });
        const laterStatuses = watch(socket);
        open();
        MockWebSocket.instances[0].emit('close', { code: 1012, reason: 'restart', wasClean: true });
        vi.advanceTimersByTime(10 * 60_000);

        expect(MockWebSocket.instances).toHaveLength(1);
        expect(statuses.map(({ state }) => state)).toEqual([
          'connecting',
          'open',
          'retrying',
          'connecting',
          'closed',
        ]);
        expect(laterStatuses.map(({ state }) => state)).toEqual([
          'connecting',
          'open',
          'retrying',
          'closed',
        ]);
      });

      it('stops announcing open when a status listener closes the socket', () => {
        const socket = connect('/notifications');
        socket.on('status', ({ state }) => {
          if (state === 'open') {
            socket.close();
          }
        });
        const statuses = watch(socket);
        const onOpen = vi.fn();
        socket.on('open', onOpen);
        open();

        expect(statuses.map(({ state }) => state)).toEqual(['connecting', 'closed']);
        expect(onOpen).not.toHaveBeenCalled();
      });

      it('does not repeat a status when only the tab changes', () => {
        const socket = connect('/notifications', { releaseHiddenAfter: false });
        const statuses = watch(socket);
        open();
        setVisibility('hidden');
        setVisibility('visible');
        network.dispatchEvent(new Event('online'));
        MockWebSocket.instances[0].emit('message', { data: 'void:pong' });
        expect(statuses).toEqual([{ state: 'connecting' }, { state: 'open' }]);
      });

      it('reports a failed reconnect as an abnormal close while retrying', () => {
        const createWebSocket = vi.fn(
          (url: string) => new MockWebSocket(url) as unknown as WebSocketLike,
        );
        // Halfway through each random wait: the failing retry at 25 ms, the next 50 ms after it.
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const socket = connect('/notifications', { reconnectDelayMs: 50, createWebSocket });
        const statuses = watch(socket);
        open();
        createWebSocket.mockImplementationOnce(() => {
          throw new Error('Token unavailable');
        });
        MockWebSocket.instances[0].emit('close', { code: 1012, reason: 'restart', wasClean: true });
        vi.advanceTimersByTime(25);
        expect(statuses.slice(2)).toEqual([
          {
            state: 'retrying',
            retryAt: Date.now(),
            close: { code: 1012, reason: 'restart', wasClean: true },
          },
          { state: 'connecting' },
          {
            state: 'retrying',
            retryAt: Date.now() + 50,
            close: { code: 1006, reason: 'Token unavailable', wasClean: false },
          },
        ]);
      });

      it('reports connecting, open, then retrying with retryAt and the close, for any code', () => {
        vi.spyOn(Math, 'random').mockReturnValue(0.5);
        const socket = connect('/notifications', { reconnectDelayMs: 1000 });
        const statuses = watch(socket);
        open();
        MockWebSocket.instances[0].emit('close', { code: 1012, reason: 'restart', wasClean: true });
        vi.advanceTimersByTime(500);
        open();
        MockWebSocket.instances[1].emit('close', { code: 4001, reason: 'revoked', wasClean: true });

        // A 4xxx close retries like any other.
        expect(statuses).toEqual([
          { state: 'connecting' },
          { state: 'open' },
          {
            state: 'retrying',
            retryAt: Date.now(),
            close: { code: 1012, reason: 'restart', wasClean: true },
          },
          { state: 'connecting' },
          { state: 'open' },
          {
            state: 'retrying',
            retryAt: Date.now() + 500,
            close: { code: 4001, reason: 'revoked', wasClean: true },
          },
        ]);
      });

      it('stops when a close listener calls close(), as for a revoked session', () => {
        const socket = connect('/notifications', { reconnectDelayMs: 50 });
        socket.on('close', (event) => {
          if (event.code === 4001) {
            socket.close();
          }
        });
        open();
        MockWebSocket.instances[0].emit('close', { code: 4001, reason: 'revoked', wasClean: true });
        vi.advanceTimersByTime(10 * 60_000);
        expect(MockWebSocket.instances).toHaveLength(1);
        expect(socket.status).toEqual({ state: 'closed' });
      });

      it('reports closed when the app closes it, and when it runs out of attempts', () => {
        const closed = connect('/notifications');
        open();
        closed.close();
        expect(closed.status).toEqual({ state: 'closed' });

        const exhausted = connect('/notifications', { maxReconnectAttempts: 0 });
        open();
        MockWebSocket.instances.at(-1)!.emit('close', { code: 1006, wasClean: false });
        expect(exhausted.status).toEqual({ state: 'closed' });
      });
    });

    describe('releaseHiddenAfter', () => {
      it('counts a retry deferred by a drop while hidden toward maxReconnectAttempts', () => {
        const socket = connect('/notifications', {
          releaseHiddenAfter: 60_000,
          maxReconnectAttempts: 1,
        });
        open();
        setVisibility('hidden');
        drop();
        expect(socket.status.state).toBe('paused');

        setVisibility('visible');
        expect(MockWebSocket.instances).toHaveLength(2);
        drop();
        vi.advanceTimersByTime(60_000);
        expect(MockWebSocket.instances).toHaveLength(2);
        expect(socket.status.state).toBe('closed');
      });

      it('releases the socket after the set time hidden, buffers sends, and reopens when visible', () => {
        const socket = connect('/notifications', { releaseHiddenAfter: 60_000 });
        const statuses = watch(socket);
        const closes: Array<unknown> = [];
        socket.on('close', (event) => closes.push(event));
        const first = open();
        const close = vi.spyOn(first, 'close');

        setVisibility('hidden');
        vi.advanceTimersByTime(59_999);
        expect(close).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(close).toHaveBeenCalledWith(1000, 'tab hidden');
        expect(closes).toEqual([{ code: 1000, reason: 'tab hidden', wasClean: true }]);
        expect(socket.status).toEqual({ state: 'paused' });

        socket.send({ type: 'notifications.ack', id: '1' });
        vi.advanceTimersByTime(10 * 60_000);
        expect(MockWebSocket.instances).toHaveLength(1);

        setVisibility('visible');
        const second = open();
        expect(second.sent).toEqual([JSON.stringify({ type: 'notifications.ack', id: '1' })]);
        expect(statuses.map(({ state }) => state)).toEqual([
          'connecting',
          'open',
          'paused',
          'connecting',
          'open',
        ]);
      });

      it('never releases or reopens a socket with reconnect: false', () => {
        const socket = connect('/notifications', { reconnect: false, releaseHiddenAfter: 10 });
        const first = open();
        const close = vi.spyOn(first, 'close');
        setVisibility('hidden');
        vi.advanceTimersByTime(60_000);
        setVisibility('visible');
        expect(close).not.toHaveBeenCalled();
        expect(MockWebSocket.instances).toHaveLength(1);
        expect(socket.status).toEqual({ state: 'open' });

        // A drop while hidden ends it, and showing the tab doesn't bring it back.
        setVisibility('hidden');
        first.emit('close', { code: 1006, wasClean: false });
        setVisibility('visible');
        vi.advanceTimersByTime(60_000);
        expect(MockWebSocket.instances).toHaveLength(1);
        expect(socket.status).toEqual({ state: 'closed' });
      });

      it.each([
        ['by default', {}],
        ['with releaseHiddenAfter: false', { releaseHiddenAfter: false as const }],
      ])('keeps the socket while hidden %s', (_case, options) => {
        const socket = connect('/notifications', options);
        const first = open();
        const close = vi.spyOn(first, 'close');
        setVisibility('hidden');
        vi.advanceTimersByTime(10 * 60_000);
        expect(close).not.toHaveBeenCalled();
        expect(socket.status).toEqual({ state: 'open' });
      });
    });

    describe('heartbeat', () => {
      it('pings on wake, and treats a missing pong as a drop', () => {
        const socket = connect('/notifications', { reconnectDelayMs: 60_000, heartbeat: 'wake' });
        const closes: Array<unknown> = [];
        socket.on('close', (event) => closes.push(event));
        const messages: Array<unknown> = [];
        socket.on('message', (event) => messages.push(event));
        // An unfiltered pong would fail JSON.parse and reach error listeners instead.
        const errors: Array<unknown> = [];
        socket.on('error', (error) => errors.push(error));
        const first = open();

        network.dispatchEvent(new Event('online'));
        expect(first.sent).toEqual(['void:ping']);
        first.emit('message', { data: 'void:pong' });
        expect(messages).toEqual([]);
        expect(errors).toEqual([]);

        setVisibility('hidden');
        setVisibility('visible');
        expect(first.sent).toEqual(['void:ping', 'void:ping']);
        vi.advanceTimersByTime(9999);
        expect(closes).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(closes).toEqual([{ code: 1006, reason: 'heartbeat timeout', wasClean: false }]);
        expect(socket.status).toMatchObject({ state: 'retrying' });
      });

      it('stops waiting for a pong when the app closes the socket', () => {
        const socket = connect('/notifications', { heartbeat: 'wake' });
        const closes: Array<unknown> = [];
        socket.on('close', (event) => closes.push(event));
        open();
        network.dispatchEvent(new Event('online'));
        socket.close(1000, 'done');
        vi.advanceTimersByTime(60_000);
        expect(closes).toEqual([{ code: 1000, reason: 'done', wasClean: true }]);
        expect(socket.status).toEqual({ state: 'closed' });
      });

      it('ignores a pong that arrives on a socket it already dropped', () => {
        const socket = connect('/notifications', { reconnectDelayMs: 60_000, heartbeat: 'wake' });
        const statuses = watch(socket);
        const messages: Array<unknown> = [];
        socket.on('message', (event) => messages.push(event));
        const errors: Array<unknown> = [];
        socket.on('error', (error) => errors.push(error));
        const first = open();
        network.dispatchEvent(new Event('online'));
        vi.advanceTimersByTime(10_000);
        const after = statuses.length;

        first.emit('message', { data: 'void:pong' });
        first.emit('message', {
          data: JSON.stringify({ type: 'notifications.item', title: 'late' }),
        });
        expect(messages).toEqual([]);
        expect(errors).toEqual([]);
        expect(statuses).toHaveLength(after);
        expect(socket.status).toMatchObject({ state: 'retrying' });
      });

      it('pings on an interval only while the tab is visible', () => {
        connect('/notifications', { heartbeat: 30_000 });
        const first = open();
        vi.advanceTimersByTime(30_000);
        expect(first.sent).toEqual(['void:ping']);
        first.emit('message', { data: 'void:pong' });
        vi.advanceTimersByTime(30_000);
        expect(first.sent).toEqual(['void:ping', 'void:ping']);
        first.emit('message', { data: 'void:pong' });

        setVisibility('hidden');
        vi.advanceTimersByTime(50_000);
        expect(first.sent).toHaveLength(2);
      });

      it.each([
        ['by default', {}],
        ['with heartbeat: false', { heartbeat: false as const }],
      ])('never pings %s', (_case, options) => {
        connect('/notifications', options);
        const first = open();
        network.dispatchEvent(new Event('online'));
        setVisibility('hidden');
        setVisibility('visible');
        vi.advanceTimersByTime(10 * 60_000);
        expect(first.sent).toEqual([]);
        expect(first.readyState).toBe(1);
      });
    });
  });
});
