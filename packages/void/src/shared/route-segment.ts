/**
 * One segment of a route pattern:
 * - `static`: matches as written.
 * - `mixed`: fixed text around one parameter, such as `~[username]` or `[id].json`.
 *   The parameter matches one or more characters other than `/`.
 * - `param`: one whole URL segment, written `:name` or `[name]`.
 * - `rest`: the rest of the path, written `*`, `:name{.+}`, `[...]` or `[...name]`.
 */
export type RouteSegment =
  | { kind: 'static' }
  | { kind: 'mixed'; prefix: string; name: string; suffix: string }
  | { kind: 'param'; name: string }
  | { kind: 'rest'; name: string | undefined };

/** Fixed text, one `[name]`, fixed text. The name is checked separately. */
const MIXED_SEGMENT = /^([^[\]/]*)\[([^[\]/]*)\]([^[\]/]*)$/;

/**
 * Classify one segment of a route pattern. Patterns from route files keep whole-segment
 * parameters in Hono's `:name` syntax and write a parameter next to fixed text in
 * brackets, since Hono only reads `:` at the start of a segment.
 */
export function parseRouteSegment(segment: string): RouteSegment {
  if (segment === '*') {
    return { kind: 'rest', name: undefined };
  }
  if (segment.length >= 2 && segment[0] === ':') {
    const restName = segment.endsWith('{.+}') ? segment.slice(1, -4) : '';
    if (restName && !restName.includes('{') && !restName.includes('}')) {
      return { kind: 'rest', name: restName };
    }
    const brace = segment.indexOf('{');
    return { kind: 'param', name: segment.slice(1, brace === -1 ? undefined : brace) };
  }
  const mixed = MIXED_SEGMENT.exec(segment);
  if (!mixed) {
    return { kind: 'static' };
  }
  const [, prefix, name, suffix] = mixed;
  if (name.startsWith('...')) {
    return prefix || suffix
      ? { kind: 'static' }
      : { kind: 'rest', name: name.slice(3) || undefined };
  }
  if (!name) {
    return { kind: 'static' };
  }
  return prefix || suffix ? { kind: 'mixed', prefix, name, suffix } : { kind: 'param', name };
}

/** Present bracket parameters without changing the router's compiled patterns. */
export function publicRoutePattern(pattern: string): string {
  return pattern
    .split('/')
    .map((segment) => {
      if (segment === '*') {
        return '[...]';
      }
      const param = segment.match(/^:([^/{}]+)(\{\.\+\})?$/);
      return param ? `[${param[2] ? '...' : ''}${param[1]}]` : segment;
    })
    .join('/');
}
