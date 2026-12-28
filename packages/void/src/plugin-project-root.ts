import type { Plugin, PluginOption } from 'vite';
import { PROJECT_ROOT_API } from './pages/adapter-plugins.ts';
import { isPathInside, realPathThroughMissing } from './path-inside.ts';
import { isVitestServer } from './plugin-dev-config.ts';
import { detectFramework } from './plugin-inference.ts';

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
 * Vite's own root has to be the same folder. Frameworks with a build of their own can set it to a
 * folder inside the app, such as the `app/` folder of Nuxt.
 */
export function projectRootPlugin(root: string): Plugin {
  const frameworkClass = detectFramework(root)?.class;
  const frameworkOwnsBuild = frameworkClass === 'b' || frameworkClass === 'c';
  const isAllowed = (viteRoot: string) =>
    frameworkOwnsBuild ? isPathInside(root, viteRoot) : viteRoot === root;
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
        // Leave another root as it is: Vitest resolves a relative one from the project's folder
        // after this hook, and any other fails below.
        const viteRoot = realPathThroughMissing(config.root ?? root);
        return isAllowed(viteRoot) ? { root: viteRoot } : undefined;
      },
    },
    configResolved(config) {
      if (!isAllowed(realPathThroughMissing(config.root))) {
        throw new Error(
          `voidPlugin: "root" is ${root}, but Vite's root is ${config.root}. ` +
            (isVitestServer(config)
              ? "Set the `root` of this test project to the app's folder. In `test.projects`, `root` goes beside `extends`."
              : "Pass the app's folder to the command, or set an absolute `root` in the Vite config."),
        );
      }
    },
  };
}
