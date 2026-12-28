import type { Plugin } from 'vite';
import { CLIENT_STUBS } from './client-stubs.ts';

/** The entries that stop the client build. */
const CLIENT_BUILD_ERRORS = [
  'void/live',
  'void/apps',
  'void/durable',
  'void/workflows',
  'void/flags',
];

export function createClientStubsPlugin(): Plugin {
  const STUB_PREFIX = '\0void-client-stub:';
  const STUB_RESOLVE_FILTER = new RegExp(
    `^(${[...CLIENT_STUBS.keys(), ...CLIENT_BUILD_ERRORS]
      .join('|')
      .replaceAll('/', String.raw`\/`)})$`,
  );
  // Vite virtual module null-byte prefix
  const STUB_LOAD_FILTER = new RegExp(`^\\0void-client-stub:`);

  const clientStubsPlugin: Plugin = {
    name: 'void:client-stubs',
    enforce: 'pre',
    resolveId: {
      filter: { id: STUB_RESOLVE_FILTER },
      handler(id) {
        if (this.environment?.name === 'client') {
          if (CLIENT_BUILD_ERRORS.includes(id)) {
            this.error(
              id === 'void/live'
                ? 'void/live is server-only and cannot be imported by browser code. Import void/live/client instead.'
                : `${id} is server-only and cannot be imported by browser code.`,
            );
          }
          return STUB_PREFIX + id;
        }
      },
    },
    load: {
      filter: { id: STUB_LOAD_FILTER },
      handler(id) {
        return CLIENT_STUBS.get(id.slice(STUB_PREFIX.length)) ?? 'export default {};';
      },
    },
  };

  return clientStubsPlugin;
}
