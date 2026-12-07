import { existsSync } from 'node:fs';
import { join } from 'pathslash';

// Match Vite's config resolution order when a project contains multiple configs.
export const VITE_CONFIG_FILES: ReadonlyArray<string> = [
  'js',
  'mjs',
  'ts',
  'cjs',
  'mts',
  'cts',
].map((ext) => `vite.config.${ext}`);

export function findViteConfig(root: string): string | undefined {
  return VITE_CONFIG_FILES.map((file) => join(root, file)).find(existsSync);
}
