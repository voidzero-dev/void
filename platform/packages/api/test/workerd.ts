import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { build } from 'vite';

/**
 * Bundles `contents`, whose `./` imports name files in `src`, and runs it in
 * workerd with an R2 bucket bound as `RELEASES`. Returns the JSON its fetch
 * handler answers.
 */
export async function runInWorkerd(contents: string) {
  const root = resolve(import.meta.dirname, '../src');
  const temporary = await mkdtemp(join(tmpdir(), 'void-workerd-'));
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
