/**
 * Revalidation of a `target: "workerd"` build. The Worker keeps the pages that it renders in a
 * KV namespace, which a deployment to Cloudflare creates. Nothing creates it for workerd, so
 * the build adds the binding itself: without it the Worker renders every request, and no error
 * says so.
 *
 * The app sets no KV namespace for the pages. One page gets its time from `routing.revalidate`
 * and one from its own `revalidate` export. The loader of each returns another stamp for every
 * render, so a stamp that comes twice is a page from the cache.
 */
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground, StartedServer } from '../../../../test/integration-helpers.ts';
import { build, eventually, readJson, workerdConfig, write } from '../helpers/workerd-server.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** A page whose loader returns another stamp for every render. */
function stampPage(name: string, exports = ''): Record<string, string> {
  return {
    [`pages/${name}.server.ts`]: `import { defineHandler } from 'void';
${exports}
export type Props = Readonly<{ stamp: string }>;

export const loader = defineHandler<Props>(() => ({ stamp: crypto.randomUUID() }));
`,
    [`pages/${name}.tsx`]: `import type { Props } from './${name}.server.ts';

export default function Page({ stamp }: Props) {
  return <p id="stamp">{stamp}</p>;
}
`,
  };
}

const FILES: Record<string, string> = {
  // Cached for an hour, by its path.
  'void.config.ts': workerdConfig("routing: { revalidate: { '/kept': 3600 } },"),
  ...stampPage('kept'),
  // Cached for a second, by the page itself.
  ...stampPage('brief', '\nexport const revalidate = 1;\n'),
  'routes/api/purge.ts': `import { defineHandler } from 'void';
import { revalidate } from 'void/isr';

export const POST = defineHandler(async () => {
  await revalidate({ paths: ['/kept'] });
  return { purged: true };
});
`,
};

describe('target workerd with revalidation', () => {
  let playground: IsolatedPlayground;
  let server: StartedServer | undefined;

  /** The stamp of a page, and what the Worker says about its cache. */
  async function page(path: string): Promise<{ cache: string | null; stamp: string | undefined }> {
    const response = await fetch(`${server!.base}${path}`);
    expect(response.status, path).toBe(200);
    return {
      cache: response.headers.get('x-isr-cache'),
      stamp: /id="stamp">([^<]+)</.exec(await response.text())?.[1],
    };
  }

  beforeAll(async () => {
    playground = await createIsolatedPlayground(ROOT, 'playground/workerd-app');
    await Promise.all(
      Object.entries(FILES).map(([path, content]) => write(playground.root, path, content)),
    );
    const built = await build(playground.root);
    expect(built.status, built.output).toBe(0);
    // The preview runs the build on standalone workerd, on every platform.
    server = await startServer(
      (port) => spawnFixtureServer(playground.root, 'preview', port),
      30_000,
    );
  });

  afterAll(async () => {
    if (server) {
      await killChild(server.child);
    }
    await playground?.cleanup();
  });

  it('gives workerd a KV namespace for the pages, which the regular build output does not have', async () => {
    const namespaces = async (path: string) =>
      (await readJson(join(playground.root, path))).kv_namespaces;
    expect(await namespaces('.void/workerd/wrangler.json')).toEqual([
      { binding: 'KV', id: 'KV' },
      { binding: 'ISR_CACHE', id: 'ISR_CACHE' },
    ]);
    expect(await namespaces('dist/ssr/wrangler.json')).toEqual([{ binding: 'KV', id: 'local' }]);
  });

  it('serves a page from the cache for the time of routing.revalidate, until revalidate() removes it', async () => {
    expect(await page('/kept')).toEqual({ cache: 'MISS', stamp: expect.any(String) });
    // The Worker writes the page to the cache after it has answered.
    const cached = await eventually(
      () => page('/kept'),
      ({ cache }) => cache === 'HIT',
      5000,
    );
    expect(cached).toEqual({ cache: 'HIT', stamp: expect.any(String) });
    expect(await page('/kept')).toEqual(cached);

    const purged = await fetch(`${server!.base}/api/purge`, { method: 'POST' });
    expect(await purged.json()).toEqual({ purged: true });
    const rendered = await page('/kept');
    expect(rendered.cache).toBe('MISS');
    expect(rendered.stamp).not.toBe(cached.stamp);
  });

  it('serves a page that exports revalidate from the cache after its time, and renders the next one', async () => {
    expect((await page('/brief')).cache).toBe('MISS');
    // Longer than the second for which the page is fresh, and than the write to the cache.
    await delay(1500);
    const stale = await page('/brief');
    expect(stale).toEqual({ cache: 'STALE', stamp: expect.any(String) });
    // The stale page was the answer. The next render replaces it in the cache.
    const next = await eventually(
      () => page('/brief'),
      ({ stamp }) => stamp !== stale.stamp,
      5000,
    );
    expect(next.stamp).not.toBe(stale.stamp);
    expect(next.cache).not.toBeNull();
  });
});
