import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import spawn from 'cross-spawn';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '../../../..');
const SUBSCRIBERS = 300;

// Real Durable Objects in workerd, through a built Worker: a topic past 256 subscribers splits
// into parts, every subscriber gets each publish, and a revoke reaches a subscriber in a part.
it('serves 300 subscribers on one topic and revokes one of them', async () => {
  const fixture = createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(fixture.cleanup);
  const write = (path: string, source: string) => {
    const file = join(fixture.root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  write(
    'src/live.ts',
    `import { defineLiveStream } from 'void/live';
export const live = defineLiveStream({ id: 'parts', allowAnonymousControl: true });
`,
  );
  write(
    'routes/api/news.ts',
    `import { defineHandler } from 'void';
import { live } from '../../src/live.ts';
export const GET = defineHandler((c) => live.connect(c, { owner: c.req.query('owner') ?? null }));
export const POST = defineHandler((c) => live.control(c, { owner: c.req.query('owner') ?? null }));
export const PUT = defineHandler(async (c) => {
  await live.publish('news', { n: Number(c.req.query('n')) });
  return c.text('published');
});
export const DELETE = defineHandler(async (c) => {
  await live.revoke('news', c.req.query('owner') ?? '');
  return c.text('revoked');
});
`,
  );
  const build = spawn.sync('vp', ['run', 'build'], {
    cwd: fixture.root,
    encoding: 'utf8',
    env: { ...process.env, VOID_INSPECTOR_PORT: 'false' },
  });
  expect(build.status, build.stderr || build.stdout).toBe(0);

  const server = await startServer(
    (port) => spawnFixtureServer(fixture.root, 'preview', port),
    20_000,
  );
  onTestFinished(() => killChild(server.child));
  const url = `${server.base}/api/news`;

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
    expect(connection.status, server.output()).toBe(200);
    responses.push(connection);
    const frames = readEvents(connection.body!);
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

  // The last subscriber is in part 1.
  const last = subscribers[SUBSCRIBERS - 1];
  expect(
    await (await fetch(`${url}?owner=user:${SUBSCRIBERS - 1}`, { method: 'DELETE' })).text(),
  ).toBe('revoked');
  expect((await last.next()).value).toContain('event: revoked');

  expect(await (await fetch(`${url}?n=2`, { method: 'PUT' })).text()).toBe('published');
  expect((await subscribers[0].next()).value).toContain('"n":2');
  expect((await subscribers[SUBSCRIBERS - 2].next()).value).toContain('"n":2');
}, 180_000);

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
