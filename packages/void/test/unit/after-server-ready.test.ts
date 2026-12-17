import { EventEmitter } from 'node:events';
import type { ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { afterServerReady, onServerListening } from '../../src/plugin-dev-config.ts';

function fakeServer(): ViteDevServer {
  return { httpServer: new EventEmitter() } as unknown as ViteDevServer;
}

function listeningCount(server: ViteDevServer): number {
  return server.httpServer!.listenerCount('listening');
}

describe('afterServerReady', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares one listening listener between callers', () => {
    const server = fakeServer();
    for (let i = 0; i < 12; i++) {
      afterServerReady(server, () => {});
    }
    onServerListening(server, () => {});

    expect(listeningCount(server)).toBe(1);
  });

  it('runs each callback 100 ms after listening, in order', () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const calls: Array<string> = [];
    afterServerReady(server, () => calls.push('first'));
    onServerListening(server, () => calls.push('attached'));
    afterServerReady(server, () => calls.push('second'));

    server.httpServer!.emit('listening');
    expect(calls).toEqual(['attached']);
    expect(listeningCount(server)).toBe(0);

    vi.advanceTimersByTime(100);
    expect(calls).toEqual(['attached', 'first', 'second']);
  });

  it('keeps running later callbacks when one throws', () => {
    vi.useFakeTimers();
    const server = fakeServer();
    const calls: Array<string> = [];
    afterServerReady(server, () => {
      throw new Error('boom');
    });
    afterServerReady(server, () => calls.push('after'));

    server.httpServer!.emit('listening');
    expect(() => vi.advanceTimersByTime(100)).toThrow('boom');
    vi.advanceTimersByTime(100);
    expect(calls).toEqual(['after']);
  });

  it('runs callbacks at once without an HTTP server', () => {
    const server = { httpServer: null } as unknown as ViteDevServer;
    const fn = vi.fn();
    afterServerReady(server, fn);
    expect(fn).toHaveBeenCalledOnce();
  });
});
