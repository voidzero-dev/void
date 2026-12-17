import { isPlainObject } from './plain-object.ts';

/**
 * The options without the keys set to `undefined`. Void treats an option set to `undefined` the
 * same as one left out, so apps compiled with `exactOptionalPropertyTypes` can pass a value that
 * may be missing. Spread the result over defaults and an `undefined` option keeps its default.
 * Only the top level: a nested value, such as a form's data, is the app's own and stays as it is.
 */
export function withoutUnsetOptions<Settings extends object>(settings: Settings): Settings {
  return Object.fromEntries(
    Object.entries(settings).filter(([, value]) => value !== undefined),
  ) as Settings;
}

/**
 * A loaded `void.config.ts` without the keys set to `undefined`, so validation and defaults see
 * such a key as missing. It goes through plain objects and the elements of arrays, such as each
 * entry of `cloudflare.d1_databases`. Array elements keep their places, even an `undefined` one,
 * and class instances stay as they are.
 */
export function withoutUnsetConfigKeys<LoadedConfig>(config: LoadedConfig): LoadedConfig {
  if (Array.isArray(config)) {
    return config.map((element: unknown) => withoutUnsetConfigKeys(element)) as LoadedConfig;
  }
  if (!isPlainObject(config)) {
    return config;
  }
  const set: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    if (value !== undefined) {
      set[key] = withoutUnsetConfigKeys(value);
    }
  }
  return set as LoadedConfig;
}
