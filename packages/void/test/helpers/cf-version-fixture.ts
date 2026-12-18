import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, afterAll, afterEach, expect, vi } from 'vite-plus/test';
import { prepareCfBuildOutput } from '../../src/cli/cf-build-output.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';

// Vitest's per-file module isolation gives each suite its own roots and hooks.
const roots: Array<string> = [];
type PreparedOutput = NonNullable<Awaited<ReturnType<typeof prepareCfBuildOutput>>>;
const outputRoots = new WeakMap<PreparedOutput, string>();
const cleanups: Array<() => unknown> = [];
afterEach(({ task }) => {
  // Only serial tests patch globals. Restoring after a concurrent test would also reset the
  // local mocks of the tests still running beside it.
  if (!task.concurrent) {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
});
// Concurrent tests share these lists, so one test's end must not release another test's
// servers and directories. Everything is released when the file ends.
afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

/** Serve a fake Cloudflare API until the test ends and return its base URL. */
async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4`;
}

/** Compare JSON with its key order, which a deep equality check ignores. */
function expectSameJson(actual: unknown, expected: unknown): void {
  expect(JSON.stringify(actual, null, 2)).toBe(JSON.stringify(expected, null, 2));
}

async function output(
  config: Record<string, unknown> = {},
  additionalAsset = false,
): Promise<PreparedOutput> {
  const root = await mkdtemp(join(tmpdir(), 'void-cf-runner-test-'));
  roots.push(root);
  const worker = join(root, 'dist', 'ssr');
  await mkdir(worker, { recursive: true });
  await writeFile(join(worker, 'index.js'), 'export default { fetch: () => new Response("ok") };');
  const assets = config.assets as { directory?: string } | undefined;
  if (assets?.directory) {
    const directory = join(worker, assets.directory);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'index.html'), '<h1>Public</h1>');
    if (additionalAsset) {
      await writeFile(join(directory, 'module.js'), 'export const ready = true;');
      await writeFile(join(directory, 'style.css'), 'body { color: red; }');
      await writeFile(join(directory, 'image.png'), Buffer.from([137, 80, 78, 71]));
      await writeFile(join(directory, 'opaque.unknown'), 'opaque');
    }
    await writeFile(join(directory, 'private.txt'), 'Never upload this');
    await writeFile(join(directory, '.assetsignore'), 'private.txt\n');
  }
  await writeFile(
    join(worker, 'wrangler.json'),
    JSON.stringify({
      name: 'void-test',
      compatibility_date: '2026-09-29',
      main: 'index.js',
      workers_dev: true,
      ...config,
    }),
  );
  const prepared = await prepareCfBuildOutput(worker, 'account-id');
  assert(prepared, 'Expected a prepared build output.');
  outputRoots.set(prepared, root);
  return prepared;
}

/** The project root that `output()` created for this prepared output. */
function outputRoot(prepared: PreparedOutput): string {
  const root = outputRoots.get(prepared);
  if (!root) {
    throw new Error('This output was not created by output().');
  }
  return root;
}

export { cleanups, expectSameJson, listen, output, outputRoot, roots };
