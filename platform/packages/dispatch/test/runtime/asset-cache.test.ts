import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { bundleFixture, dispatchSource, startRuntime } from './bundle.ts';
import type { LocalRuntime } from './bundle.ts';

let runtime: LocalRuntime;

beforeAll(async () => {
  // Use the real Workers Cache API: Map-backed Response mocks have writable
  // headers and cannot catch mutations of an immutable cache-hit response.
  const fixture = `
    import dispatch from ${JSON.stringify(dispatchSource('index.ts'))};
    let originCalls = 0;
    export default {
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        const headerRules = pathname.includes('unmatched')
          ? [{ pattern: '/other/*', headers: [['X-Test', 'unmatched']] }]
          : pathname.includes('matched')
            ? [{ pattern: '/assets/*', headers: [['X-Test', 'matched']] }]
            : undefined;
        const pending = [];
        const routing = {
          workerName: 'test-worker', projectId: 'proj-test', ssr: true,
          hashedAssetsPrefix: 'assets', headerRules,
        };
        const response = await dispatch.fetch(request, {
          ROUTING: { get: async () => JSON.stringify(routing) },
          DISPATCH: { get: () => ({ fetch: async () => {
            originCalls++;
            return new Response('export const value = 42;', {
              headers: { 'Content-Type': 'text/javascript', 'X-Origin-Call': String(originCalls) },
            });
          } }) },
          ANALYTICS: { writeDataPoint() {} },
        }, { waitUntil: promise => pending.push(promise) });
        await Promise.all(pending);
        return response;
      },
    };
  `;
  runtime = await startRuntime({
    modules: true,
    compatibilityDate: '2026-02-12',
    script: await bundleFixture(fixture),
  });
}, 60_000);

afterAll(async () => {
  await runtime?.dispose();
});

describe('hashed assets in the Workers runtime', () => {
  it.each(['no-rules', 'unmatched-rules', 'matched-rules'])(
    'serves repeated cache hits with %s',
    async (scenario) => {
      const url = `https://test.void.app/assets/${scenario}.js`;
      const miss = await runtime.dispatchFetch(url);
      expect(miss.status).toBe(200);
      const originCall = miss.headers.get('X-Origin-Call');
      expect(originCall).not.toBeNull();
      expect(await miss.text()).toBe('export const value = 42;');

      for (let i = 0; i < 2; i++) {
        const hit = await runtime.dispatchFetch(url);
        expect(hit.status).toBe(200);
        expect(await hit.text()).toBe('export const value = 42;');
        expect(hit.headers.get('X-Origin-Call')).toBe(originCall);
        expect(hit.headers.get('Content-Type')).toBe('text/javascript');
        expect(hit.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
        expect(hit.headers.get('x-void-shared-cache-policy')).toBeNull();
        expect(hit.headers.get('X-Test')).toBe(scenario === 'matched-rules' ? 'matched' : null);
      }
    },
  );
});
