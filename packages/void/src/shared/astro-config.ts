import { existsSync } from 'node:fs';
import { join } from 'pathslash';

// Match Astro's config resolution order when a project contains multiple configs.
export const ASTRO_CONFIG_FILES: ReadonlyArray<string> = ['mjs', 'js', 'ts', 'mts'].map(
  (ext) => `astro.config.${ext}`,
);

export function findAstroConfig(root: string): string | undefined {
  return ASTRO_CONFIG_FILES.map((file) => join(root, file)).find(existsSync);
}
