import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from 'vite';
import type { InlineConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

async function createProject(
  config: Record<string, unknown> = { worker: { compatibility_date: '2026-02-24' } },
  dependencies: Record<string, string> = {},
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-dev-cors-'));
  roots.push(root);
  await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
  await writeFile(join(root, 'void.json'), JSON.stringify(config));
  await mkdir(join(root, 'routes', 'api'), { recursive: true });
  await writeFile(join(root, 'routes', 'api', 'hello.ts'), 'export const GET = () => ({});');
  return root;
}

/** The CORS settings Vite resolves for `vp dev`, or for `vp preview` with `isPreview`. */
async function resolveCors(root: string, config: InlineConfig = {}, isPreview = false) {
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const { voidPlugin } = await import('../../src/index.ts');
  const mode = isPreview ? 'production' : 'development';
  const resolved = await resolveConfig(
    { ...config, root, configFile: false, logLevel: 'silent', plugins: [voidPlugin()] },
    'serve',
    mode,
    mode,
    isPreview,
  );
  return { server: resolved.server.cors, preview: resolved.preview.cors };
}

describe("Vite's CORS middleware", () => {
  it.each([
    ['dev of a Cloudflare app', undefined, false],
    ['preview of a Cloudflare app', undefined, true],
    ['dev of a Node app', { target: 'node' }, false],
    ['preview of a Node app', { target: 'node' }, true],
  ] as const)('is off in %s', async (_, config, isPreview) => {
    await expect(resolveCors(await createProject(config), {}, isPreview)).resolves.toEqual({
      server: false,
      preview: false,
    });
  });

  it.each([true, { origin: 'https://example.com' }])(
    'follows server.cors %j from the config in dev and preview',
    async (cors) => {
      await expect(resolveCors(await createProject(), { server: { cors } })).resolves.toEqual({
        server: cors,
        preview: cors,
      });
    },
  );

  it('follows preview.cors from the config in preview', async () => {
    await expect(
      resolveCors(await createProject(), { preview: { cors: true } }, true),
    ).resolves.toEqual({
      server: false,
      preview: true,
    });
  });

  it("keeps Vite's default in a framework app", async () => {
    const root = await createProject(undefined, { vinext: '^0.0.5', react: '^19.0.0' });
    const { server, preview } = await resolveCors(root);
    expect(server).toEqual({ origin: expect.any(RegExp) });
    expect(preview).toEqual(server);
  });
});
