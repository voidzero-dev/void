import { isRecord } from '@void/deploy-core';

/**
 * The entries of a list of bindings in a Cloudflare config. An entry without a name stops the
 * deploy, because skipping it would leave the app's binding undefined in production.
 */
export function configuredBindingEntries(
  config: Readonly<Record<string, unknown>>,
  key: string,
): ReadonlyArray<Record<string, unknown> & { binding: string }> {
  const entries: unknown = config[key] ?? [];
  if (!Array.isArray(entries)) {
    throw new Error(`deploy: cloudflare.${key} in void.config.ts must be an array.`);
  }
  return entries.map((entry: unknown, position) => {
    if (!isRecord(entry) || typeof entry.binding !== 'string' || !entry.binding) {
      throw new Error(
        `deploy: In cloudflare.${key} in void.config.ts, entry ${position + 1} needs a \`binding\`, the name your code reads it by.`,
      );
    }
    return { ...entry, binding: entry.binding };
  });
}
