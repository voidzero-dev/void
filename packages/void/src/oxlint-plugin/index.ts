import { importCloudflareTypesRule } from './rules/import-cloudflare-types.ts';

export type VoidLintPlugin = {
  meta: { name: string };
  rules: Record<string, object>;
};

/** Void's rules for oxlint, which apps load with `jsPlugins: ['void/oxlint-plugin']`. */
const voidLintPlugin: VoidLintPlugin = {
  meta: { name: 'void' },
  rules: {
    'import-cloudflare-types': importCloudflareTypesRule,
  },
};

export default voidLintPlugin;
