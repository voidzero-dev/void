import { resolve } from 'pathslash';
import type { Plugin, ResolvedConfig, UserConfig } from 'vite';

const VITEPRESS_ERROR =
  "config: voidPlugin() can't run inside VitePress. Keep it in the root vite.config.ts, and stop " +
  'VitePress from loading that file: set `vite: { configFile: false }` in your VitePress config. ' +
  'See https://void.cloud/guide/app-types#adding-a-backend-to-a-static-site';

/** Inside VitePress, the Vite config also carries the site's config. */
type MaybeVitePress<Config> = Config & {
  vitepress?: { srcDir: string; outDir: string; tempDir: string };
};

/**
 * VitePress loads the Vite config beside its pages into its own dev server and build. Where Void's
 * plugins break those, this stops VitePress and names the setting that leaves the config to Void.
 * Where they don't, it only corrects the guide's `publicDir`.
 *
 * `kind` is what the plugins beside this one do: build and serve a Worker, build a server for Node,
 * Bun or Deno, or support a framework that has its own adapter.
 */
export function vitePressGuardPlugin(kind: 'worker' | 'node' | 'framework'): Plugin {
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
      handler({ build, command, environments, vitepress }: MaybeVitePress<ResolvedConfig>) {
        if (!vitepress) {
          return;
        }
        // VitePress 1 runs Vite 5, which doesn't set up the environments that Void's plugins need.
        const hasEnvironments = environments?.client?.consumer !== undefined;
        let works: boolean;
        if (command === 'serve') {
          // A Worker would answer every request in place of the pages.
          works = hasEnvironments && kind !== 'worker';
        } else {
          // VitePress puts its pages together from the files in these two folders, so a build that
          // Void's plugins send elsewhere breaks the site. MPA mode has only the server build, and a
          // Void app leaves that one alone.
          works =
            kind === 'framework' ||
            (hasEnvironments &&
              [vitepress.outDir, vitepress.tempDir].includes(
                environments[build.ssr ? 'ssr' : 'client'].build.outDir,
              ));
        }
        if (!works) {
          throw new Error(VITEPRESS_ERROR);
        }
      },
    },
  };
}
