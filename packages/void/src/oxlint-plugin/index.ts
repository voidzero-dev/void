import { importCloudflareTypesRule } from './rules/import-cloudflare-types.ts';
import { noInternalsRule } from './rules/no-internals.ts';
import { noServerImportInPageRule } from './rules/no-server-import-in-page.ts';
import { noSharedRequestStateRule } from './rules/no-shared-request-state.ts';

export type VoidLintPlugin = {
  meta: { name: string };
  rules: Record<string, object>;
};

/** Void's rules for oxlint, which apps load with `jsPlugins: ['void/oxlint-plugin']`. */
const voidLintPlugin: VoidLintPlugin = {
  meta: { name: 'void' },
  rules: {
    'import-cloudflare-types': importCloudflareTypesRule,
    'no-internals': noInternalsRule,
    'no-server-import-in-page': noServerImportInPageRule,
    'no-shared-request-state': noSharedRequestStateRule,
  },
};

export default voidLintPlugin;
