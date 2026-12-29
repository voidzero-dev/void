import { importCloudflareTypesRule } from './rules/import-cloudflare-types.ts';
import { noSharedRequestStateRule } from './rules/no-shared-request-state.ts';

export type VoidLintPlugin = {
  meta: { name: string };
  rules: Record<string, object>;
};

export type VoidLintPreset = {
  jsPlugins: Array<{ name: string; specifier: string }>;
  rules: Record<string, 'error' | 'warn'>;
};

/** Void's rules for oxlint. Apps turn them on with `voidLint`. */
const voidLintPlugin: VoidLintPlugin = {
  meta: { name: 'void' },
  rules: {
    'import-cloudflare-types': importCloudflareTypesRule,
    'no-shared-request-state': noSharedRequestStateRule,
  },
};

/**
 * Void's lint rules with their levels, for `extends` in the lint config. An app gets the rules that its
 * installed Void has, so a rule can be added or removed without a change to the app.
 */
export const voidLint: VoidLintPreset = {
  // This file is the plugin. A package name would be looked up from the config that extends this one.
  jsPlugins: [{ name: 'void', specifier: import.meta.url }],
  rules: {
    'void/import-cloudflare-types': 'error',
    'void/no-shared-request-state': 'warn',
  },
};

export default voidLintPlugin;
