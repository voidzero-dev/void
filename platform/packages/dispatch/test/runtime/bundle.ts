import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';

export type LocalRuntime = {
  ready: Promise<URL>;
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>;
  dispose(): Promise<void>;
};

/** The path of a dispatch source file, for a fixture to import. */
export function dispatchSource(file: string): string {
  return fileURLToPath(new URL(`../../src/${file}`, import.meta.url).href);
}

/** Bundles a Worker fixture that imports dispatch's source into one script. */
export async function bundleFixture(fixture: string): Promise<string> {
  const build = await rolldown({
    input: 'virtual:dispatch-fixture',
    external: [/^cloudflare:/, /^node:/],
    plugins: [
      {
        name: 'dispatch-fixture',
        resolveId: (id) => (id === 'virtual:dispatch-fixture' ? id : undefined),
        load: (id) => (id === 'virtual:dispatch-fixture' ? fixture : undefined),
      },
    ],
  });
  try {
    const { output } = await build.generate({ format: 'esm' });
    const entry = output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry);
    if (!entry || entry.type !== 'chunk') {
      throw new Error('Dispatch test bundle is missing');
    }
    return entry.code;
  } finally {
    await build.close();
  }
}

/** Starts Workers in workerd, through the Miniflare that Wrangler ships, and waits until they run. */
export async function startRuntime(options: Record<string, unknown>): Promise<LocalRuntime> {
  const require = createRequire(import.meta.url);
  const miniflarePath = createRequire(require.resolve('wrangler')).resolve('miniflare');
  const { Miniflare, convertV4MiniflareOptions } = (await import(
    pathToFileURL(miniflarePath).href
  )) as {
    Miniflare: new (options: Record<string, unknown>) => LocalRuntime;
    convertV4MiniflareOptions: (options: Record<string, unknown>) => Record<string, unknown>;
  };
  const runtime = new Miniflare(convertV4MiniflareOptions(options));
  await runtime.ready;
  return runtime;
}
