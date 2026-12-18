import { afterEach, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { queryTopProjectTraffic } from '../../src/routes/usage.ts';

const since = new Date('2026-09-01T00:00:00.000Z');

afterEach(() => vi.restoreAllMocks());

function topTraffic() {
  return queryTopProjectTraffic('account-1', 'synthetic-token', 'void_requests', since, 5);
}

it('sends the query through the shared client and reads its rows', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ data: [{ blob1: 'project-1', requests: 2.4, bandwidth_bytes: 10 }] }),
  );

  await expect(topTraffic()).resolves.toEqual([
    { projectId: 'project-1', requests: 2, bandwidthBytes: 10, lastSeen: undefined },
  ]);
  const [url, init] = vi.mocked(fetch).mock.calls[0];
  expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/account-1/analytics_engine/sql');
  expect(init?.method).toBe('POST');
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic-token');
  expect(new Headers(init?.headers).get('content-type')).toBe('text/plain');
  expect(String(init?.body)).toContain('FROM void_requests');
});

it('stops reading an answer whose body stalls after its first byte', async () => {
  let cancelled = false;
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0x7b]));
        },
        cancel() {
          cancelled = true;
        },
      }),
    ),
  );
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const settled = topTraffic().then(
    () => 'resolved',
    (error: unknown) => error as Error,
  );
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(60_000);
  const outcome = await Promise.race([settled, Promise.resolve('still reading')]);

  expect(outcome).toBeInstanceOf(Error);
  expect((outcome as Error).message).toContain('timed out after 60 seconds');
  expect(cancelled).toBe(true);
});
