import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
  waitForServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '../../../..');

// Each version rejects subscriptions to its own topic, so the test can tell
// which version's hooks a running stream uses.
function streamModule(version: string): string {
  return `import { defineLiveStream } from 'void/live';
export const version = ${JSON.stringify(version)};
export const live = defineLiveStream({
  id: 'feed',
  allowAnonymousControl: true,
  onSubscribe: (ctx) => ctx.topic === 'blocked-' + version ? new Response('blocked', { status: 403 }) : undefined,
});
`;
}

it('keeps a live stream working after its module is edited in dev', async () => {
  const fixture = await createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(fixture.cleanup);
  const write = async (path: string, source: string) => {
    const file = join(fixture.root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await write('src/live.ts', streamModule('v1'));
  await write(
    'routes/api/feed.ts',
    `import { defineHandler } from 'void';
import { live, version } from '../../src/live.ts';
export const GET = defineHandler((c) => c.req.query('connectionId') ? live.connect(c) : c.text(version));
export const POST = defineHandler((c) => live.control(c));
export const PUT = defineHandler(async (c) => {
  await live.publish('news', { version });
  return c.text('published');
});
`,
  );

  const server = await startServer((port) => spawnFixtureServer(fixture.root, 'dev', port), 20_000);
  onTestFinished(() => killChild(server.child));
  const url = server.base + '/api/feed';
  const waitForVersion = (version: string) =>
    waitForServer(url, 10_000, {
      expectStatus: 200,
      expectBody: version,
      diagnostics: server.output,
    });

  await waitForVersion('v1');
  // Evaluating the edited module defines the 'feed' stream a second time. The new source is as long
  // as the old one and replaces it in place. A normal write empties the file first, so the dev
  // server can update the Worker twice, and the second update drops the connection opened below.
  await writeFile(join(fixture.root, 'src/live.ts'), streamModule('v2'), { flag: 'r+' });
  await waitForVersion('v2');

  const connectionId = 'connection-after-edit';
  const connection = await fetch(`${url}?connectionId=${connectionId}`);
  expect(connection.status, server.output()).toBe(200);
  const frames = readFrames(connection.body!);
  expect((await frames.next()).value).toBe(': connected');
  expect((await frames.next()).value).toContain('event: ready');

  const control = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      connectionId,
      operations: [
        { kind: 'subscribe', id: 'old', topic: 'blocked-v1' },
        { kind: 'subscribe', id: 'new', topic: 'blocked-v2' },
        { kind: 'subscribe', id: 'news', topic: 'news' },
      ],
    }),
  });
  expect(control.status, server.output()).toBe(200);
  const { results } = await control.json<{ results: Array<{ id: string; ok: boolean }> }>();
  expect(results.map(({ id, ok }) => [id, ok])).toEqual([
    ['old', true],
    ['new', false],
    ['news', true],
  ]);

  expect(await (await fetch(url, { method: 'PUT' })).text()).toBe('published');
  const event = await frames.next();
  expect(event.value).toContain('"data":{"version":"v2"}');
  await frames.return(undefined);
}, 60_000);

async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<string, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end !== -1) {
        yield buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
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

// A built Worker evaluates each module once, so a second definition of an id is a mistake.
it('rejects two streams with the same id in a built Worker', async () => {
  const fixture = await createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(fixture.cleanup);
  const write = async (path: string, source: string) => {
    const file = join(fixture.root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await write('src/live-a.ts', streamModule('a'));
  await write('src/live-b.ts', streamModule('b'));
  await write(
    'routes/api/feeds.ts',
    `import { defineHandler } from 'void';
export const GET = defineHandler(async (c) => {
  await import('../../src/live-a.ts');
  await import('../../src/live-b.ts');
  return c.text('both');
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
  onTestFinished(() => killChild(server.child));
  const response = await fetch(`${server.base}/api/feeds`);
  expect(response.status, server.output()).toBe(500);
  await expect
    .poll(server.output)
    .toContain('live: stream id "feed" is defined twice in this Worker.');
}, 120_000);
