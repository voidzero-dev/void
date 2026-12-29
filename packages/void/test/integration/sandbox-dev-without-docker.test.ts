import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '../../../..');

it('starts the dev server without Docker and rejects Sandbox calls with a clear error', async () => {
  const fixture = await createIsolatedPlayground(repository, 'playground/ssr');
  onTestFinished(fixture.cleanup);
  const write = async (path: string, source: string) => {
    const file = join(fixture.root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source);
  };
  await write(
    'routes/api/sandbox.ts',
    `import { defineHandler } from 'void';
import { getSandbox, SandboxUnavailableError } from 'void/sandbox';
export const GET = defineHandler(async (c) => {
  try {
    const instanceType = JSON.parse(c.req.query('size') ?? '"basic"');
    const sandbox = await getSandbox('default', { instanceType });
    await sandbox.run(['true']);
    return c.text('ran');
  } catch (error) {
    if (error instanceof SandboxUnavailableError) {
      return c.json({ name: error.name, message: error.message }, 503);
    }
    if (error instanceof TypeError) {
      return c.json({ name: error.name, message: error.message }, 400);
    }
    throw error;
  }
});
`,
  );
  await write(
    'routes/api/ping.ts',
    `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('pong'));
`,
  );

  // The Cloudflare plugin and Void's probe both run the Docker CLI named here.
  const server = await startServer(
    (port) =>
      spawnFixtureServer(fixture.root, 'dev', port, {
        WRANGLER_DOCKER_BIN: join(fixture.root, 'missing-docker'),
      }),
    30_000,
  );
  onTestFinished(() => killChild(server.child));

  const ping = await fetch(`${server.base}/api/ping`);
  expect(ping.status, server.output()).toBe(200);
  expect(await ping.text()).toBe('pong');

  const sandbox = await fetch(`${server.base}/api/sandbox`);
  expect(sandbox.status, server.output()).toBe(503);
  expect(await sandbox.json()).toEqual({
    name: 'SandboxUnavailableError',
    message:
      "Docker isn't running, so sandboxes are unavailable in the dev server. Start Docker and restart the dev server.",
  });
  // Sizes are checked as they are after a deploy.
  const undersized = await fetch(
    `${server.base}/api/sandbox?size=${encodeURIComponent('{"vcpu":1,"memoryMib":255,"diskMb":4000}')}`,
  );
  expect(undersized.status, server.output()).toBe(400);
  expect(await undersized.json()).toMatchObject({
    name: 'TypeError',
    message: expect.stringContaining('Sandbox instanceType must be lite, basic'),
  });
  expect(server.output()).toContain(
    "Docker isn't running, so sandboxes are unavailable. Start Docker and restart the dev server to use them.",
  );
});
