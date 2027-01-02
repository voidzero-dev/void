import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, matchesGlob, relative } from 'pathslash';
import type { Plugin } from 'vite';
import { isPathInside } from './path-inside.ts';
import { cloudflare } from './plugin-cloudflare.ts';
import type { WorkerConfig } from './plugin-cloudflare.ts';
import { DEFAULT_WORKER_ENVIRONMENT_NAME } from './plugin-worker-environment.ts';
import { workerModuleEmitter } from './plugin-worker-module-emitter.ts';

// Void's own built files are always code. A rule of the app such as `**/*.mjs` matches them too.
const voidDist = join(fileURLToPath(import.meta.resolve('#self/_env')), '../../..');

export function cloudflareWithModuleRules(
  root: string,
  options: Parameters<typeof cloudflare>[0],
): Array<Plugin> {
  let rules: WorkerConfig['rules'] = [];
  const modules = new Map<string, 'text' | 'data'>();
  const emitter = workerModuleEmitter((name) =>
    modules.set(name, name.endsWith('.txt') ? 'text' : 'data'),
  );
  return [
    {
      name: 'void:worker-modules',
      // The Worker render hook and the builder's manifest hook need the same emitted files.
      sharedDuringBuild: true,
      enforce: 'pre',
      applyToEnvironment: (environment) => environment.name === DEFAULT_WORKER_ENVIRONMENT_NAME,
      buildStart() {
        modules.clear();
        emitter.buildStart();
      },
      renderChunk: emitter.renderChunk,
      async resolveId(source, importer) {
        if (!rules?.length || !importer || source.includes('?') || source.startsWith('\0')) {
          return;
        }
        const result = await this.resolve(source, importer, { skipSelf: true });
        if (
          !result ||
          result.external ||
          result.id.includes('?') ||
          isPathInside(voidDist, result.id)
        ) {
          return;
        }
        const path = relative(root, result.id);
        const rule = rules.find((r) => r.globs.some((glob) => matchesGlob(path, glob)));
        if (rule) {
          // Keep the source extension out of the upload. A Text rule may match JS.
          if (this.environment.config.command === 'build') {
            this.addWatchFile(result.id);
            return emitter.external(result.id, rule.type === 'Text' ? '.txt' : '.bin');
          }
          return result.id + (rule.type === 'Text' ? '?raw' : '?void-data');
        }
      },
      load(id) {
        if (!id.endsWith('?void-data')) {
          return;
        }
        const file = id.slice(0, -'?void-data'.length);
        this.addWatchFile(file);
        return `export default Uint8Array.from(atob("${readFileSync(file, 'base64')}"), c => c.charCodeAt(0)).buffer;`;
      },
    },
    ...cloudflare({
      ...options,
      workerEntry: { modules },
      config(resolved) {
        // Prebuilt Workers must resolve module rules before upload.
        if (resolved.rules?.every((rule) => rule.type === 'Text' || rule.type === 'Data')) {
          rules = resolved.rules;
          delete resolved.rules;
        }
        return options.config(resolved);
      },
    }),
  ];
}
