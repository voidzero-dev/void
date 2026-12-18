import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { prerenderTargets, prewarmPages } from '../../src/deploy/prerender.ts';
import type { DeployEvent } from '../../src/types.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('prerenderTargets', () => {
  it('lists each path with a positive TTL once', () => {
    expect(
      prerenderTargets({
        prerender: ['/', '/', '/blog/a', '/static'],
        revalidate: { '/': 60, '/blog/:slug': 120 },
      }),
    ).toEqual([
      { pathname: '/', ttl: 60 },
      { pathname: '/blog/a', ttl: 120 },
    ]);
  });
});

describe('prewarmPages', () => {
  it('skips pages still waiting at the run deadline and names them', async () => {
    const events: Array<DeployEvent> = [];
    const prewarmed: Array<string> = [];
    await prewarmPages({
      targets: ['/a', '/b', '/c', '/d', '/e'].map((pathname) => ({ pathname, ttl: 60 })),
      runSignal: AbortSignal.timeout(40),
      emit: (event) => events.push(event),
      prewarm: async ({ pathname }, signal) => {
        if (pathname === '/a') {
          // Ignores its signal, like a fetch that never settles.
          await new Promise(() => {});
        }
        prewarmed.push(pathname);
        await new Promise((resolve) => {
          setTimeout(resolve, 60);
        });
        signal.throwIfAborted();
      },
    });

    expect(prewarmed).toEqual(['/b', '/c']);
    expect(events).toEqual([
      { event: 'prerender', pages: 5 },
      {
        event: 'prerender_warning',
        message:
          'Skipped prerendering: 5 pages ran out of deploy time (/a, /b, /c, /d, /e). ' +
          'These pages render on their first request.',
      },
      { event: 'prerender_done' },
    ]);
  });

  it('reports progress at most every five seconds and warns about failed pages', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const events: Array<DeployEvent> = [];
    await prewarmPages({
      targets: Array.from({ length: 6 }, (_, index) => ({ pathname: `/${index}`, ttl: 60 })),
      runSignal: undefined,
      emit: (event) => events.push(event),
      prewarm: async ({ pathname }) => {
        vi.setSystemTime(Date.now() + 2000);
        if (pathname === '/4') {
          throw new Error('render failed');
        }
      },
    });

    expect(events).toEqual([
      { event: 'prerender', pages: 6 },
      // Each page advances the clock 2 seconds; the last page needs no update.
      { event: 'prerender', pages: 6, completed: 1 },
      { event: 'prerender', pages: 6, completed: 4 },
      {
        event: 'prerender_warning',
        message:
          'Skipped prerendering: 1 page failed (/4: render failed). These pages render on their first request.',
      },
      { event: 'prerender_done' },
    ]);
  });
});
