import { isRecord } from '@void/deploy-core';

/**
 * The entries of a list of bindings in a Cloudflare config. An entry without a name stops the
 * deploy, because skipping it would leave the app's binding undefined in production. So does a
 * name listed twice, which Cloudflare refuses only once the deploy uploads the Worker.
 */
export function configuredBindingEntries(
  config: Readonly<Record<string, unknown>>,
  key: string,
): ReadonlyArray<Record<string, unknown> & { binding: string }> {
  const entries: unknown = config[key] ?? [];
  if (!Array.isArray(entries)) {
    throw new Error(`deploy: cloudflare.${key} in void.config.ts must be an array.`);
  }
  const names = new Set<string>();
  return entries.map((entry: unknown, position) => {
    if (!isRecord(entry) || typeof entry.binding !== 'string' || !entry.binding) {
      throw new Error(
        `deploy: In cloudflare.${key} in void.config.ts, entry ${position + 1} needs a \`binding\`, the name your code reads it by.`,
      );
    }
    if (names.has(entry.binding)) {
      throw new Error(
        `deploy: cloudflare.${key} in void.config.ts lists the binding "${entry.binding}" twice. Give each entry its own name.`,
      );
    }
    names.add(entry.binding);
    return { ...entry, binding: entry.binding };
  });
}
