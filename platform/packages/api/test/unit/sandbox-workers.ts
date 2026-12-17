// Shared setup for the Sandbox tests that run real Workers in Miniflare.
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { build } from 'vite';

export const root = join(import.meta.dirname, '..', '..', '..', '..', '..');
// Reuse the core SDK's declared Miniflare test dependency.
const require = createRequire(join(root, 'packages/void/package.json'));
// oxlint-disable-next-line typescript/no-unsafe-assignment -- Miniflare is untyped here; each test file narrows what it uses.
export const { Miniflare, convertV4MiniflareOptions } = await import(require.resolve('miniflare'));

/** Bundles `<dir>/<name>.ts` into `<dir>/<name>.mjs` for each Worker, as a deploy would. */
export async function buildSandboxWorkers(dir: string, names: Array<string>): Promise<void> {
  for (const name of names) {
    await build({
      configFile: false,
      logLevel: 'silent',
      resolve: {
        alias: {
          'void/_sandbox-container': join(root, 'packages/void/src/runtime/sandbox/container.ts'),
        },
      },
      ssr: { noExternal: true },
      build: {
        ssr: join(dir, `${name}.ts`),
        outDir: dir,
        emptyOutDir: false,
        target: 'esnext',
        rollupOptions: {
          external: [/^cloudflare:/, /^node:/],
          output: { entryFileNames: `${name}.mjs`, codeSplitting: false },
        },
      },
    });
  }
}
