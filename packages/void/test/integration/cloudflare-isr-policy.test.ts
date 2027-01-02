import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'cross-spawn';
import { describe, expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import { pathExists } from '../../../../test/path-exists.ts';
import { renderVoidConfig } from '../../src/config-write.ts';
import { readConfig } from '../../src/config.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

const revalidated = 'export const revalidate = 60;\nexport const loader = () => ({});\n';
const route = `import { defineHandler } from 'void';
export const GET = defineHandler((c) => c.text('from a route'));
`;
const page = 'export default function Page() { return <h1>A page</h1>; }\n';

/** Builds an app with an ISR cache and returns a function that requests a path from its preview. */
async function startIsrApp(files: Record<string, string>) {
  const playground = await createIsolatedPlayground(ROOT, 'playground/node-app');
  onTestFinished(playground.cleanup);
  const config = renderVoidConfig({
    target: 'cloudflare',
    cloudflare: { kv_namespaces: [{ binding: 'ISR_CACHE', id: 'a'.repeat(32) }] },
  });
  for (const [file, source] of Object.entries({ 'void.config.ts': config, ...files })) {
    await mkdir(dirname(join(playground.root, file)), { recursive: true });
    await writeFile(join(playground.root, file), source);
  }
  const build = spawnSync('vp', ['build'], { cwd: playground.root, encoding: 'utf8' });
  expect(build.status, `${build.stdout}${build.stderr}`).toBe(0);
  const { base, child } = await startServer(
    (port) => spawnFixtureServer(playground.root, 'preview', port),
    30_000,
  );
  onTestFinished(() => killChild(child));
  const request = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, { headers });
    await response.text();
    return response;
  };
  const expectCached = async (path: string) => {
    await request(path);
    await expect
      .poll(async () => (await request(path)).headers.get('X-ISR-Cache'), { message: path })
      .toBe('HIT');
  };
  return { root: playground.root, request, expectCached };
}

it.each(['assets', 'my files'])(
  "keeps scripts in '%s' out of the ISR cache of a catch-all page",
  { timeout: 120_000 },
  async (assetsDir) => {
    const { root, request, expectCached } = await startIsrApp({
      'pages/[...slug].tsx': page,
      'pages/[...slug].server.ts': revalidated,
      'public/robots.txt': 'User-agent: *',
      'routes/[tenant]/[name].json.ts': route,
      [`routes/${assetsDir}/feed.xml.ts`]: route,
      'vite.config.ts': `import { voidReact } from '@void/react/plugin';
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({ environments: { client: { build: { assetsDir: '${assetsDir}' } } }, plugins: [voidPlugin(), voidReact()] });
`,
    });
    await expectCached('/guide');
    await expectCached('/v1.2');
    // The page matches this URL too, but the file answers.
    for (let i = 0; i < 2; i++) {
      const robots = await request('/robots.txt');
      expect(robots.headers.has('X-ISR-Cache')).toBe(false);
      expect(robots.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    }
    await expectCached(encodeURI(`/${assetsDir}/feed.xml`));
    // Only a route whose own path is in the folder answers there.
    const missing = await request(encodeURI(`/${assetsDir}/catalog.json`));
    expect(missing.status).toBe(404);
    const scripts = await readdir(join(root, 'dist/client', assetsDir));
    const script = encodeURI(`/${assetsDir}/${scripts.find((file) => file.endsWith('.js'))!}`);
    for (let i = 0; i < 2; i++) {
      const response = await request(script);
      expect(response.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
      expect(response.headers.has('X-ISR-Cache')).toBe(false);
      const again = await request(script, { 'If-None-Match': response.headers.get('ETag')! });
      expect(again.status).toBe(304);
    }
  },
);

it('caches a page inside the assets folder', { timeout: 120_000 }, async () => {
  const { expectCached } = await startIsrApp({
    'pages/assets/[id].tsx': page,
    'pages/assets/[id].server.ts': revalidated,
  });
  await expectCached('/assets/v1.2');
});

describe('explicit ISR policy in real builds', () => {
  it.each(['server', 'static'])('disables ISR while preserving %s output', async (output) => {
    const playground = await createIsolatedPlayground(ROOT, 'playground/markdown-blog');
    try {
      const configPath = join(playground.root, 'void.config.ts');
      const config = readConfig(playground.root);
      await writeFile(
        configPath,
        renderVoidConfig({
          ...config,
          output: output as 'server' | 'static',
          routing: { ...config.routing, isr: false },
          cloudflare: {
            ...config.cloudflare,
            name: 'isr-policy-test',
            compatibility_date: '2026-02-24',
          },
        }),
      );
      const build = spawnSync('vp', ['build'], {
        cwd: playground.root,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: 60_000,
      });
      expect(build.status, `${build.stdout ?? ''}${build.stderr ?? ''}`).toBe(0);
      const entry = await readFile(join(playground.root, '.void/entry.ts'), 'utf8');
      expect(entry).not.toContain('handleIsr');
      const generated = JSON.parse(
        await readFile(join(playground.root, 'dist/ssr/wrangler.json'), 'utf8'),
      ) as { kv_namespaces?: Array<{ binding: string }> };
      expect(
        (generated.kv_namespaces ?? []).some(
          (binding: { binding: string }) => binding.binding === 'ISR_CACHE',
        ),
      ).toBe(false);
      if (output === 'static') {
        expect(await pathExists(join(playground.root, 'dist/client/index.html'))).toBe(true);
      }
    } finally {
      await playground.cleanup();
    }
  });
});
