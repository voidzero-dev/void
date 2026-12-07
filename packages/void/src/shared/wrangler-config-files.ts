export const WRANGLER_JSON_FILES: ReadonlyArray<string> = ['jsonc', 'json'].map(
  (ext) => `wrangler.${ext}`,
);
export const WRANGLER_CONFIG_FILES: ReadonlyArray<string> = [
  ...WRANGLER_JSON_FILES,
  'wrangler.toml',
];
