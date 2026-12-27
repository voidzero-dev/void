import { existsSync } from 'node:fs';
import { dirname, resolve } from 'pathslash';
import type { Plugin, ResolvedConfig, UserConfig } from 'vite';
import { realPathThroughMissing } from './path-inside.ts';
import type { OutputDirectoriesPlugin } from './plugin-cloudflare.ts';

const VITEPRESS_ERROR =
  "config: voidPlugin() can't run inside VitePress. Keep it in the root vite.config.ts, and stop " +
  'VitePress from loading that file: set `vite: { configFile: false }` in your VitePress config. ' +
  'See https://void.cloud/guide/app-types#adding-a-backend-to-a-static-site';

/** Inside VitePress, the Vite config also carries the site's config. */
type MaybeVitePress<Config> = Config & { vitepress?: { outDir: string } };

/** Whether the disk ignores the case of names. The closest folder that exists shows it. */
function ignoresCase(folder: string): boolean {
  if (!existsSync(folder)) {
    return ignoresCase(dirname(folder));
  }
  // One ASCII letter is enough. JavaScript and disks don't agree on all others, such as `ı`.
  const renamed = folder.replace(/[a-z](?=[^a-z]*$)/i, (letter) =>
    letter < 'a' ? letter.toLowerCase() : letter.toUpperCase(),
  );
  return realPathThroughMissing(renamed) === folder;
}

/** Whether two paths lead to the same folder, even before it exists. */
function isSameFolder(path: string, folder: string): boolean {
  const first = realPathThroughMissing(path);
  const second = realPathThroughMissing(folder);
  return (
    first === second ||
    (first.toLowerCase() === second.toLowerCase() && [first, second].every(ignoresCase))
  );
}

/** Whether VitePress finds the client files of a build beside Void's Worker plugins. */
function keepsClientFiles(
  { build, environments, plugins, root }: ResolvedConfig,
  siteDir: string,
): boolean {
  if (build.ssr) {
    // MPA mode builds only the server files.
    return true;
  }
  // Vite 7 ignores `rolldownOptions`. In Vite 8, both names give the same options.
  const { outDir, rollupOptions } = environments.client.build;
  // Those plugins point `outDir` at the Worker, and copy it to the folder that the config names.
  // Both paths start at the project, and not at VitePress's `srcDir`.
  const cloudflare = plugins.find(({ name }) => name === 'void:cloudflare-output-directories') as
    | OutputDirectoriesPlugin
    | undefined;
  const copyDir = cloudflare?.api?.outputDirectories.get('client') ?? outDir;
  return [rollupOptions.output].flat().some((output) => {
    // An `output.dir`, even an empty one, replaces `outDir`. Then there is nothing new to copy.
    // Rolldown reads it from its `cwd`, and Vite reads `outDir` from its root.
    const dir =
      typeof output?.dir === 'string'
        ? resolve(rollupOptions.cwd ?? '', output.dir)
        : resolve(root, outDir);
    return (
      isSameFolder(dir, siteDir) || (isSameFolder(dir, outDir) && isSameFolder(copyDir, siteDir))
    );
  });
}

/**
 * VitePress loads the Vite config beside its pages into its own dev server and build. Where Void's
 * plugins break those, this stops VitePress and names the setting that leaves the config to Void.
 * Where they don't, it only corrects the guide's `publicDir`.
 *
 * `kind` is what the plugins beside this one do:
 * - `worker`: build and serve a Worker.
 * - `ssr`: the same, for an app whose own entries replace those of the pages.
 * - `node`: build a server for Node, Bun or Deno.
 * - `framework`: support a framework that has its own adapter.
 */
export function vitePressGuardPlugin(kind: 'worker' | 'ssr' | 'node' | 'framework'): Plugin {
  return {
    name: 'void:vitepress-guard',
    enforce: 'pre',
    config: {
      // After VitePress's own hook, which adds `vitepress` and the site's Vite options.
      order: 'post',
      handler({ publicDir, root = '', vitepress }: MaybeVitePress<UserConfig>) {
        // The guide sets `publicDir` to VitePress's output for Void's build. In VitePress, that would
        // leave out the site's `public/` files and serve pages from the last build.
        if (vitepress && publicDir && isSameFolder(resolve(root, publicDir), vitepress.outDir)) {
          return { publicDir: 'public' };
        }
      },
    },
    configResolved: {
      order: 'pre',
      handler(config: MaybeVitePress<ResolvedConfig>) {
        const { command, environments, vitepress } = config;
        if (!vitepress) {
          return;
        }
        // VitePress 1 runs Vite 5, which doesn't set up the environments that Void's plugins need.
        const hasEnvironments = environments?.client?.consumer !== undefined;
        let works: boolean;
        if (command === 'serve') {
          // A Worker would answer requests for the pages.
          works = hasEnvironments && (kind === 'node' || kind === 'framework');
        } else {
          // `ssr` and `node` would build the app's entries in place of the pages.
          works =
            kind === 'framework' ||
            (kind === 'worker' && hasEnvironments && keepsClientFiles(config, vitepress.outDir));
        }
        if (!works) {
          throw new Error(VITEPRESS_ERROR);
        }
      },
    },
  };
}
