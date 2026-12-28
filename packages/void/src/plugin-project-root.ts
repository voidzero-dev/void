import type { Plugin, PluginOption } from 'vite';
import { PROJECT_ROOT_API } from './pages/adapter-plugins.ts';
import { isPathInside, realPathThroughMissing } from './path-inside.ts';

type AdapterPlugin = Plugin<{ [PROJECT_ROOT_API]?: (root: string) => void } | undefined>;

/** The plugins in a Vite config, which can be nested, promised or left out with `false`. */
async function flattenPlugins(option: PluginOption): Promise<Array<AdapterPlugin>> {
  const plugin = await option;
  if (Array.isArray(plugin)) {
    return (await Promise.all(plugin.map(flattenPlugins))).flat();
  }
  return plugin ? [plugin] : [];
}

/**
 * Makes Vite and the page adapter use the `root` of `voidPlugin()`, which is a real path.
 *
 * Vite's own root can be a folder inside it, such as the `app/` folder of Nuxt.
 */
export function projectRootPlugin(root: string): Plugin {
  return {
    name: 'void:project-root',
    enforce: 'pre',
    config: {
      order: 'pre',
      async handler(config) {
        for (const plugin of await flattenPlugins(config.plugins)) {
          plugin.api?.[PROJECT_ROOT_API]?.(root);
        }
        // Vite keeps the drive letter and, with `preserveSymlinks`, the links of its root as typed.
        // Leave a root outside the app as it is: Vitest resolves a relative one from the project's
        // folder after this hook, and any other fails below.
        const viteRoot = realPathThroughMissing(config.root ?? root);
        return isPathInside(root, viteRoot) ? { root: viteRoot } : undefined;
      },
    },
    configResolved(config) {
      if (!isPathInside(root, realPathThroughMissing(config.root))) {
        throw new Error(
          `voidPlugin: "root" is ${root}, but Vite's root is ${config.root}. ` +
            'Vite needs the same folder, or one inside it. Set it where Vite gets its root: ' +
            'the `root` of the Vite config, the folder in the command, or the `root` beside `extends` in `test.projects`.',
        );
      }
    },
  };
}
