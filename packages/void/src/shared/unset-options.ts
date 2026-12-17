/**
 * The options without the keys set to `undefined`. Void treats an option set to `undefined` the
 * same as one left out, so apps compiled with `exactOptionalPropertyTypes` can pass a value that
 * may be missing. Spread the result over defaults and an `undefined` option keeps its default.
 * Only the top level: a nested value, such as a form's data, is the app's own and stays as it is.
 */
export function withoutUnsetOptions<Options extends object>(options: Options): Options {
  return Object.fromEntries(
    Object.entries(options).filter(([, value]) => value !== undefined),
  ) as Options;
}

/**
 * A loaded `void.config.ts` without the keys set to `undefined`, through every plain object, so
 * validation and defaults see such a key as missing. Arrays and class instances stay as they are.
 */
export function withoutUnsetConfigKeys<Config>(config: Config): Config {
  if (!isPlainObject(config)) {
    return config;
  }
  return Object.fromEntries(
    Object.entries(withoutUnsetOptions(config)).map(([key, entry]) => [
      key,
      withoutUnsetConfigKeys(entry),
    ]),
  ) as Config;
}

function isPlainObject<Value>(value: Value): value is Value & Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}
