import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { toSlash } from 'pathslash';
import { resolveConfig } from 'vite';
import type { ResolvedConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

const MESSAGE = 'set `vite: { configFile: false }` in your VitePress config';
const roots: Array<string> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

type Site = {
  dependencies?: Record<string, string>;
  /** Set in the Vite config that VitePress loads. */
  publicDir?: string | false;
  /** Set in the VitePress config, as `outDir` and `vite.publicDir`. */
  outDir?: string;
  sitePublicDir?: string;
};

/** Resolves a project's Vite config as VitePress 2 does: its plugin adds the site's config. */
async function resolveInVitePress(
  command: 'build' | 'serve',
  config: Record<string, unknown>,
  { dependencies = {}, publicDir, outDir = '.vitepress/dist', sitePublicDir }: Site = {},
): Promise<ResolvedConfig> {
  const root = await mkdtemp(join(tmpdir(), 'void-vitepress-guard-'));
  roots.push(root);
  const files = {
    'package.json': JSON.stringify({ type: 'module', dependencies }),
    'void.json': JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, ...config }),
    'worker.ts': 'export default { fetch: () => new Response() };',
    ...(!config.cloudflare && { 'routes/api/hello.ts': 'export const GET = () => ({});' }),
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  const siteConfig = {
    vitepress: { srcDir: root, outDir: join(root, outDir) },
    ...(sitePublicDir && { publicDir: sitePublicDir }),
  };
  return resolveConfig(
    {
      root,
      configFile: false,
      logLevel: 'silent',
      publicDir,
      plugins: [voidPlugin(), { name: 'vitepress', config: () => siteConfig }],
    },
    command,
  );
}

const worksInDev: Array<[string, Record<string, unknown>, Record<string, string>]> = [
  ['an app with a Node target', { target: 'node' }, {}],
  ['a framework with its own adapter', {}, { astro: '*' }],
];

describe('voidPlugin() inside VitePress', () => {
  it.each([
    ['a Void app', {}, {}],
    ['an existing Worker', { cloudflare: { main: 'worker.ts' } }, {}],
    ['a framework that Void builds', {}, { vinext: '^0.0.5', react: '^19.0.0' }],
  ])('stops the build and the dev server for %s', async (_, config, dependencies) => {
    await expect(resolveInVitePress('build', config, { dependencies })).rejects.toThrow(MESSAGE);
    await expect(resolveInVitePress('serve', config, { dependencies })).rejects.toThrow(MESSAGE);
  });

  it('stops only the build for an app with a Node target', async () => {
    await expect(resolveInVitePress('build', { target: 'node' })).rejects.toThrow(MESSAGE);
    await expect(resolveInVitePress('serve', { target: 'node' })).resolves.toBeDefined();
  });

  it.each(['@sveltejs/kit', 'nuxt', '@analogjs/platform', 'astro'])(
    'stops nothing for %s, which has its own adapter',
    async (framework) => {
      const dependencies = { [framework]: '*' };
      await expect(resolveInVitePress('build', {}, { dependencies })).resolves.toBeDefined();
      await expect(resolveInVitePress('serve', {}, { dependencies })).resolves.toBeDefined();
    },
  );

  it.each(worksInDev)("stops VitePress 1's dev server for %s", async (_, config, dependencies) => {
    const resolved = await resolveInVitePress('serve', config, { dependencies });
    const guard = resolved.plugins.find(({ name }) => name === 'void:vitepress-guard')!;
    const { handler } = guard.configResolved as { handler: (config: ResolvedConfig) => void };
    // VitePress 1 runs Vite 5, which has no client environment.
    expect(() => handler({ ...resolved, environments: {} })).toThrow(MESSAGE);
  });

  it.each(worksInDev)(
    "keeps the site's public files for %s when publicDir is VitePress's output",
    async (_, config, dependencies) => {
      const publicDir = async (site: Site) => {
        const resolved = await resolveInVitePress('serve', config, { dependencies, ...site });
        return resolved.publicDir && toSlash(relative(resolved.root, resolved.publicDir));
      };

      expect(await publicDir({ publicDir: '.vitepress/dist' })).toBe('public');
      expect(await publicDir({ publicDir: './site/', outDir: 'site' })).toBe('public');
      // The VitePress config has the last word.
      expect(await publicDir({ publicDir: '.vitepress/dist', sitePublicDir: 'static' })).toBe(
        'static',
      );
      // Any other folder is the author's choice.
      expect(await publicDir({ publicDir: 'docs/.vitepress/dist' })).toBe('docs/.vitepress/dist');
      expect(await publicDir({ publicDir: '.vitepress/dist', outDir: 'site' })).toBe(
        '.vitepress/dist',
      );
      expect(await publicDir({ publicDir: false })).toBe('');
      expect(await publicDir({})).toBe('public');
    },
  );
});
