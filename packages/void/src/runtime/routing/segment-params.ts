import type { Context } from 'hono';
import { matchedRoutes } from 'hono/route';

/** Fixed text around a param, by param name, for each registered Hono path that has any. */
export type SegmentParams = Record<string, Record<string, [prefix: string, suffix: string]>>;

function strip(value: string, [prefix, suffix]: [string, string]): string {
  return value.startsWith(prefix) &&
    value.endsWith(suffix) &&
    value.length > prefix.length + suffix.length
    ? value.slice(prefix.length, value.length - suffix.length)
    : value;
}

/**
 * Hono captures a whole segment, so the route for `~[username]` reads `~ada` from `/~ada`.
 * Remove the fixed text before middleware, validators and handlers read the param. Each
 * route keeps its own params: the lookup follows the route Hono is currently running.
 */
export function stripSegmentParams(c: Context, segmentParams: SegmentParams): void {
  const param = c.req.param.bind(c.req) as {
    (key: string): string | undefined;
    (): Record<string, string>;
  };
  const affixesOf = () => {
    const path = matchedRoutes(c)[c.req.routeIndex]?.path;
    return path === undefined ? undefined : segmentParams[path];
  };
  c.req.param = ((key?: string) => {
    const affixes = affixesOf();
    if (key !== undefined) {
      const value = param(key);
      const affix = affixes && Object.hasOwn(affixes, key) ? affixes[key] : undefined;
      return affix && value !== undefined ? strip(value, affix) : value;
    }
    const values = param();
    if (affixes) {
      for (const [name, affix] of Object.entries(affixes)) {
        if (typeof values[name] === 'string') {
          values[name] = strip(values[name], affix);
        }
      }
    }
    return values;
  }) as typeof c.req.param;
}
