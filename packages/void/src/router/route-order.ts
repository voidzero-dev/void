import { parseRouteSegment } from '../shared/route-segment.ts';
import type { RouteSegment } from '../shared/route-segment.ts';

const SEGMENT_RANK: Record<RouteSegment['kind'], number> = {
  static: 0,
  mixed: 1,
  param: 2,
  rest: 3,
};

/** Fixed text around a param: more of it is more specific; the text keeps the order stable. */
function compareFixedText(
  a: Extract<RouteSegment, { kind: 'mixed' }>,
  b: Extract<RouteSegment, { kind: 'mixed' }>,
): number {
  return (
    b.prefix.length + b.suffix.length - (a.prefix.length + a.suffix.length) ||
    compareText(`${a.prefix}[]${a.suffix}`, `${b.prefix}[]${b.suffix}`)
  );
}

/**
 * Order routes so that, of any two that match the same URL, the more specific one comes first.
 * Hono and the Pages client matcher (`patternToRegex`) both use the first match.
 *
 * Catch-all routes come last and fully static routes first. Otherwise the first segment that
 * differs decides: static before fixed text around a param (`~[username]`) before `:param`
 * before catch-all. Of two segments with fixed text around a param, the one with more fixed
 * text comes first. Parameter names never decide, so `/:lang/about` ranks ahead of
 * `/:category/:item`. Two different static segments can't match the same URL, so their text
 * only keeps the order stable.
 */
export function compareRouteSpecificity(
  a: { pattern: string; catchAll: boolean },
  b: { pattern: string; catchAll: boolean },
): number {
  if (a.catchAll !== b.catchAll) {
    return a.catchAll ? 1 : -1;
  }
  const aSegments = a.pattern.split('/');
  const bSegments = b.pattern.split('/');
  const aParsed = aSegments.map(parseRouteSegment);
  const bParsed = bSegments.map(parseRouteSegment);
  // A static route never shares a URL with a more specific one, and Pages looks
  // up the leading run of static routes exactly.
  const aStatic = aParsed.every((segment) => segment.kind === 'static');
  const bStatic = bParsed.every((segment) => segment.kind === 'static');
  if (aStatic !== bStatic) {
    return aStatic ? -1 : 1;
  }
  const shared = Math.min(aSegments.length, bSegments.length);
  for (let i = 0; i < shared; i++) {
    const aSegment = aParsed[i];
    const bSegment = bParsed[i];
    const rank = SEGMENT_RANK[aSegment.kind] - SEGMENT_RANK[bSegment.kind];
    if (rank !== 0) {
      return rank;
    }
    if (aSegment.kind === 'static' && aSegments[i] !== bSegments[i]) {
      return compareText(aSegments[i], bSegments[i]);
    }
    if (aSegment.kind === 'mixed' && bSegment.kind === 'mixed') {
      const order = compareFixedText(aSegment, bSegment);
      if (order !== 0) {
        return order;
      }
    }
  }
  return aSegments.length - bSegments.length || compareText(a.pattern, b.pattern);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
