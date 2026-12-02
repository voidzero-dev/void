import type { Plugin } from 'vite';
import { DEFAULT_WORKER_ENVIRONMENT_NAME } from './plugin-worker-environment.ts';

type OutputLike = { minify?: unknown; keepNames?: unknown; comments?: unknown } | undefined;
type Environment = {
  name: string;
  config: { build: { minify: unknown; rolldownOptions?: { output?: unknown } } };
};

const KEEP_NAMES = { function: true, class: true };

const rawOutputs = (environment: Environment): Array<OutputLike> =>
  [environment.config.build.rolldownOptions?.output].flat() as Array<OutputLike>;

/**
 * Minifies the native Worker (`void_worker`) of an app without a meta framework when the app
 * and its Vite plugins leave minification unset. Function and class names are kept, and
 * comments are removed as `build.minify: true` would remove them.
 *
 * Vite resolves an unset `build.minify` of a server environment to `false`, the same value as
 * an explicit `false`, so "unset" is read before resolution, in a `post` hook of an
 * `enforce: 'post'` plugin. Nothing is set in the config. The defaults go on the output
 * options last, and only while they still hold what Vite made of an unset minifier: its
 * `dce-only` minifier, and the same `comments` object (a hook that sets comments returns a new
 * one). So a hook that sets `build.minify`, `output.minify`, or `minify`/`comments` in
 * `outputOptions` gets exactly that. A plugin listed after Void that sets one of them in an
 * `enforce: 'post'` hook of the same order is the one case this can't see.
 */
export function workerMinifyPlugin(enabled: boolean): Array<Plugin> {
  let unset = false;
  let viteComments: unknown;
  const applies = (environment: Environment, output: { minify?: unknown }): boolean => {
    const raw = rawOutputs(environment);
    return (
      unset &&
      environment.name === DEFAULT_WORKER_ENVIRONMENT_NAME &&
      // A later config hook set a minifier, or several outputs leave it to the app.
      environment.config.build.minify === false &&
      raw.length === 1 &&
      raw[0]?.minify === undefined &&
      output.minify === 'dce-only'
    );
  };
  return [
    {
      name: 'void:worker-minify-detect',
      apply: 'build',
      outputOptions: {
        order: 'pre',
        handler(output) {
          viteComments = applies(this.environment, output) ? output.comments : undefined;
        },
      },
    },
    {
      name: 'void:worker-minify',
      enforce: 'post',
      apply: 'build',
      configEnvironment: {
        order: 'post',
        handler(name, { build }) {
          if (!enabled || name !== DEFAULT_WORKER_ENVIRONMENT_NAME) {
            return;
          }
          const outputs: Array<OutputLike> = [
            build?.rolldownOptions?.output,
            build?.rollupOptions?.output,
          ].flat();
          unset =
            build?.minify === undefined && !outputs.some((output) => output?.minify !== undefined);
        },
      },
      outputOptions: {
        order: 'post',
        handler(output) {
          if (!applies(this.environment, output)) {
            return;
          }
          const set = rawOutputs(this.environment)[0]?.comments;
          const own = typeof set === 'object' && set !== null ? set : {};
          const sameComments =
            typeof output.comments === 'object' && output.comments === viteComments;
          return {
            ...output,
            minify:
              output.keepNames === undefined
                ? { compress: { keepNames: KEEP_NAMES }, mangle: { keepNames: KEEP_NAMES } }
                : true,
            ...(sameComments && {
              comments: { annotation: false, jsdoc: false, legal: false, ...own },
            }),
          };
        },
      },
    },
  ];
}
