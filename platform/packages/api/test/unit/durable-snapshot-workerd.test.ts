import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { expect, it } from 'vite-plus/test';

/** Bundles `contents`, whose `./` imports name files in `src`, and runs it in workerd. */
async function runSnapshotWorker(contents: string) {
  const root = resolve(import.meta.dirname, '../../src');
  const temporary = await mkdtemp(join(tmpdir(), 'void-durable-snapshot-'));
  let runtime: Miniflare | undefined;
  try {
    await writeFile(
      join(temporary, 'worker.ts'),
      contents.replaceAll("from './", `from '${root}/`),
    );
    await build({
      configFile: false,
      logLevel: 'silent',
      ssr: { noExternal: true },
      build: {
        ssr: join(temporary, 'worker.ts'),
        outDir: temporary,
        emptyOutDir: false,
        target: 'esnext',
        rollupOptions: {
          external: [/^cloudflare:/, /^node:/],
          output: { entryFileNames: 'worker.mjs', codeSplitting: false },
        },
      },
    });
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        compatibilityDate: '2026-02-12',
        compatibilityFlags: ['nodejs_compat'],
        r2Buckets: ['RELEASES'],
        modulesRoot: temporary,
        scriptPath: join(temporary, 'worker.mjs'),
      }),
    );
    const response = await runtime.dispatchFetch('http://localhost/');
    return await response.json();
  } finally {
    await runtime?.dispose();
    await rm(temporary, { recursive: true, force: true });
  }
}

it('aborting a stalled R2 copy cancels its source and ends the R2 PUT in workerd', async () => {
  const result = await runSnapshotWorker(`
import { putDurableSnapshotModule } from './provisioning/durable-snapshot.ts';
import { r2WorkerModule } from './worker-upload.ts';
export default {
  async fetch(request, env) {
    const reading = Promise.withResolvers();
    const canceled = Promise.withResolvers();
    const putEnded = Promise.withResolvers();
    const source = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      pull() { reading.resolve(); },
      cancel() { canceled.resolve(); },
    }, { highWaterMark: 0 });
    const module = r2WorkerModule(
      { get: async () => ({ body: source }) },
      { name: 'app.js', key: 'input', type: 'text/javascript', size: 2, sha256: 'digest' },
      { missing: 'missing', changed: 'changed' },
    );
    const bucket = {
      put: (...args) => env.RELEASES.put(...args).finally(() => putEnded.resolve()),
      get: key => env.RELEASES.get(key),
    };
    const controller = new AbortController();
    const copy = putDurableSnapshotModule(bucket, 'release', module, module.sha256, controller.signal);
    await reading.promise;
    controller.abort(new Error('snapshot deadline'));
    const error = await copy.catch(e => e.message);
    const stopped = await Promise.race([
      Promise.all([canceled.promise, putEnded.promise]).then(() => true),
      scheduler.wait(5000).then(() => false),
    ]);
    return Response.json({ error, stopped });
  },
};`);
  expect(result).toEqual({ error: 'snapshot deadline', stopped: true });
});

it('cancels the upstream asset reader when a restore stalls after receiving bytes', async () => {
  const result = await runSnapshotWorker(`
import { readR2Bytes } from './worker-upload.ts';
export default {
  async fetch() {
    const stalled = Promise.withResolvers();
    const canceled = Promise.withResolvers();
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      pull() { stalled.resolve(); },
      cancel() { canceled.resolve(true); },
    }, { highWaterMark: 0 });
    const controller = new AbortController();
    const reading = readR2Bytes({ get: async () => ({ body, size: 2 }) }, 'asset', controller.signal).catch(e => e.message);
    await stalled.promise;
    controller.abort(new Error('restore deadline'));
    return Response.json({
      error: await reading,
      canceled: await Promise.race([canceled.promise, scheduler.wait(500).then(() => false)]),
    });
  },
};`);
  expect(result).toEqual({ error: 'restore deadline', canceled: true });
});
