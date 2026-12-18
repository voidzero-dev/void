import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

const src = resolve(import.meta.dirname, '../../src');
const temporary = await mkdtemp(join(tmpdir(), 'void-stream-abort-'));
let runtime: Miniflare;

// workerd's native streams, unlike Node's, do not stop a pending read when
// the signal given to pipeThrough aborts, so these reads run in workerd.
describe('reads stopped by a signal in workerd', () => {
  beforeAll(async () => {
    await writeFile(
      join(temporary, 'worker.ts'),
      `
import { verifyApprovedAssets } from ${JSON.stringify(join(src, 'deploy/approved-assets.ts'))};
import { InvocationBudget } from ${JSON.stringify(join(src, 'invocation-budget.ts'))};
import { readR2Bytes } from ${JSON.stringify(join(src, 'worker-upload.ts'))};

/** Runs read on a two-byte body whose second byte is held until the read settles. */
async function settled(read) {
  const fixed = new FixedLengthStream(2);
  const writer = fixed.writable.getWriter();
  void writer.write(new Uint8Array([1]));
  const start = Date.now();
  const outcome = await Promise.race([
    read(fixed.readable).then(() => 'resolved', (error) => String(error?.message ?? error)),
    scheduler.wait(1000).then(() => 'pending'),
  ]);
  const fast = Date.now() - start < 500;
  // A cancelled body refuses the held byte; one still being read takes it.
  const bodyCancelled = await writer.write(new Uint8Array([2])).then(() => false, () => true);
  return { outcome, fast, bodyCancelled };
}

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/approved-assets') {
      return Response.json(await settled((body) => verifyApprovedAssets({
        bucket: { get: async () => ({ size: 2, body }) },
        locations: new Map([['hash', { key: 'assets/project/hash', offset: 0, size: 2 }]]),
        manifest: { '/a.txt': { hash: 'hash', size: 2 } },
        budget: new InvocationBudget(30),
      })));
    }
    return Response.json(
      await settled((body) =>
        readR2Bytes({ get: async () => ({ size: 2, body }) }, 'module', AbortSignal.timeout(30)),
      ),
    );
  },
};
`,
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
        modulesRoot: temporary,
        scriptPath: join(temporary, 'worker.mjs'),
      }),
    );
  });

  afterAll(async () => {
    await runtime?.dispose();
    await rm(temporary, { recursive: true, force: true });
  });

  it('reports approved assets out of time at the deadline while a body holds its next byte', async () => {
    expect(await (await runtime.dispatchFetch('http://localhost/approved-assets')).json()).toEqual({
      outcome: 'Verifying the approved assets ran out of time. Deploy again.',
      fast: true,
      bodyCancelled: true,
    });
  });

  it('stops an R2 object read at its signal while a body holds its next byte', async () => {
    expect(await (await runtime.dispatchFetch('http://localhost/read-bytes')).json()).toEqual({
      outcome: 'The operation was aborted due to timeout',
      fast: true,
      bodyCancelled: true,
    });
  });
});
