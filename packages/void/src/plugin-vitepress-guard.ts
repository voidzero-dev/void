import { resolve } from 'pathslash';
import type { ConfigEnv, Plugin, ResolvedConfig, UserConfig } from 'vite';

const VITEPRESS_ERROR =
  "config: voidPlugin() can't run inside VitePress. Keep it in the root vite.config.ts, and stop " +
  'VitePress from loading that file: set `vite: { configFile: false }` in your VitePress config. ' +
  'See https://void.cloud/guide/app-types#adding-a-backend-to-a-static-site';

/** Inside VitePress, the Vite config also carries the site's config. */
type MaybeVitePress<Config> = Config & { vitepress?: { srcDir: string; outDir: string } };

/**
 * VitePress loads the Vite config beside its pages into its own dev server and build. Where Void's
 * plugins break those, this stops VitePress and names the setting that leaves the config to Void.
 * Where they don't, it only corrects the guide's `publicDir`.
 *
 * `broken` lists the commands that the plugins beside this one break. Those that build a Worker break
 * both: VitePress 1 stops with a TypeError, and VitePress 2 serves the Worker instead of the pages
 * and builds pages without their CSS and JavaScript. Those for a Node target break only the build,
 * and the few for a framework with its own adapter break neither.
 */
export function vitePressGuardPlugin(...broken: Array<ConfigEnv['command']>): Plugin {
  return {
    name: 'void:vitepress-guard',
    enforce: 'pre',
    config: {
      // After VitePress's own hook, which adds `vitepress` and the site's Vite options.
      order: 'post',
      handler({ publicDir, vitepress }: MaybeVitePress<UserConfig>) {
        // The guide sets `publicDir` to VitePress's output for Void's build. In VitePress, that would
        // leave out the site's `public/` files and serve pages from the last build.
        if (
          vitepress &&
          publicDir &&
          resolve(vitepress.srcDir, publicDir) === resolve(vitepress.outDir)
        ) {
          return { publicDir: 'public' };
        }
      },
    },
    configResolved: {
      order: 'pre',
      handler({ command, environments, vitepress }: MaybeVitePress<ResolvedConfig>) {
        if (
          vitepress &&
          (broken.includes(command) ||
            // VitePress 1 runs Vite 5, whose dev server has no client environment for Void's plugins.
            (command === 'serve' && !environments?.client))
        ) {
          throw new Error(VITEPRESS_ERROR);
        }
      },
    },
  };
}
