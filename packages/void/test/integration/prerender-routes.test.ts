import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');

it.each(['cloudflare', 'node'])(
  'serves prerendered GET routes in %s preview',
  async (target) => {
    const fixture = createIsolatedPlayground(repository, 'playground/node-app');
    const { root } = fixture;
    let preview: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      rmSync(join(root, 'routes'), { recursive: true, force: true });
      rmSync(join(root, 'pages'), { recursive: true, force: true });
      mkdirSync(join(root, 'routes/api'), { recursive: true });
      writeFileSync(
        join(root, 'vite.config.ts'),
        `
import { defineConfig } from 'vite-plus';
import { voidPlugin } from 'void';
export default defineConfig({ plugins: [voidPlugin()] });
`,
      );
      writeFileSync(
        join(root, 'void.config.ts'),
        `
import { defineConfig } from 'void/config';
export default defineConfig({
  target: ${JSON.stringify(target)},
  routing: { rewrites: { '/artifact': '/__void/prerendered/manifest.json' } },
});
`,
      );
      writeFileSync(
        join(root, 'routes/api/feed.xml.ts'),
        `
import { defineHandler } from 'void';
export const prerender = true;
export const GET = defineHandler(
  async (c, next) => {
    c.header('x-before', c.req.header('x-value') ?? 'build-only');
    if (c.req.header('x-deny')) return c.text('denied', 403);
    await next();
    if (c.req.header('x-value')) c.header('x-after', 'live');
    else c.header('x-build-only', 'build');
  },
  (c) => {
    c.header('x-leaf', 'kept');
    return c.body('<rss>' + (c.req.header('x-value') ?? 'snapshot') + '</rss>', 200,
      { 'content-type': 'application/xml' });
  },
);
`,
      );
      writeFileSync(
        join(root, 'routes/api/[name].ts'),
        `
import { defineHandler } from 'void';
import type { RouteParams } from 'void/routes';
export const prerender = true;
export function getPrerenderPaths(): RouteParams<'/api/[name]'>[] {
  return [{ name: 'café' }];
}
export const GET = defineHandler.withValidator({
  query: {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate(value: unknown) {
        if (value && typeof value === 'object' && 'invalid' in value) {
          return { issues: [{ message: 'Invalid query' }] };
        }
        return { value };
      },
    },
  },
})((c) => {
  return new Response(new Uint8Array([0, 128, c.req.header('x-value') ? 10 : 255]), {
    headers: { 'content-type': 'application/octet-stream' },
  });
});
export const POST = () => new Response('posted');
`,
      );
      execFileSync('vp', ['build'], { cwd: root, stdio: 'pipe', timeout: 60_000 });
      if (target === 'node') {
        const tsconfig = join(root, 'tsconfig.json');
        const config = JSON.parse(readFileSync(tsconfig, 'utf8')) as {
          compilerOptions: Record<string, unknown>;
        };
        config.compilerOptions.paths = { 'void/routes': ['./.void/routes.d.ts'] };
        writeFileSync(tsconfig, JSON.stringify({ ...config, files: ['.void/routes.d.ts'] }));
        const typecheck = spawnSync(
          process.execPath,
          [join(repository, 'node_modules/typescript/bin/tsc'), '--project', tsconfig],
          { cwd: root, encoding: 'utf8', timeout: 30_000 },
        );
        expect(typecheck.status, typecheck.stdout + typecheck.stderr).toBe(0);
      }
      const manifest = JSON.parse(
        readFileSync(join(root, 'dist/client/__void/prerendered/manifest.json'), 'utf8'),
      ) as Record<string, { digest: string }>;
      expect(Object.keys(manifest).sort()).toEqual(['/api/caf%C3%A9', '/api/feed.xml']);
      preview = await startServer((port) => spawnFixtureServer(root, 'preview', port), 30_000);
      const { base } = preview;
      const response = await fetch(`${base}/api/feed.xml`, { headers: { 'x-value': 'request' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/xml');
      expect(response.headers.get('x-leaf')).toBe('kept');
      expect(response.headers.get('x-before')).toBe('request');
      expect(response.headers.get('x-after')).toBe('live');
      expect(response.headers.has('x-build-only')).toBe(false);
      expect(await response.text()).toBe('<rss>snapshot</rss>');
      expect((await fetch(`${base}/api/feed.xml`, { headers: { 'x-deny': '1' } })).status).toBe(
        403,
      );

      for (const [name, lastByte] of [
        ['caf%C3%A9', 255],
        ['fresh', 10],
      ]) {
        const binary = await fetch(`${base}/api/${name}`, { headers: { 'x-value': 'request' } });
        expect([...new Uint8Array(await binary.arrayBuffer())]).toEqual([0, 128, lastByte]);
      }
      const head = await fetch(`${base}/api/caf%C3%A9`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-type')).toBe('application/octet-stream');
      expect(await head.text()).toBe('');
      expect((await fetch(`${base}/api/caf%C3%A9?invalid=1`)).status).toBe(400);
      expect(await (await fetch(`${base}/api/caf%C3%A9`, { method: 'POST' })).text()).toBe(
        'posted',
      );
      for (const path of [
        'artifact',
        '__void/prerendered/manifest.json',
        '%5F%5Fvoid/prerendered/manifest.json',
        '__void%2fprerendered/manifest.json',
        '__void/PRERENDERED/manifest.json',
        `__void/prerendered/${manifest['/api/feed.xml'].digest}.bin`,
      ]) {
        expect((await fetch(`${base}/${path}`)).status, path).toBe(404);
      }
      expect((await fetch(`${base}/__void/prerender-paths`, { method: 'POST' })).status).toBe(404);

      if (target === 'cloudflare') {
        await killChild(preview.child);
        preview = undefined;
        // A concrete route wins over the listed dynamic route.
        writeFileSync(
          join(root, 'routes/api/café.ts'),
          `export const GET = () => new Response('wrong');`,
        );
        for (const [file, body] of [
          ['cookie', `new Response('private', { headers: { 'Set-Cookie': 'session=x' } })`],
          ['status', `new Response(null, { status: 204 })`],
          [
            'stream',
            `new Response(new ReadableStream({ start(c) { c.error(new Error('render broke')); } }))`,
          ],
        ]) {
          writeFileSync(
            join(root, `routes/api/${file}.ts`),
            `export const prerender = true; export const GET = () => ${body};`,
          );
        }
        const build = spawnSync('vp', ['build'], { cwd: root, encoding: 'utf8', timeout: 60_000 });
        expect(build.status, build.stderr).toBe(1);
        expect(build.stderr).toContain('/api/caf%C3%A9: Expected HTTP 200, got 422');
        expect(build.stderr).toMatch(/\/api\/cookie: .*cookie/);
        expect(build.stderr).toContain('/api/status: Expected HTTP 200, got 204');
        expect(build.stderr).toContain('render broke');
      }
    } finally {
      if (preview) {
        await killChild(preview.child);
      }
      fixture.cleanup();
    }
  },
  120_000,
);
