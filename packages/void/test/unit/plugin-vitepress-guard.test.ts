import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { toSlash } from 'pathslash';
import { resolveConfig } from 'vite';
import type { ResolvedConfig } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { voidPlugin } from '../../src/index.ts';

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
  files?: Record<string, string>;
  /** Set in the Vite config that VitePress loads. */
  publicDir?: string | false;
  /** Set in the VitePress config, as `srcDir`, `outDir` and `vite.publicDir`. */
  srcDir?: string;
  outDir?: string;
  sitePublicDir?: string;
  /** Where the VitePress config sends the files of this build, through `vite.environments`. */
  folder?: string;
  /** The same through `output.dir`, which Vite prefers. */
  bundleDir?: string;
  /** Whether these folders and `publicDir` are absolute, and lead through a link to the project. */
  absolute?: boolean;
  /** Whether this is the build of the server files, the only one in MPA mode. */
  ssr?: boolean;
  /** Whether VitePress runs in the project through that link. */
  linked?: boolean;
};

/** Resolves a project's Vite config as VitePress 2 does: its plugin adds the site's config. */
async function resolveInVitePress(
  command: 'build' | 'serve',
  config: Record<string, unknown>,
  site: Site = {},
): Promise<ResolvedConfig> {
  const { dependencies = {}, publicDir, sitePublicDir, folder, bundleDir } = site;
  const { absolute, ssr = false } = site;
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'void-vitepress-guard-')));
  roots.push(temp);
  const project = join(temp, 'project');
  const files = {
    'package.json': JSON.stringify({ type: 'module', dependencies }),
    'void.json': JSON.stringify({ worker: { compatibility_date: '2026-02-24' }, ...config }),
    'worker.ts': 'export default { fetch: () => new Response() };',
    ...(!config.cloudflare && { 'routes/api/hello.ts': 'export const GET = () => ({});' }),
    ...site.files,
  };
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(project, name)), { recursive: true });
    await writeFile(join(project, name), content);
  }
  const link = join(temp, 'link');
  await symlink(project, link, 'junction');
  const root = site.linked ? link : project;
  const path = (value?: string) => (absolute && value ? join(link, value) : value);
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  const build = {
    outDir: path(folder),
    rolldownOptions: { output: { dir: path(bundleDir) } },
  };
  const vite = {
    publicDir: sitePublicDir,
    environments: { [ssr ? 'ssr' : 'client']: { build } },
  };
  const vitepress = { outDir: join(root, site.outDir ?? '.vitepress/dist') };
  return resolveConfig(
    {
      root: join(root, site.srcDir ?? '.'),
      configFile: false,
      logLevel: 'silent',
      publicDir: publicDir && path(publicDir),
      ...(command === 'build' && {
        build: { ssr, outDir: ssr ? join(root, '.vitepress/.temp') : vitepress.outDir },
      }),
      plugins: [voidPlugin(), { name: 'vitepress', config: () => ({ vitepress, ...vite }) }],
    },
    command,
  );
}

/**
 * Runs the check with the `environments` of an older Vite. The Vite 5 of VitePress 1 leaves them as
 * the plugins wrote them.
 */
function checkInOlderVite(resolved: ResolvedConfig, environments?: object): void {
  const guard = resolved.plugins.find(({ name }) => name === 'void:vitepress-guard')!;
  const { handler } = guard.configResolved as { handler: (config: unknown) => void };
  handler({ ...resolved, environments });
}

const APP = {};
const EXISTING_WORKER = { cloudflare: { main: 'worker.ts' } };
const NODE = { target: 'node' };
const VINEXT = { dependencies: { vinext: '^0.0.5', react: '^19.0.0' } };
const SSR_ENTRIES = {
  files: {
    'src/main.ssr.ts': 'export const render = () => new Response();',
    'src/main.client.ts': 'export {};',
  },
};
const ASTRO = { dependencies: { astro: '*' } };
const WORKER_ASSETS = '.cloudflare/output/v1/workers/default/assets';

