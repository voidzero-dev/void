import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { WebSocketLike } from '../../src/runtime/ws/index.ts';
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
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close(code?: number, reason?: string) {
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
        'the room refuses with a 4xxx code',
        () => {
          connect('/notifications');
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
  });
});
