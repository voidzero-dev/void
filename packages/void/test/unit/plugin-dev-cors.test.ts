import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from 'vite';
import type { InlineConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const roots: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createProject(
  config: Record<string, unknown> = { worker: { compatibility_date: '2026-02-24' } },
  dependencies: Record<string, string> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'void-dev-cors-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', dependencies }));
  writeFileSync(join(root, 'void.json'), JSON.stringify(config));
  mkdirSync(join(root, 'routes', 'api'), { recursive: true });
  writeFileSync(join(root, 'routes', 'api', 'hello.ts'), 'export const GET = () => ({});');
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
    await expect(resolveCors(createProject(config), {}, isPreview)).resolves.toEqual({
      server: false,
      preview: false,
    });
  });

  it.each([true, { origin: 'https://example.com' }])(
    'follows server.cors %j from the config in dev and preview',
    async (cors) => {
      await expect(resolveCors(createProject(), { server: { cors } })).resolves.toEqual({
        server: cors,
        preview: cors,
      });
    },
  );

  it('follows preview.cors from the config in preview', async () => {
    await expect(resolveCors(createProject(), { preview: { cors: true } }, true)).resolves.toEqual({
      server: false,
      preview: true,
    });
  });

  it("keeps Vite's default in a framework app", async () => {
    const root = createProject(undefined, { vinext: '^0.0.5', react: '^19.0.0' });
    const { server, preview } = await resolveCors(root);
    expect(server).toEqual({ origin: expect.any(RegExp) });
    expect(preview).toEqual(server);
  });
});