describe('voidPlugin() inside VitePress', () => {
  it.each([
    ['a Void app', APP, {}],
    ['an existing Worker', EXISTING_WORKER, {}],
    ['a framework that Void builds', APP, VINEXT],
    ['an app with SSR entries of its own', APP, SSR_ENTRIES],
  ])('stops the build and the dev server for %s', async (_, config, project) => {
    await expect(resolveInVitePress('build', config, project)).rejects.toThrow(MESSAGE);
    await expect(resolveInVitePress('serve', config, project)).rejects.toThrow(MESSAGE);
  });

  describe.each([
    ['a Void app', APP],
    ['an existing Worker', EXISTING_WORKER],
  ])('in the build of %s', (_, config) => {
    // Void copies the client files to the folder that the config names.
    it.each<[string, Site]>([
      ['its output folder', { folder: './.vitepress/dist/' }],
      ['a custom output folder', { folder: 'site', outDir: 'site' }],
      ['the output folder beside `srcDir`', { folder: '.vitepress/dist', srcDir: 'src' }],
      ['the output folder behind a link', { folder: '.vitepress/dist', linked: true }],
      ['its output folder through `output.dir`', { bundleDir: './.vitepress/dist/' }],
      // Rolldown reads this path from the project too.
      ['that folder beside `srcDir`', { bundleDir: '.vitepress/dist', srcDir: 'src' }],
      ['the Worker, for Void to copy', { bundleDir: WORKER_ASSETS, folder: '.vitepress/dist' }],
    ])('stops nothing when the site sends its client files to %s', async (__, site) => {
      for (const absolute of [false, true]) {
        const resolved = await resolveInVitePress('build', config, { ...site, absolute });
        expect(() => checkInOlderVite(resolved)).toThrow(MESSAGE);
      }
    });

    it.each<[string, Site]>([
      ['another folder', { folder: 'dist/client' }],
      // Void reads the path from the project, not from `srcDir`.
      ['a path from `srcDir`', { folder: '../.vitepress/dist', srcDir: 'src' }],
      ['another folder through `output.dir`', { bundleDir: 'dist', folder: '.vitepress/dist' }],
    ])('stops it when they go to %s', async (__, site) => {
      await expect(resolveInVitePress('build', config, site)).rejects.toThrow(MESSAGE);
    });

    it("stops nothing in VitePress 2's MPA mode, which builds only the server files", async () => {
      for (const site of [{ ssr: true }, { ssr: true, folder: '.vitepress/.temp' }]) {
        const resolved = await resolveInVitePress('build', config, site);
        expect(() => checkInOlderVite(resolved)).toThrow(MESSAGE);
      }
    });
  });

  it('ignores `rolldownOptions` like the Vite 7 of older VitePress 2 versions', async () => {
    const resolved = await resolveInVitePress('build', APP, { folder: '.vitepress/dist' });
    const { client } = resolved.environments;
    const ignored = { rolldownOptions: { output: { dir: 'dist' } }, rollupOptions: {} };
    const environments = { client: { ...client, build: { ...client.build, ...ignored } } };
    expect(() => checkInOlderVite(resolved, environments)).not.toThrow();
  });

  // These build entries of their own in place of the pages, wherever the files go.
  it.each([
    ['an app with a Node target', NODE, {}],
    ['a framework that Void builds', APP, VINEXT],
    ['an app with SSR entries of its own', APP, SSR_ENTRIES],
  ])('stops every build for %s', async (_, config, project) => {
    for (const site of [{ folder: '.vitepress/dist' }, { ssr: true, folder: '.vitepress/.temp' }]) {
      const build = resolveInVitePress('build', config, { ...project, ...site });
      await expect(build).rejects.toThrow(MESSAGE);
    }
  });

  it('leaves the dev server alone for an app with a Node target', async () => {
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
    const node = await resolveInVitePress('serve', NODE);
    const build = await resolveInVitePress('build', APP, ASTRO);
    const dev = await resolveInVitePress('serve', APP, ASTRO);
    for (const environments of [undefined, { client: {}, ssr: {} }]) {
      expect(() => checkInOlderVite(node, environments)).toThrow(MESSAGE);
      expect(() => checkInOlderVite(build, environments)).not.toThrow();
      expect(() => checkInOlderVite(dev, environments)).toThrow(MESSAGE);
    }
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
      expect(await publicDir({ publicDir: '.vitepress/dist', absolute: true })).toBe('public');
      // The VitePress config has the last word.
      expect(await publicDir({ publicDir: '.vitepress/dist', sitePublicDir: 'static' })).toBe(
        'static',
      );
      // VitePress looks for this folder in `srcDir`, and writes to the one in the project.
      expect(await publicDir({ publicDir: 'static', srcDir: 'src', outDir: 'static' })).toBe(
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
