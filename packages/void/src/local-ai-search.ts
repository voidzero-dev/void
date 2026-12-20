import { fileURLToPath } from 'node:url';
import type { CloudflareConfig } from '@cloudflare/vite-plugin';

type NativeWorker = CloudflareConfig['worker'];

const LOCAL_AI_SEARCH_WORKER = 'void-local-ai-search';

type LocalAiSearchWorker = Readonly<{
  name: string;
  compatibilityDate: string;
  env: { STORE: { type: 'durable-object'; worker: string; exportName: string } };
  exports: { LocalAiSearchStore: { type: 'durable-object'; storage: 'sqlite' } };
}>;

/** The local index's Worker, without its code. */
export const localAiSearchWorker: LocalAiSearchWorker = {
  name: LOCAL_AI_SEARCH_WORKER,
  compatibilityDate: '2026-04-01',
  env: {
    STORE: {
      type: 'durable-object',
      worker: LOCAL_AI_SEARCH_WORKER,
      exportName: 'LocalAiSearchStore',
    },
  },
  exports: { LocalAiSearchStore: { type: 'durable-object', storage: 'sqlite' } },
};

/** The built Worker that runs the local AI Search index. */
export function localAiSearchEntry(): string {
  return fileURLToPath(import.meta.resolve('#self/ai-search-local'));
}

/**
 * Point AI Search namespace bindings at the local index. Cloudflare's own dev tools always connect
 * this binding to the account, and don't start without a login. A binding with `remote: true` keeps
 * doing that. Returns whether the app needs the local index's Worker.
 */
export function bindLocalAiSearch(env: NonNullable<NativeWorker['env']>): boolean {
  let used = false;
  for (const [name, binding] of Object.entries(env)) {
    if (binding.type === 'ai-search-namespace' && !binding.dev?.remote) {
      env[name] = {
        type: 'worker',
        worker: LOCAL_AI_SEARCH_WORKER,
        exportName: 'LocalAiSearch',
        props: { namespace: binding.namespace },
      };
      used = true;
    }
  }
  return used;
}
