import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { toSlash } from 'pathslash';
import { resolveConfig } from 'vite';
import type { ResolvedConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';

// Like the Cloudflare plugin, this sends the client files to a folder of its own.
vi.mock('../../src/plugin-cloudflare.ts', () => ({
  cloudflare: () => [
    {
      name: 'mock:cloudflare',
      configEnvironment: (name: string) =>
        name === 'client' ? { build: { outDir: 'dist/client' } } : undefined,
    },
  ],
}));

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
  /** Whether this is the build of the server files, the only one in MPA mode. */
  ssr?: boolean;
};

/** Resolves a project's Vite config as VitePress 2 does: its plugin adds the site's config. */
async function resolveInVitePress(
  command: 'build' | 'serve',
  config: Record<string, unknown>,
  { dependencies = {}, publicDir, outDir = '.vitepress/dist', sitePublicDir, ssr }: Site = {},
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
  const vitepress = {
    srcDir: root,
    outDir: join(root, outDir),
    tempDir: join(root, '.vitepress/.temp'),
  };
  const siteConfig = { vitepress, ...(sitePublicDir && { publicDir: sitePublicDir }) };
  return resolveConfig(
    {
      root,
      configFile: false,
      logLevel: 'silent',
      publicDir,
      ...(command === 'build' && {
        build: { ssr, outDir: ssr ? vitepress.tempDir : vitepress.outDir },
      }),
      plugins: [voidPlugin(), { name: 'vitepress', config: () => siteConfig }],
    },
    command,
  );
}

/** Runs the check as VitePress 1 does. Its Vite 5 leaves `environments` as the plugins wrote it. */
async function checkInVitePress1(...args: Parameters<typeof resolveInVitePress>): Promise<void> {
  const resolved = await resolveInVitePress(...args);
  const guard = resolved.plugins.find(({ name }) => name === 'void:vitepress-guard')!;
  const { handler } = guard.configResolved as { handler: (config: unknown) => void };
  handler({ ...resolved, environments: { client: {}, ssr: {} } });
}

const APP = {};
const EXISTING_WORKER = { cloudflare: { main: 'worker.ts' } };
const NODE = { target: 'node' };
const ASTRO = { dependencies: { astro: '*' } };

describe('voidPlugin() inside VitePress', () => {
  it.each([
    ['a Void app', APP, {}],
    ['an existing Worker', EXISTING_WORKER, {}],
    ['a framework that Void builds', APP, { vinext: '^0.0.5', react: '^19.0.0' }],
  ])('stops the build and the dev server for %s', async (_, config, dependencies) => {
    await expect(resolveInVitePress('build', config, { dependencies })).rejects.toThrow(MESSAGE);
    await expect(resolveInVitePress('serve', config, { dependencies })).rejects.toThrow(MESSAGE);
  });

  it.each([
    ['a Void app', APP],
    ['an existing Worker', EXISTING_WORKER],
  ])("lets VitePress 2's MPA mode build for %s", async (_, config) => {
    await expect(resolveInVitePress('build', config, { ssr: true })).resolves.toBeDefined();
    await expect(checkInVitePress1('build', config, { ssr: true })).rejects.toThrow(MESSAGE);
  });

  it('stops only the build for an app with a Node target', async () => {
    await expect(resolveInVitePress('build', NODE)).rejects.toThrow(MESSAGE);
    await expect(resolveInVitePress('build', NODE, { ssr: true })).rejects.toThrow(MESSAGE);
    await expect(resolveInVitePress('serve', NODE)).resolves.toBeDefined();
  });

  it.each(['@sveltejs/kit', 'nuxt', '@analogjs/platform', 'astro'])(
    'stops nothing for %s, which has its own adapter',
    async (framework) => {
      const site = { dependencies: { [framework]: '*' } };
      await expect(resolveInVitePress('build', APP, site)).resolves.toBeDefined();
      await expect(resolveInVitePress('serve', APP, site)).resolves.toBeDefined();
    },
  );

  it("stops VitePress 1, except for a framework's build", async () => {
    await expect(checkInVitePress1('build', NODE)).rejects.toThrow(MESSAGE);
    await expect(checkInVitePress1('serve', NODE)).rejects.toThrow(MESSAGE);
    await expect(checkInVitePress1('build', APP, ASTRO)).resolves.toBeUndefined();
    await expect(checkInVitePress1('serve', APP, ASTRO)).rejects.toThrow(MESSAGE);
  });

  it.each([
    ['an app with a Node target', NODE, {}],
    ['a framework with its own adapter', APP, ASTRO],
  ])(
    "keeps the site's public files for %s when publicDir is VitePress's output",
    async (_, config, framework) => {
      const publicDir = async (site: Site) => {
        const resolved = await resolveInVitePress('serve', config, { ...framework, ...site });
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
